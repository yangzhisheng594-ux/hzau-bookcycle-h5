/* 注册验证码接口防护验收：域名黑名单 / 多维限流 / 人机校验 / 前置令牌 / 审计日志
 *
 * 这一套是**唯一开着防护**跑的测试（其它套件注入 EMAIL_GUARD_DISABLED=1）。
 * 覆盖的「坑」：
 *  1) 裸 POST /api/auth/register 直接触发发信 → 被拿去轰炸任意邮箱
 *  2) example.com / test.com 这类永远收不到信的域名刷注册
 *  3) 同一个邮箱/同一个 IP 无限次索取验证码
 *  4) 人机校验题目可重复使用（一次算出答案后批量重放）
 *  5) 发码凭证可跨邮箱复用（给 A 邮箱发码，然后拿凭证注册 B 邮箱）
 *  6) 日志没记 IP/UA/邮箱/时间 → 出事查不到人；高频请求没被标记
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = 8795;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_FILE = path.join(__dirname, '..', 'data', 'test-emailguard.json');
const SQLITE_FILE = DATA_FILE.replace(/\.json$/, '.sqlite');
const wipe = () => { for (const f of [DATA_FILE, SQLITE_FILE, SQLITE_FILE + '-wal', SQLITE_FILE + '-shm']) fs.rmSync(f, { force: true }); };
const MAIL_CONFIG_FILE = path.join(__dirname, '..', 'data', 'test-emailguard-config.json');
const ADMIN_PW = 'emailguard-test-pw';
const PWD = 'Stu2026pass';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? ' -> ' + extra : '')); }
};

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function req(method, url, { body, token, ip = '10.1.1.1', ua = 'guard-test/1.0' } = {}) {
  const sep = url.includes('?') ? '&' : '?';
  const headers = { 'User-Agent': ua, 'X-Forwarded-For': ip };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + url + (token ? sep + 'token=' + encodeURIComponent(token) : ''), {
    method, headers, body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* ignore */ }
  return { status: res.status, data: data || {} };
}

async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/api/banners'); if (r.status === 200) return true; } catch (e) { /* retry */ }
    await sleep(250);
  }
  return false;
}

// 每个场景用独立的 /24：前置令牌按 IP 前三段绑定，配额按完整 IP 计数
function ctx(lastOctet, ua = 'guard-test/1.0') {
  return { ip: `10.9.${Math.floor(Math.random() * 200) + 1}.${lastOctet}`, ua };
}

async function newToken(c) {
  const r = await req('GET', '/api/auth/register-token', { ip: c.ip, ua: c.ua });
  return r.data.registerToken || '';
}

async function challenge(c) {
  const r = await req('GET', '/api/auth/email-code/challenge', { ip: c.ip, ua: c.ua });
  const q = String(r.data.question || '').replace(' = ?', '');
  const [a, b] = q.split('+').map(s => Number(String(s).trim()));
  return { challengeId: r.data.challengeId, challengeAnswer: a + b };
}

