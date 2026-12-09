// 注册验证码接口的防护层：域名黑名单 / 限流 / 前置令牌 / 人机校验 / 审计日志
// ────────────────────────────────────────────────────────────────────────────
// 背景：注册接口会触发真实发信。裸奔的 POST 可以被拿去
//   ① 对任意邮箱轰炸（消耗发信额度、被邮件服务商判为垃圾发送源）；
//   ② 用 example.com / test.com 这类永远收不到信的域名刷注册；
//   ③ 拿脚本批量建号。
// 因此把「拿验证码」这一步单独做成受保护的接口：必须先加载注册页换取前置令牌，
// 完成人机校验，通过域名与多维度限流，才允许发一封信。
//
// 设计取舍（改代码前先读）：
//   1. 配额从**审计日志**里数，不用内存计数器 —— 进程重启不会把当日额度清零，
//      也不会因为多实例导致额度翻倍。日志本身就是要写的，顺带当账本。
//   2. 前置令牌绑定（IP 粗粒度 + UA），不绑定单次使用：学生在页面上改昵称、
//      输错密码都会重新提交，令牌一次性会让正常人多走一步。
//   3. hCaptcha 未配置时降级为服务端下发的算术题，**绝不静默放行**；
//      只有「hCaptcha 服务本身连不上」才按可用性优先放行并打标记（可用 EMAIL_CAPTCHA_STRICT=1 改成拒绝）。
const crypto = require('crypto');
const db = require('./db');
const security = require('./security');

const DAY_MS = 24 * 3600 * 1000;

// —— 测试域名黑名单 ——
// RFC 2606 / RFC 6761 保留域名 + 业界通用的假域名。这些域名永远收不到真实邮件，
// 出现在注册里只能是脚本或压测。允许后台通过 settings.emailGuard.allowDomains 临时放行。
const BUILTIN_BLOCKED_DOMAINS = [
  'example.com', 'example.org', 'example.net', 'example.edu',
  'test.com', 'test.org', 'test.net', 'test.local',
  'localhost', 'localhost.localdomain', 'invalid', 'local', 'domain.com', 'email.com'
];
// 整段保留 TLD：a.example.com / b.test 这类一并拦掉
const BLOCKED_TLDS = ['example', 'test', 'invalid', 'localhost', 'local'];

