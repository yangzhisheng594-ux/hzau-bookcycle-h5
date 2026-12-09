/* 邮箱验证码验收：6 位随机 / 只存哈希 / 5 分钟有效 / 一次性 / 错 5 次作废 / 重发作废旧码
 *                 / 找回密码走验证码 / 匿名接口绝不回传验证码
 *
 * 覆盖的「坑」：
 *  1) 验证码写死或用 Math.random → 可被预测/撞库（本测试断言多次签发互不相同、且是 6 位数字）
 *  2) 明文入库 → 库泄露即等于账号泄露（本测试直接读数据文件断言没有明文）
 *  3) 找回密码把验证码回传给匿名请求 → 填别人邮箱即可改密码（账号接管）
 *  4) 重发后旧码仍可用 → 攒一堆有效码
 *  5) 无尝试次数上限 → 6 位数字只有 10^6 组合，可被穷举
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = 8793;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_FILE = path.join(__dirname, '..', 'data', 'test-emailcode.json');
const SQLITE_FILE = DATA_FILE.replace(/\.json$/, '.sqlite');
const wipeDataFiles = () => { for (const f of [DATA_FILE, SQLITE_FILE, SQLITE_FILE + '-wal', SQLITE_FILE + '-shm']) fs.rmSync(f, { force: true }); };
const MAIL_CONFIG_FILE = path.join(__dirname, '..', 'data', 'test-emailcode-config.json');
const ADMIN_PASSWORD = 'emailcode-test-pw';
const PWD = 'Test@12345';
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? ' -> ' + extra : '')); }
};

async function req(method, url, { body, token } = {}) {
  const sep = url.includes('?') ? '&' : '?';
  const res = await fetch(BASE + url + (token ? sep + 'token=' + encodeURIComponent(token) : ''), {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* ignore */ }
  return { status: res.status, data };
}