async function main() {
  wipe();
  fs.rmSync(MAIL_CONFIG_FILE, { force: true });
  fs.writeFileSync(MAIL_CONFIG_FILE, JSON.stringify({ enabled: false }));

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: {
      ...process.env, PORT: String(PORT), DATA_FILE, MAIL_CONFIG_FILE, ADMIN_PASSWORD: ADMIN_PW,
      TRUST_PROXY: '1',                 // 本套用 XFF 模拟不同 IP，测试实例显式开启
      // 验证码有效期压到 3 秒：好在秒级验证「旧码过期后允许补发」而不必等 5 分钟
      EMAIL_CODE_TTL_MS: '3000',
      LOGIN_IP_LIMIT: '10000', LOGIN_ACCOUNT_LIMIT: '10000', LOGIN_DIVERSITY_ACCOUNTS: '10000',
      ALLOW_DEV_CODE: '1'
      // 注意：这里**不**设 EMAIL_GUARD_DISABLED —— 本套测的就是防护本身
    },
    stdio: 'ignore'
  });
  if (!await waitServer()) { console.log('server failed to start'); process.exit(1); }

  const suffix = String(Date.now()).slice(-6);
  const admin = (await req('POST', '/api/auth/admin/login', { body: { password: ADMIN_PW } })).data.token;
  ok('管理员登录成功', Boolean(admin));

  try {
    /* ── A. 前置令牌 ── */
    console.log('\n== A. 前置令牌：禁止裸 POST ==');
    const A = ctx(11);
    const tokenA = await newToken(A);
    ok('A1 注册页可换取前置令牌', Boolean(tokenA), JSON.stringify(Object.keys(tokenA ? {} : {})).slice(0, 40));
    ok('A2 一并下发人机校验方式', (await req('GET', '/api/auth/register-token', { ip: '10.9.201.5' })).data.captcha?.provider === 'builtin');

    const naked = await req('POST', '/api/auth/email-code', { body: { email: `naked${suffix}@qq.com` }, ip: A.ip, ua: A.ua });
    ok('A3 裸 POST 取码被拒', naked.status === 403 && naked.data.code === 'REGISTER_TOKEN_REQUIRED', `${naked.status} ${naked.data.code}`);

    const forged = await req('POST', '/api/auth/email-code', { body: { email: `forged${suffix}@qq.com`, registerToken: 'aaaa.bbbb' }, ip: A.ip, ua: A.ua });
    ok('A4 伪造令牌被拒', forged.status === 403 && forged.data.code === 'REGISTER_TOKEN_INVALID', `${forged.status} ${forged.data.code}`);

    const otherUa = await req('POST', '/api/auth/email-code', { body: { email: `ua${suffix}@qq.com`, registerToken: tokenA }, ip: A.ip, ua: 'other-agent/9.9' });
    ok('A5 令牌换了来源（UA）即失效', otherUa.status === 403 && otherUa.data.code === 'REGISTER_TOKEN_MISMATCH', `${otherUa.status} ${otherUa.data.code}`);

    // 托管网关是弹性出口，同一个用户连续请求可能来自不同公网 IP —— 令牌不能绑 IP，
    // 否则正常学生填表期间出口一换就被判「来源不一致」，注册直接失败。
    const ipSwitched = await req('POST', '/api/auth/email-code', {
      body: { email: `hop${suffix}@qq.com`, registerToken: tokenA, challengeId: 'bogus', challengeAnswer: 1 },
      ip: '198.51.100.9', ua: A.ua
    });
    ok('A6 换出口 IP 不影响令牌', ipSwitched.data.code === 'CHALLENGE_FAILED', `${ipSwitched.status} ${ipSwitched.data.code}`);

    // 同一 IP 连打 6 次 → 后续记录应被打上高频标记（G 段验证）
    for (let i = 0; i < 6; i++) {
      await req('POST', '/api/auth/email-code', { body: { email: `burst${suffix}@qq.com`, registerToken: tokenA }, ip: A.ip, ua: A.ua });
    }

    /* ── B. 人机校验 ── */
    console.log('\n== B. 人机校验 ==');
    const B = ctx(21);
    const tokenB = await newToken(B);
    const noCap = await req('POST', '/api/auth/email-code', { body: { email: `nocap${suffix}@qq.com`, registerToken: tokenB }, ip: B.ip, ua: B.ua });
    ok('B1 未做人机校验被拒', noCap.status === 403 && noCap.data.code === 'CHALLENGE_REQUIRED', `${noCap.status} ${noCap.data.code}`);

    const wrong = await req('POST', '/api/auth/email-code', {
      body: { email: `wrong${suffix}@qq.com`, registerToken: tokenB, challengeId: 'not-a-real-id', challengeAnswer: 7 }, ip: B.ip, ua: B.ua
    });
    ok('B2 错误的人机校验被拒', wrong.status === 403 && wrong.data.code === 'CHALLENGE_FAILED', `${wrong.status} ${wrong.data.code}`);

    const ch = await challenge(B);
    const replay1 = await req('POST', '/api/auth/email-code', {
      body: { email: `once${suffix}@qq.com`, registerToken: tokenB, ...ch }, ip: B.ip, ua: B.ua
    });
    ok('B3 正确作答后放行', replay1.status === 200 && Boolean(replay1.data.codeGrant), `${replay1.status} ${replay1.data.code}`);
    const replay2 = await req('POST', '/api/auth/email-code', {
      body: { email: `twice${suffix}@qq.com`, registerToken: tokenB, ...ch }, ip: B.ip, ua: B.ua
    });
    ok('B4 同一道题不能重复使用', replay2.status === 403 && replay2.data.code === 'CHALLENGE_FAILED', `${replay2.status} ${replay2.data.code}`);

    const grant = replay1.data.codeGrant;
    const sentEmail = `once${suffix}@qq.com`;
    ok('B5 首次发码成功', replay1.data.mailMode === 'dev' && Boolean(replay1.data.devEmailCode), JSON.stringify(replay1.data).slice(0, 120));

    /* ── C. 域名黑名单 ── */
    console.log('\n== C. 邮箱域名黑名单 ==');
    const C = ctx(31);
    const tokenC = await newToken(C);
    const C0 = await challenge(C);
    const blocked1 = await req('POST', '/api/auth/email-code', {
      body: { email: `a${suffix}@example.com`, registerToken: tokenC, ...C0 }, ip: C.ip, ua: C.ua
    });
    ok('C1 example.com 被拦', blocked1.status === 400 && blocked1.data.code === 'EMAIL_DOMAIN_BLOCKED', `${blocked1.status} ${blocked1.data.code}`);
    const blocked2 = await req('POST', '/api/auth/email-code', {
      body: { email: `b${suffix}@test.com`, registerToken: tokenC, ...(await challenge(C)) }, ip: C.ip, ua: C.ua
    });
    ok('C2 test.com 被拦', blocked2.status === 400 && blocked2.data.code === 'EMAIL_DOMAIN_BLOCKED', `${blocked2.status} ${blocked2.data.code}`);
    const blocked3 = await req('POST', '/api/auth/email-code', {
      body: { email: `c${suffix}@mail.example.org`, registerToken: tokenC, ...(await challenge(C)) }, ip: C.ip, ua: C.ua
    });
    ok('C3 保留域名的子域同样被拦', blocked3.status === 400 && blocked3.data.code === 'EMAIL_DOMAIN_BLOCKED', `${blocked3.status} ${blocked3.data.code}`);

    await req('POST', '/api/admin/email-guard/settings', { token: admin, body: { allowDomains: ['example.org'] } });
    const allowed = await req('POST', '/api/auth/email-code', {
      body: { email: `d${suffix}@example.org`, registerToken: tokenC, ...(await challenge(C)) }, ip: C.ip, ua: C.ua
    });
    ok('C4 后台白名单可临时放行', allowed.status === 200, `${allowed.status} ${allowed.data.code}`);
    await req('POST', '/api/admin/email-guard/settings', { token: admin, body: { allowDomains: [] } });

    /* ── D. 限流：同邮箱单日 1 次 / 单 IP 每分钟 2 次 ── */
    console.log('\n== D. 限流 ==');
    const D = ctx(41);
    const tokenD = await newToken(D);
    const d1 = await req('POST', '/api/auth/email-code', {
      body: { email: `repeat${suffix}@qq.com`, registerToken: tokenD, ...(await challenge(D)) }, ip: D.ip, ua: D.ua
    });
    ok('D1 同一邮箱首次发码成功', d1.status === 200, `${d1.status} ${d1.data.code}`);
    const d2 = await req('POST', '/api/auth/email-code', {
      body: { email: `repeat${suffix}@qq.com`, registerToken: tokenD, ...(await challenge(D)) }, ip: D.ip, ua: D.ua
    });
    ok('D2 同一邮箱单日第 2 次被拒', d2.status === 429 && d2.data.code === 'RATE_LIMITED_EMAIL_DAY', `${d2.status} ${d2.data.code}`);
    const d3 = await req('POST', '/api/auth/email-code', {
      body: { email: `burst${suffix}@qq.com`, registerToken: tokenD, ...(await challenge(D)) }, ip: D.ip, ua: D.ua
    });
    ok('D3 同 IP 每分钟第 3 次被拒', d3.status === 429 && d3.data.code === 'RATE_LIMITED', `${d3.status} ${d3.data.code}`);

    // 旧码已过期且未使用 → 允许补发（否则学生关掉页面就要等一天才能注册）
    const D4 = ctx(71);
    const tokenD4 = await newToken(D4);
    const d41 = await req('POST', '/api/auth/email-code', {
      body: { email: `expire${suffix}@qq.com`, registerToken: tokenD4, ...(await challenge(D4)) }, ip: D4.ip, ua: D4.ua
    });
    await sleep(3300);
    const d42 = await req('POST', '/api/auth/email-code', {
      body: { email: `expire${suffix}@qq.com`, registerToken: tokenD4, ...(await challenge(D4)) }, ip: D4.ip, ua: D4.ua
    });
    ok('D4 旧码过期后允许补发', d41.status === 200 && d42.status === 200, `${d41.status}/${d42.status} ${d42.data.code || ''}`);

    /* ── E. 注册凭证 ── */
    console.log('\n== E. 发码凭证 codeGrant ==');
    const E = ctx(51);
    const nakedReg = await req('POST', '/api/auth/register', {
      body: { email: `bare${suffix}@qq.com`, password: PWD, nickName: '裸注册', confirmPassword: PWD }, ip: E.ip, ua: E.ua
    });
    ok('E1 裸 POST 注册被拒', nakedReg.status === 403 && nakedReg.data.code === 'CODE_GRANT_REQUIRED', `${nakedReg.status} ${nakedReg.data.code}`);

    const cross = await req('POST', '/api/auth/register', {
      body: { email: `other${suffix}@qq.com`, password: PWD, nickName: '张冠李戴', confirmPassword: PWD, codeGrant: grant }, ip: E.ip, ua: E.ua
    });
    ok('E2 凭证不能跨邮箱复用', cross.status === 403 && cross.data.code === 'CODE_GRANT_MISMATCH', `${cross.status} ${cross.data.code}`);

    const reg = await req('POST', '/api/auth/register', {
      body: { email: sentEmail, password: PWD, nickName: '正常学生' + suffix, confirmPassword: PWD, codeGrant: grant }, ip: E.ip, ua: E.ua
    });
    ok('E3 带凭证注册成功', reg.status === 200 && Boolean(reg.data.token), JSON.stringify(reg.data).slice(0, 140));
    ok('E4 注册不再重复发第二封信', reg.data.mailMode === 'smtp' && !reg.data.devEmailCode, JSON.stringify(reg.data).slice(0, 140));

    const resend = await req('POST', '/api/auth/resend-verification', { token: reg.data.token, body: {}, ip: E.ip, ua: E.ua });
    ok('E5 登录后重发走原有通道（60 秒间隔内返回 429 而非 500）', resend.status === 200 || resend.status === 429, `${resend.status} ${resend.data.message || ''}`);
    const users = await req('GET', `/api/admin/users?q=${encodeURIComponent(sentEmail)}`, { token: admin });
    ok('E6 账号已真实入库', (users.data.data || []).some(u => u.email === sentEmail), 'len=' + (users.data.data || []).length);

    /* ── F. 单日 IP 上限 ── */
    console.log('\n== F. 单日 IP 额度 ==');
    await req('POST', '/api/admin/email-guard/settings', { token: admin, body: { ipPerDay: 1 } });
    const F = ctx(61);
    const tokenF = await newToken(F);
    const f1 = await req('POST', '/api/auth/email-code', {
      body: { email: `ipday1${suffix}@qq.com`, registerToken: tokenF, ...(await challenge(F)) }, ip: F.ip, ua: F.ua
    });
    ok('F1 该 IP 第 1 次成功', f1.status === 200, `${f1.status} ${f1.data.code}`);
    const f2 = await req('POST', '/api/auth/email-code', {
      body: { email: `ipday2${suffix}@qq.com`, registerToken: tokenF, ...(await challenge(F)) }, ip: F.ip, ua: F.ua
    });
    ok('F2 该 IP 当日第 2 次被拒', f2.status === 429 && f2.data.code === 'RATE_LIMITED_IP_DAY', `${f2.status} ${f2.data.code}`);
    await req('POST', '/api/admin/email-guard/settings', { token: admin, body: { ipPerDay: 10 } });

    /* ── G. 审计日志 ── */
    console.log('\n== G. 审计日志与异常标记 ==');
    const logs = await req('GET', '/api/admin/email-guard/logs?limit=200', { token: admin });
    const rows = logs.data.data || [];
    ok('G1 日志可查询', rows.length >= 10, 'rows=' + rows.length);
    const withIp = rows.find(r => r.result === 'sent');
    ok('G2 日志含 IP / UA / 邮箱 / 时间', Boolean(withIp && withIp.ip && withIp.userAgent && withIp.email && withIp.createdAt), JSON.stringify(withIp || {}).slice(0, 160));
    ok('G3 记录了域名拦截', rows.some(r => r.result === 'blocked_domain'), '');
    ok('G4 记录了限流拦截', rows.some(r => r.result === 'rate_limited'), '');
    ok('G5 记录了令牌缺失', rows.some(r => r.result === 'token_invalid' || r.result === 'no_token'), '');
    ok('G6 高危 IP 被打上异常标记', rows.some(r => r.flagged && (r.flags || []).length), 'flagged=' + rows.filter(r => r.flagged).length);
    const stats = logs.data.stats || {};
    ok('G7 后台统计今日请求', stats.today && stats.today.total > 0, JSON.stringify(stats.today || {}));
    ok('G8 统计含人机校验方式', stats.captcha && stats.captcha.provider === 'builtin', JSON.stringify(stats.captcha || {}));

    const flagged = await req('GET', '/api/admin/email-guard/logs?flagged=1', { token: admin });
    ok('G9 只看被标记的记录', (flagged.data.data || []).every(r => r.flagged), 'len=' + (flagged.data.data || []).length);

    /* ── H. 后台配置 ── */
    console.log('\n== H. 后台可调阈值 ==');
    const save = await req('POST', '/api/admin/email-guard/settings', {
      token: admin, body: { ipPerMinute: 5, ipPerDay: 20, emailPerDay: 2 }
    });
    ok('H1 阈值保存成功', save.data.success && save.data.data.ipPerMinute === 5 && save.data.data.emailPerDay === 2, JSON.stringify(save.data).slice(0, 160));
    const after = await req('GET', '/api/admin/email-guard', { token: admin });
    ok('H2 新阈值立即生效', after.data.data.limits.ipPerMinute === 5 && after.data.data.limits.emailPerDay === 2, JSON.stringify(after.data.data.limits || {}));
    ok('H3 未配置密钥时不会假装有 hCaptcha', after.data.data.captcha.hasSecret === undefined || after.data.data.captcha.provider === 'builtin', JSON.stringify(after.data.data.captcha || {}));
    const clear = await req('POST', '/api/admin/email-guard/logs/clear', { token: admin, body: { keepDays: 0 } });
    ok('H4 日志可清空', clear.data.success && clear.data.count > 0, JSON.stringify(clear.data).slice(0, 120));

    const health = await req('GET', '/api/admin/storage', { token: admin });
    ok('H5 其它业务接口未受影响', health.status === 200 && health.data.success, String(health.status));
  } finally {
    child.kill();
    await sleep(300);
    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
    process.exit(fail ? 1 : 0);
  }
}

main().catch(e => { console.error('测试异常：', e); process.exit(1); });