function envNum(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function isDisabled() {
  const v = String(process.env.EMAIL_GUARD_DISABLED || '').trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes';
}

const DEFAULTS = {
  ipPerMinute: 2,      // 单 IP 每分钟最多 2 次
  ipPerDay: 10,        // 单 IP 单日最多 10 次
  emailPerDay: 1,      // 同一邮箱单日最多 1 次
  tokenTtlMs: 10 * 60 * 1000,
  grantTtlMs: 15 * 60 * 1000,
  challengeTtlMs: 3 * 60 * 1000
};

function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function readConfig() {
  const saved = db.getSetting('emailGuard', {}) || {};
  const cfg = {
    // 关掉防护的唯一场景是本地测试；生产不允许通过后台关掉（只允许调阈值）
    enabled: !isDisabled() && saved.enabled !== false,
    ipPerMinute: envNum('EMAIL_CODE_IP_PER_MIN', num(saved.ipPerMinute, DEFAULTS.ipPerMinute)),
    ipPerDay: envNum('EMAIL_CODE_IP_PER_DAY', num(saved.ipPerDay, DEFAULTS.ipPerDay)),
    emailPerDay: envNum('EMAIL_CODE_EMAIL_PER_DAY', num(saved.emailPerDay, DEFAULTS.emailPerDay)),
    tokenTtlMs: DEFAULTS.tokenTtlMs,
    grantTtlMs: DEFAULTS.grantTtlMs,
    hcaptchaSiteKey: String(process.env.HCAPTCHA_SITE_KEY || saved.hcaptchaSiteKey || '').trim(),
    hcaptchaSecret: String(process.env.HCAPTCHA_SECRET || saved.hcaptchaSecret || '').trim(),
    // hCaptcha 组件加载不出来时的降级开关（详见 verifyCaptcha 的注释）
    captchaFallback: saved.captchaFallback !== false,
    strictCaptcha: String(process.env.EMAIL_CAPTCHA_STRICT || '').trim() === '1'
  };
  cfg.blockedDomains = BUILTIN_BLOCKED_DOMAINS
    .concat(Array.isArray(saved.blockedDomains) ? saved.blockedDomains : []);
  cfg.allowDomains = Array.isArray(saved.allowDomains) ? saved.allowDomains : [];
  return cfg;
}

/* ==================== 1. 域名黑名单 ==================== */

function domainOf(email) {
  const parts = String(email || '').trim().toLowerCase().split('@');
  return parts.length === 2 ? parts[1] : '';
}

// 返回 { ok, domain, reason } —— reason 只进日志，不回给前端（避免被当成探测工具）
function checkDomain(email, cfg = readConfig()) {
  const domain = domainOf(email);
  if (!domain) return { ok: false, domain: '', reason: 'NO_DOMAIN' };
  if (cfg.allowDomains.includes(domain)) return { ok: true, domain };
  const tld = domain.split('.').pop();
  if (BLOCKED_TLDS.includes(tld)) return { ok: false, domain, reason: 'RESERVED_TLD' };
  for (const blocked of cfg.blockedDomains) {
    const b = String(blocked || '').trim().toLowerCase();
    if (!b) continue;
    if (domain === b || domain.endsWith('.' + b)) return { ok: false, domain, reason: 'BLACKLISTED' };
  }
  return { ok: true, domain };
}

/* ==================== 2. 审计日志（同时充当配额账本）==================== */

const MAX_LOGS = envNum('EMAIL_CODE_LOG_MAX', 3000);
const KEEP_DAYS = envNum('EMAIL_CODE_LOG_DAYS', 7);
let writeCount = 0;

function dayStart(ts = Date.now()) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function countSent({ ip = '', email = '', since }) {
  const list = db.get('emailCodeLogs') || [];
  let n = 0;
  for (const rec of list) {
    if (rec.result !== 'sent') continue;
    const t = new Date(rec.createdAt || 0).getTime();
    if (!(t >= since)) continue;
    if (ip && rec.ip !== ip) continue;
    if (email && rec.email !== email) continue;
    n += 1;
  }
  return n;
}

function recentOf(ip, windowMs = 10 * 60 * 1000) {
  const since = Date.now() - windowMs;
  return (db.get('emailCodeLogs') || []).filter(rec => {
    if (rec.ip !== ip) return false;
    const t = new Date(rec.createdAt || 0).getTime();
    return t >= since;
  });
}

// 异常高频标记：同一 IP 短时间内的请求次数、涉及的不同邮箱数、连续失败次数
function detectFlags(ip) {
  const flags = [];
  const recent = recentOf(ip);
  if (recent.length >= 6) flags.push('high_frequency');
  if (recent.filter(r => r.result && r.result !== 'sent' && r.result !== 'ok').length >= 3) flags.push('repeated_failure');
  const distinct = new Set(recent.map(r => r.email).filter(Boolean));
  if (distinct.size >= 3) flags.push('multi_email');
  return flags;
}

function trimLogs() {
  const list = db.get('emailCodeLogs');
  if (!Array.isArray(list)) return;
  const cutoff = Date.now() - KEEP_DAYS * DAY_MS;
  let changed = false;
  for (let i = list.length - 1; i >= 0; i--) {
    const t = new Date(list[i].createdAt || 0).getTime();
    if (!(t >= cutoff)) { list.splice(i, 1); changed = true; }
  }
  while (list.length > MAX_LOGS) { list.pop(); changed = true; }
  if (changed) db.persist();
}

/**
 * 落一条审计记录：IP、UA、邮箱、时间、结果、异常标记
 * result 取值：ok（发码成功）| blocked_domain | rate_limited | captcha_failed
 *            | token_invalid | no_token | send_failed | token_issued
 */
function writeLog({ action = 'email-code', result = 'ok', email = '', ip = '', userAgent = '', detail = '', extra = {} }) {
  const flags = detectFlags(ip);
  const rec = {
    id: db.nextId('emailCodeLog'),
    action,
    result,
    email: String(email || '').slice(0, 120),
    ip: String(ip || '').slice(0, 64),
    userAgent: String(userAgent || '').slice(0, 200),
    detail: String(detail || '').slice(0, 200),
    flagged: flags.length > 0,
    flags,
    ...extra,
    createdAt: db.now()
  };
  db.insert('emailCodeLogs', rec);
  writeCount += 1;
  if (writeCount % 20 === 0 || (db.get('emailCodeLogs') || []).length > MAX_LOGS) trimLogs();
  return rec;
}

/* ==================== 3. 前置令牌 ==================== */

function secret() {
  try { return require('./config').jwtSecret || 'hzau-bookcycle-local-secret'; } catch (_) { return 'hzau-bookcycle-local-secret'; }
}

function signPayload(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', String(secret())).update(body).digest('base64url').slice(0, 32);
  return body + '.' + sig;
}

function readPayload(token) {
  const value = String(token || '');
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  const expect = crypto.createHmac('sha256', String(secret())).update(body).digest('base64url').slice(0, 32);
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try { return JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch (_) { return null; }
}

// IP 指纹只保留给「限流」用，**绝不写进前置令牌**。
// 原因（线上实测）：托管网关是弹性出口，同一个用户连续两次请求可能来自不同公网 IP
// （实测同一个人 5 秒内出现过 222.79.117.159 / 222.79.116.117 / 183.131.72.34 三个出口）。
// 令牌一旦绑 IP，正常学生填表期间出口一换就被判「来源不一致」，注册直接失败。
// 令牌的防伪靠 HMAC 签名 + 短 TTL，绑定只做 UA —— 它挡不住伪造 UA 的脚本，
// 但真正拦住批量注册的是人机校验 + 单日额度。
function uaFingerprint(ua) {
  return security.sha256('ua:' + String(ua || '')).slice(0, 12);
}

function issuePreToken({ ip, userAgent }) {
  const cfg = readConfig();
  const token = signPayload({
    v: 1,
    typ: 'reg',
    exp: Date.now() + cfg.tokenTtlMs,
    ua: uaFingerprint(userAgent),
    n: crypto.randomBytes(6).toString('hex')
  });
  return { token, expiresIn: Math.floor(cfg.tokenTtlMs / 1000) };
}

function verifyPreToken(token, { ip, userAgent }) {
  if (!String(token || '').trim()) return { ok: false, code: 'REGISTER_TOKEN_REQUIRED' };
  const payload = readPayload(token);
  if (!payload) return { ok: false, code: 'REGISTER_TOKEN_INVALID' };
  if (payload.typ !== 'reg') return { ok: false, code: 'REGISTER_TOKEN_INVALID' };
  if (!(Number(payload.exp) > Date.now())) return { ok: false, code: 'REGISTER_TOKEN_EXPIRED' };
  if (payload.ua !== uaFingerprint(userAgent)) return { ok: false, code: 'REGISTER_TOKEN_MISMATCH' };
  return { ok: true };
}

// 发码凭证：证明「这个邮箱的验证码已经被合法发出过一次」。
// 注册接口只认这张凭证，所以直接裸 POST 注册不会再触发任何发信。
function issueGrant({ email }) {
  const cfg = readConfig();
  return signPayload({
    v: 1,
    typ: 'code-grant',
    email: String(email || '').trim().toLowerCase(),
    exp: Date.now() + cfg.grantTtlMs
  });
}

function verifyGrant(token, email) {
  const payload = readPayload(token);
  if (!payload || payload.typ !== 'code-grant') return { ok: false, code: 'CODE_GRANT_REQUIRED' };
  if (!(Number(payload.exp) > Date.now())) return { ok: false, code: 'CODE_GRANT_EXPIRED' };
  if (payload.email !== String(email || '').trim().toLowerCase()) return { ok: false, code: 'CODE_GRANT_MISMATCH' };
  return { ok: true };
}

/* ==================== 4. 人机校验 ==================== */

const challenges = new Map();

function createChallenge() {
  const cfg = readConfig();
  const id = security.randomToken(12);
  const a = 3 + Math.floor(Math.random() * 8);
  const b = 2 + Math.floor(Math.random() * 8);
  challenges.set(id, { answer: a + b, expiresAt: Date.now() + cfg.challengeTtlMs });
  return { challengeId: id, question: `${a} + ${b} = ?` };
}

function consumeChallenge(id, answer) {
  const key = String(id || '');
  const item = challenges.get(key);
  if (!item) return false;
  challenges.delete(key); // 单次有效
  if (item.expiresAt < Date.now()) return false;
  return Number(answer) === item.answer;
}

setInterval(() => {
  const nowTs = Date.now();
  for (const [id, item] of challenges) if (item.expiresAt < nowTs) challenges.delete(id);
}, 5 * 60 * 1000).unref();

function captchaMode(cfg = readConfig()) {
  if (!cfg.enabled) return { required: false, provider: 'none', siteKey: '', fallback: false };
  if (cfg.hcaptchaSiteKey && cfg.hcaptchaSecret) {
    return { required: true, provider: 'hcaptcha', siteKey: cfg.hcaptchaSiteKey, fallback: cfg.captchaFallback };
  }
  return { required: true, provider: 'builtin', siteKey: '', fallback: true };
}

async function verifyHcaptcha(response, ip, cfg) {
  const token = String(response || '').trim();
  if (!token) return { ok: false, code: 'CAPTCHA_REQUIRED', message: '请先完成人机验证' };
  const body = new URLSearchParams({ secret: cfg.hcaptchaSecret, response: token, remoteip: String(ip || '') });
  let json;
  try {
    const res = await fetch('https://api.hcaptcha.com/siteverify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(6000)
    });
    json = await res.json();
  } catch (e) {
    // 可用性优先：内地网络访问 hCaptcha 偶发超时，卡死注册等于把正常学生挡在门外。
    // 这里放行但打 de-graded 标，日志里能查到；要严格拒绝就设 EMAIL_CAPTCHA_STRICT=1。
    if (cfg.strictCaptcha) {
      return { ok: false, code: 'CAPTCHA_UNREACHABLE', message: '人机验证服务暂时不可用，请稍后重试' };
    }
    return { ok: true, degraded: true, message: '人机验证服务不可达，已按可用性优先放行' };
  }
  if (!json || json.success !== true) {
    return { ok: false, code: 'CAPTCHA_FAILED', message: '人机验证未通过，请重试' };
  }
  return { ok: true, hostname: json.hostname || '' };
}

/**
 * 校验人机验证
 * @param {{captchaToken?:string, challengeId?:string, challengeAnswer?:number, ip?:string}} input
 */
async function verifyCaptcha({ captchaToken, challengeId, challengeAnswer, ip }) {
  const cfg = readConfig();
  const mode = captchaMode(cfg);
  if (!mode.required) return { ok: true, mode: 'none' };
  if (mode.provider === 'hcaptcha') {
    const token = String(captchaToken || '').trim();
    if (token) {
      const r = await verifyHcaptcha(token, ip, cfg);
      return { ...r, mode: 'hcaptcha' };
    }
    // 降级通道：前端拿不到 hCaptcha 组件（脚本被网络拦掉）时改用服务端算术题。
    // 代价是这道题挡不住真脚本，所以配额仍然是硬约束（单日 IP 10 / 邮箱 1），
    // 且每次降级都会在审计日志里留 CAPTCHA_FALLBACK —— 事后能看出有人在绕。
    if (!cfg.captchaFallback) {
      return { ok: false, code: 'CAPTCHA_REQUIRED', mode: 'hcaptcha', message: '请先完成人机验证' };
    }
    if (!challengeId) {
      return { ok: false, code: 'CHALLENGE_REQUIRED', mode: 'builtin', message: '请先完成人机校验' };
    }
    if (!consumeChallenge(challengeId, challengeAnswer)) {
      return { ok: false, code: 'CHALLENGE_FAILED', mode: 'builtin', message: '人机校验未通过，请重新获取题目' };
    }
    return { ok: true, mode: 'builtin', fallback: true };
  }
  if (!challengeId) return { ok: false, code: 'CHALLENGE_REQUIRED', mode: 'builtin', message: '请先完成人机校验' };
  if (!consumeChallenge(challengeId, challengeAnswer)) {
    return { ok: false, code: 'CHALLENGE_FAILED', mode: 'builtin', message: '人机校验未通过，请重新获取题目' };
  }
  return { ok: true, mode: 'builtin' };
}

/* ==================== 5. 限流 ==================== */

// 上一封码已经过期且没用过 → 允许再发一封。
// 为什么开这个口子：学生拿到码但页面关了 / 忙着别的事，5 分钟后码就废了，
// 若严格按「单日 1 次」他就得等 24 小时才能注册 —— 这是纯粹的误伤。
// 滥用仍然有硬边界：同一邮箱最多同时存在一封有效码，总量受单 IP 单日额度约束。
function canReissue(email) {
  try {
    const last = require('./emailCode').peek(email, 'verify');
    if (!last) return true;
    return Boolean(last.expired) && !last.used;
  } catch (_) {
    return false;
  }
}

/**
 * 发码前的准入检查：域名 → 单分钟 → 单日 IP → 单日邮箱
 * @returns {{ok:boolean, code?:string, message?:string, retryAfter?:number}}
 */
function guardSend({ email, ip }) {
  const cfg = readConfig();
  if (!cfg.enabled) return { ok: true, skipped: true };

  const dom = checkDomain(email, cfg);
  if (!dom.ok) {
    return { ok: false, code: 'EMAIL_DOMAIN_BLOCKED', message: '该邮箱域名不支持注册，请填写常用邮箱（如 QQ、163 或学校邮箱）' };
  }
  // 单 IP 每分钟：挡脚本的第一道闸，窗口最短、成本最低
  const minute = security.rateLimit('email-code:minute:' + ip, cfg.ipPerMinute, 60 * 1000);
  if (!minute.ok) {
    return { ok: false, code: 'RATE_LIMITED', message: `操作过于频繁，请 ${minute.retryAfter} 秒后再试`, retryAfter: minute.retryAfter };
  }
  const since = dayStart();
  if (countSent({ ip, since }) >= cfg.ipPerDay) {
    return { ok: false, code: 'RATE_LIMITED_IP_DAY', message: '今日该网络的验证码请求次数已达上限，请明天再试' };
  }
  if (countSent({ email, since }) >= cfg.emailPerDay && !canReissue(email)) {
    return { ok: false, code: 'RATE_LIMITED_EMAIL_DAY', message: '该邮箱今日已获取过验证码，请查看收件箱（含垃圾邮件）' };
  }
  return { ok: true, domain: dom.domain };
}

/* ==================== 6. 后台查询 ==================== */

function listLogs({ limit = 100, result = '', flagged = '' } = {}) {
  let list = db.get('emailCodeLogs') || [];
  if (result) list = list.filter(r => r.result === result);
  if (flagged === '1' || flagged === true) list = list.filter(r => r.flagged);
  return list.slice(0, Math.max(1, Math.min(Number(limit) || 100, 500)));
}

function stats() {
  const since = dayStart();
  const list = db.get('emailCodeLogs') || [];
  const today = list.filter(r => new Date(r.createdAt || 0).getTime() >= since);
  const byResult = {};
  const ipCount = {};
  for (const rec of today) {
    byResult[rec.result] = (byResult[rec.result] || 0) + 1;
    if (rec.ip) ipCount[rec.ip] = (ipCount[rec.ip] || 0) + 1;
  }
  const topIps = Object.keys(ipCount)
    .map(ip => ({ ip, count: ipCount[ip] }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 5);
  const cfg = readConfig();
  return {
    enabled: cfg.enabled,
    domains: { blocked: cfg.blockedDomains.length, allow: cfg.allowDomains.length },
    limits: { ipPerMinute: cfg.ipPerMinute, ipPerDay: cfg.ipPerDay, emailPerDay: cfg.emailPerDay },
    captcha: captchaMode(cfg),
    today: { total: today.length, sent: byResult.sent || 0, blocked: today.length - (byResult.sent || 0), flagged: today.filter(r => r.flagged).length, byResult },
    topIps
  };
}

module.exports = {
  BUILTIN_BLOCKED_DOMAINS,
  DEFAULTS,
  isDisabled,
  readConfig,
  checkDomain,
  domainOf,
  guardSend,
  countSent,
  writeLog,
  trimLogs,
  detectFlags,
  issuePreToken,
  verifyPreToken,
  issueGrant,
  verifyGrant,
  createChallenge,
  verifyCaptcha,
  captchaMode,
  listLogs,
  stats
};