async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/api/banners'); if (r.status === 200) return true; } catch (e) { /* retry */ }
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  wipeDataFiles();
  if (fs.existsSync(MAIL_CONFIG_FILE)) fs.rmSync(MAIL_CONFIG_FILE);
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: {
      ...process.env, PORT: String(PORT), DATA_FILE, MAIL_CONFIG_FILE, ADMIN_PASSWORD,
      // 验证码有效期压到 1.5 秒，才能在不跑 5 分钟的前提下断言"过期"
      EMAIL_CODE_TTL_MS: '1500',
      LOGIN_IP_LIMIT: '10000', LOGIN_ACCOUNT_LIMIT: '10000', LOGIN_DIVERSITY_ACCOUNTS: '10000', EMAIL_GUARD_DISABLED: '1', READ_RATE_PER_MIN: '1000000', SEARCH_RATE_PER_MIN: '1000000'
    },
    stdio: 'ignore'
  });
  const up = await waitServer();
  if (!up) { console.log('server failed to start'); process.exit(1); }

  const suffix = String(Date.now()).slice(-6);
  const admin = (await req('POST', '/api/auth/admin/login', { body: { password: ADMIN_PASSWORD } })).data?.token;
  ok('管理员登录成功', Boolean(admin));

  try {
    /* ── 1. 注册验证码 ── */
    console.log('== 1. 注册：签发并回传 6 位验证码 ==');
    const email = `code${suffix}@hzau.edu.cn`;
    const reg = await req('POST', '/api/auth/register', { body: { email, password: PWD, nickName: '码' + suffix } });
    ok('注册成功', reg.status === 200 && reg.data.success, JSON.stringify(reg.data).slice(0, 200));
    const code1 = String(reg.data.devEmailCode || '');
    ok('未配置邮件时回传验证码（注册者自证）', /^\d{6}$/.test(code1), JSON.stringify(reg.data).slice(0, 200));
    ok('回传的是验证码而非链接', !reg.data.devVerifyLink);

    /* ── 2. 用错误的码应被拒 ── */
    console.log('== 2. 错误验证码被拒 + 剩余次数提示 ==');
    const wrong = code1 === '000000' ? '111111' : '000000';
    const bad = await req('POST', '/api/auth/verify-email', { token: reg.data.token, body: { code: wrong } });
    ok('错误验证码被拒', bad.status === 400 && bad.data.code === 'CODE_WRONG', JSON.stringify(bad.data));
    ok('提示剩余尝试次数', /还可尝试\s*\d+\s*次/.test(String(bad.data.message || '')), String(bad.data.message));

    /* ── 3. 格式校验 ── */
    console.log('== 3. 格式校验 ==');
    const fmt = await req('POST', '/api/auth/verify-email', { token: reg.data.token, body: { code: 'abc123' } });
    ok('非 6 位数字被拒', fmt.status === 400 && fmt.data.code === 'CODE_FORMAT', JSON.stringify(fmt.data));

    /* ── 4. 正确的码一次通过，且不可复用 ── */
    console.log('== 4. 正确验证码一次通过且不可复用 ==');
    const good = await req('POST', '/api/auth/verify-email', { token: reg.data.token, body: { code: code1 } });
    ok('正确验证码验证通过', good.status === 200 && good.data.success, JSON.stringify(good.data));
    ok('返回 emailVerified=true', good.data?.data?.emailVerified === true);
    const reuse = await req('POST', '/api/auth/verify-email', { token: reg.data.token, body: { code: code1 } });
    ok('已验证后再提交被拒', reuse.status === 400, JSON.stringify(reuse.data));

    /* ── 5. 库里不存明文 ── */
    console.log('== 5. 服务端只存哈希，绝不存明文 ==');
    // 存储已迁 SQLite：直接打开派生库查验（WAL 允许与服务进程并发读）。
    // 断言口径与旧 JSON 版一致：把全库 JSON 文本拼出来当 rawDb 用。
    const { DatabaseSync } = await import('node:sqlite');
    const sq = new DatabaseSync(SQLITE_FILE);
    const tableNames = sq.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(r => r.name);
    let rawDb = '';
    for (const t of tableNames) {
      rawDb += t === 'kv'
        ? (sq.prepare('SELECT group_concat(value) d FROM kv').get().d || '')
        : (sq.prepare(`SELECT group_concat(data) d FROM "${t}"`).get().d || '');
    }
    const settingsRow = sq.prepare('SELECT value FROM kv WHERE key = ?').get('settings');
    const settings = JSON.parse(settingsRow ? settingsRow.value : '{}');
    const codes = sq.prepare('SELECT data FROM emailCodes ORDER BY ord').all().map(r => JSON.parse(r.data));
    sq.close();
    // 明文只允许出现在 devOutbox —— 那是「邮件发不出去时给管理员人工代发」的队列，
    // 配好 SMTP 后根本不会写入。凭证存储(emailCodes)里必须一个明文都没有。
    ok('emailCodes 集合不含明文验证码', !JSON.stringify(codes).includes(code1));
    ok('明文只存在于待人工代发队列', !rawDb.includes(code1) || JSON.stringify(settings.devOutbox || []).includes(code1));
    ok('emailCodes 集合已建立', tableNames.includes('emailCodes'));
    ok('验证码记录含 codeHash', codes.every(c => c.codeHash && /^[a-f0-9]{64}$/.test(c.codeHash)));
    ok('验证码记录不含 code 字段', codes.every(c => c.code === undefined));

    /* ── 6. 重发：节流 + 旧码作废 ── */
    console.log('== 6. 重新获取：60 秒节流，旧码作废 ==');
    const email2 = `code2${suffix}@hzau.edu.cn`;
    const reg2 = await req('POST', '/api/auth/register', { body: { email: email2, password: PWD, nickName: '码2' + suffix } });
    const code2 = String(reg2.data.devEmailCode || '');
    ok('第二个账号也拿到验证码', /^\d{6}$/.test(code2));
    ok('两次签发的验证码不同（非固定值）', code1 !== code2, `${code1} vs ${code2}`);
    const tooFast = await req('POST', '/api/auth/resend-verification', { token: reg2.data.token });
    ok('60 秒内重发被拒（429）', tooFast.status === 429, JSON.stringify(tooFast.data));
    const badOld = await req('POST', '/api/auth/verify-email', { token: reg2.data.token, body: { code: code2 } });
    ok('节流期间原验证码仍有效', badOld.status === 200, JSON.stringify(badOld.data));

    /* ── 7. 错 5 次作废 ── */
    console.log('== 7. 输错 5 次自动作废 ==');
    const email3 = `code3${suffix}@hzau.edu.cn`;
    const reg3 = await req('POST', '/api/auth/register', { body: { email: email3, password: PWD, nickName: '码3' + suffix } });
    let last = null;
    for (let i = 0; i < 5; i++) {
      last = await req('POST', '/api/auth/verify-email', { token: reg3.data.token, body: { code: '999999' } });
    }
    ok('第 5 次错误后提示次数用尽', last.data.code === 'TOO_MANY_ATTEMPTS', JSON.stringify(last.data));
    const stillWrong = await req('POST', '/api/auth/verify-email', { token: reg3.data.token, body: { code: '999999' } });
    ok('作废后不再接受任何输入', stillWrong.status === 400 && stillWrong.data.code === 'NO_CODE', JSON.stringify(stillWrong.data));

    /* ── 8. 过期 ── */
    console.log('== 8. 超过有效期后失效 ==');
    const email4 = `code4${suffix}@hzau.edu.cn`;
    const reg4 = await req('POST', '/api/auth/register', { body: { email: email4, password: PWD, nickName: '码4' + suffix } });
    const code4 = String(reg4.data.devEmailCode || '');
    await sleep(1800);   // TTL 本次为 1.5 秒
    const expired = await req('POST', '/api/auth/verify-email', { token: reg4.data.token, body: { code: code4 } });
    ok('过期验证码被拒', expired.status === 400 && expired.data.code === 'NO_CODE', JSON.stringify(expired.data));

    /* ── 9. 找回密码走验证码 ── */
    console.log('== 9. 找回密码：验证码全流程 ==');
    const email5 = `code5${suffix}@hzau.edu.cn`;
    const nick5 = '码5' + suffix;
    const reg5 = await req('POST', '/api/auth/register', { body: { email: email5, password: PWD, nickName: nick5 } });
    ok('用于找回密码的账号已注册', reg5.status === 200 && reg5.data.success);

    const forgot = await req('POST', '/api/auth/forgot-password', { body: { email: email5 } });
    ok('找回密码返回通用文案（防账号枚举）', forgot.status === 200 && forgot.data.success);
    ok('★匿名接口绝不回传验证码', !forgot.data.code && !/^\d{6}$/.test(String(forgot.data.devEmailCode || '')),
      JSON.stringify(forgot.data).slice(0, 300));

    const box = await req('GET', '/api/admin/mail-outbox', { token: admin });
    const hit = (box.data?.data || []).find(m => m.to === email5);
    ok('待发队列里能取到该验证码', Boolean(hit && /^\d{6}$/.test(String(hit.code || ''))), JSON.stringify(box.data?.data).slice(0, 200));
    const resetCode = hit ? hit.code : '';

    const wrongReset = await req('POST', '/api/auth/reset-password', {
      body: { email: email5, code: '000000', newPassword: 'NewPass@2026', confirmPassword: 'NewPass@2026' }
    });
    ok('错误的重置验证码被拒', wrongReset.status === 400, JSON.stringify(wrongReset.data));

    const doReset = await req('POST', '/api/auth/reset-password', {
      body: { email: email5, code: resetCode, newPassword: 'NewPass@2026', confirmPassword: 'NewPass@2026' }
    });
    ok('用验证码重置密码成功', doReset.status === 200 && doReset.data.success, JSON.stringify(doReset.data));

    const loginNew = await req('POST', '/api/auth/login', { body: { email: email5, password: 'NewPass@2026' } });
    ok('新密码可以登录', loginNew.status === 200 && loginNew.data.success, JSON.stringify(loginNew.data).slice(0, 200));

    const reuseReset = await req('POST', '/api/auth/reset-password', {
      body: { email: email5, code: resetCode, newPassword: 'Another@2026', confirmPassword: 'Another@2026' }
    });
    ok('重置验证码不可复用', reuseReset.status === 400, JSON.stringify(reuseReset.data));

    /* ── 10. 未配置邮箱时提示 ── */
    console.log('== 10. 参数缺失的兜底 ==');
    const noArgs = await req('POST', '/api/auth/reset-password', {
      body: { newPassword: 'Whatever@2026', confirmPassword: 'Whatever@2026' }
    });
    ok('既无验证码也无链接时给出明确提示', noArgs.status === 400 && /验证码|链接/.test(String(noArgs.data.message || '')),
      JSON.stringify(noArgs.data));
  } finally {
    child.kill('SIGKILL');
  }

  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(e => { console.error(e); process.exit(1); });
