/* 账号系统验收：注册/邮箱验证/登录/锁定/刷新轮换/找回重置/防枚举/权限 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_FILE = path.join(__dirname, '..', 'data', 'test-auth.json');
const wipeDataFiles = () => { for (const f of [DATA_FILE, DATA_FILE.replace(/\.json$/, '.sqlite'), DATA_FILE.replace(/\.json$/, '.sqlite-wal'), DATA_FILE.replace(/\.json$/, '.sqlite-shm')]) fs.rmSync(f, { force: true }); };
// 本套用例跑的是「邮件服务不可用」场景（注册/找回都靠验证码兜底 + 管理员代发），
// 因此必须用一份临时的邮件配置把 SMTP 关掉：既保证用例可重复，也绝不会真发出邮件。
// 注意不要碰线上要用的 server/mail-config.json。
const MAIL_CONFIG_FILE = path.join(__dirname, '..', 'data', 'test-auth-mail.json');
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

async function main() {
  wipeDataFiles();
  fs.writeFileSync(MAIL_CONFIG_FILE, JSON.stringify({ enabled: false }));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: {
      ...process.env, PORT: String(PORT), DATA_FILE, ADMIN_PASSWORD: 'auth-test-pw',
      MAIL_CONFIG_FILE, SKIP_MAIL_VERIFY: '1',
      // 本套用例只验证功能，不限流；限流与枚举防护由 test-login-security.mjs 专测
      LOGIN_IP_LIMIT: '10000', LOGIN_ACCOUNT_LIMIT: '10000', LOGIN_DIVERSITY_ACCOUNTS: '10000', EMAIL_GUARD_DISABLED: '1', READ_RATE_PER_MIN: '1000000', SEARCH_RATE_PER_MIN: '1000000'
    },
    stdio: 'ignore'
  });
  const up = await waitServer();
  if (!up) { console.log('server failed to start'); process.exit(1); }

  const suffix = String(Date.now()).slice(-6);
  const email = `stu${suffix}@hzau.edu.cn`;
  const nick = '同学' + suffix;
  const pwd = 'hzau2026ab';

  console.log('== 1. 注册与校验 ==');
  const weak = await req('POST', '/api/auth/register', { body: { email, password: '123', nickName: nick } });
  ok('弱密码被拒', weak.status === 400, String(weak.status));
  const badMail = await req('POST', '/api/auth/register', { body: { email: 'not-an-email', password: pwd, nickName: nick } });
  ok('非法邮箱被拒', badMail.status === 400);
  const mismatch = await req('POST', '/api/auth/register', { body: { email, password: pwd, confirmPassword: pwd + 'x', nickName: nick } });
  ok('两次密码不一致被拒', mismatch.status === 400);
  const reg = await req('POST', '/api/auth/register', { body: { email, password: pwd, confirmPassword: pwd, nickName: nick } });
  ok('注册成功', reg.status === 200 && reg.data.success, JSON.stringify(reg.data));
  ok('注册返回 access + refresh', Boolean(reg.data.token && reg.data.refreshToken));
  ok('密码不明文返回', !JSON.stringify(reg.data).includes(pwd));
  const dup = await req('POST', '/api/auth/register', { body: { email, password: pwd, nickName: nick + 'x' } });
  ok('重复邮箱注册被拒 409', dup.status === 409);
  ok('注册后未验证邮箱', reg.data.userData && reg.data.userData.emailVerified === false);
  // 邮件服务不可用（本环境未配 SMTP）时，邮箱验证不得成为硬门槛，否则谁也发不了东西
  const publishUnverified = await req('POST', '/api/books', { token: reg.data.token, body: { title: '未验证测试', price: 1, condition: '八成新', imageUrls: ['/x.jpg'] } });
  ok('邮件服务不可用时邮箱验证不阻塞（NOT_VERIFIED 而非 EMAIL_NOT_VERIFIED）',
    publishUnverified.status === 403 && publishUnverified.data.code === 'NOT_VERIFIED',
    JSON.stringify(publishUnverified.data));

  console.log('== 2. 邮箱验证（6 位验证码）==');
  const devCode = String(reg.data.devEmailCode || '');
  ok('开发模式回传 6 位验证码（邮件没发出去时）', /^\d{6}$/.test(devCode), JSON.stringify(reg.data));
  ok('验证码是随机值（不是写死的固定码）', devCode !== '123456' && devCode !== '000000' && devCode !== '111111');
  ok('注册响应不回传验证链接', !reg.data.devVerifyLink);
  const wrongCode = devCode === '123456' ? '654321' : '123456';
  const badVerify = await req('POST', '/api/auth/verify-email', { token: reg.data.token, body: { code: wrongCode } });
  ok('错误验证码被拒', badVerify.status === 400 && badVerify.data.code === 'CODE_WRONG', JSON.stringify(badVerify.data));
  const badFormat = await req('POST', '/api/auth/verify-email', { token: reg.data.token, body: { code: 'abc12' } });
  ok('非 6 位数字验证码被拒', badFormat.status === 400 && badFormat.data.code === 'CODE_FORMAT', JSON.stringify(badFormat.data));
  const noLogin = await req('POST', '/api/auth/verify-email', { body: { code: devCode } });
  ok('未登录提交验证码被拒（401）', noLogin.status === 401, String(noLogin.status));
  const verified = await req('POST', '/api/auth/verify-email', { token: reg.data.token, body: { code: devCode } });
  ok('验证码验证邮箱成功', verified.status === 200 && verified.data.data.emailVerified === true, JSON.stringify(verified.data));
  const reuse = await req('POST', '/api/auth/verify-email', { token: reg.data.token, body: { code: devCode } });
  ok('验证码一次性（重用失败）', reuse.status === 400, JSON.stringify(reuse.data));

  console.log('== 3. 登录 ==');
  const wrongPwd = await req('POST', '/api/auth/login', { body: { email, password: 'wrongpass123' } });
  ok('错误密码被拒 401', wrongPwd.status === 401);
  ok('错误提示不泄露账号是否存在', (wrongPwd.data.message || '').includes('错误'));
  const login = await req('POST', '/api/auth/login', { body: { email, password: pwd } });
  ok('邮箱登录成功', login.status === 200 && Boolean(login.data.token && login.data.refreshToken));
  const loginNick = await req('POST', '/api/auth/login', { body: { email: nick, password: pwd } });
  ok('昵称登录成功', loginNick.status === 200);
  const me = await req('GET', '/api/auth/me', { token: login.data.token });
  ok('/me 返回邮箱与验证状态', me.data.data.email === email && me.data.data.emailVerified === true);

  console.log('== 4. 刷新令牌轮换 ==');
  const oldRefresh = login.data.refreshToken;
  const refreshed = await req('POST', '/api/auth/refresh', { body: { refreshToken: oldRefresh } });
  ok('刷新成功并换发新令牌', refreshed.status === 200 && Boolean(refreshed.data.token && refreshed.data.refreshToken));
  ok('新旧 refresh 不同', refreshed.data.refreshToken !== oldRefresh);
  const reuseOld = await req('POST', '/api/auth/refresh', { body: { refreshToken: oldRefresh } });
  ok('旧 refresh 重用被拒（轮换生效）', reuseOld.status === 401);
  const afterReuse = await req('POST', '/api/auth/refresh', { body: { refreshToken: refreshed.data.refreshToken } });
  ok('检测到重用后整账号下线', afterReuse.status === 401);

  console.log('== 5. 防暴力破解 ==');
  const email2 = `lock${suffix}@hzau.edu.cn`;
  const reg2 = await req('POST', '/api/auth/register', { body: { email: email2, password: pwd, nickName: '锁' + suffix } });
  const t2 = reg2.data.token;
  for (let i = 0; i < 5; i++) await req('POST', '/api/auth/login', { body: { email: email2, password: 'badpass123' } });
  const locked = await req('POST', '/api/auth/login', { body: { email: email2, password: pwd } });
  ok('连续 5 次失败后账号锁定', locked.status === 429, String(locked.status));
  ok('锁定响应带 ACCOUNT_LOCKED 码与剩余时间', locked.data.code === 'ACCOUNT_LOCKED' && typeof locked.data.retryAfterMinutes === 'number');

  console.log('== 6. 找回密码 ==');
  const forgot = await req('POST', '/api/auth/forgot-password', { body: { email } });
  ok('找回密码请求成功（不泄露账号是否存在）', forgot.status === 200);
  const forgotUnknown = await req('POST', '/api/auth/forgot-password', { body: { email: 'nobody' + suffix + '@hzau.edu.cn' } });
  ok('未知邮箱同样返回 200（防枚举）', forgotUnknown.status === 200);
  // 安全红线：验证码绝不能回传给匿名请求方（否则提交他人邮箱即可接管账号）
  ok('响应体不含验证码（防账号接管）',
    !forgot.data.devEmailCode && !JSON.stringify(forgot.data || {}).includes('/resetPassword') && !/\d{6}/.test(JSON.stringify(forgot.data || {})),
    JSON.stringify(forgot.data));
  // 邮件服务不可用时，验证码只对管理员可见（后台人工代发通道）
  const adminLogin = await req('POST', '/api/auth/admin/login', { body: { password: 'auth-test-pw' } });
  const outbox = await req('GET', '/api/admin/mail-outbox', { token: adminLogin.data.token });
  ok('管理员可取回待发邮件（人工代发兜底）', outbox.status === 200 && Array.isArray(outbox.data.data));
  const lastMail = (outbox.data.data || []).find(m => m.to === email && /重置/.test(String(m.subject || ''))) || {};
  const resetCode = String(lastMail.code || '');
  ok('待发队列中包含该用户的 6 位重置验证码', /^\d{6}$/.test(resetCode), JSON.stringify(lastMail));
  ok('重置邮件不含重置链接', !String(lastMail.link || ''));
  const wrongReset = resetCode === '123456' ? '654321' : '123456';
  const badReset = await req('POST', '/api/auth/reset-password', { body: { email, code: wrongReset, newPassword: 'newpass123' } });
  ok('错误重置验证码被拒', badReset.status === 400, JSON.stringify(badReset.data));
  const weakReset = await req('POST', '/api/auth/reset-password', { body: { email, code: resetCode, newPassword: '123' } });
  ok('重置弱密码被拒', weakReset.status === 400);
  const newPwd = 'hzau2026cd';
  const reset = await req('POST', '/api/auth/reset-password', { body: { email, code: resetCode, newPassword: newPwd, confirmPassword: newPwd } });
  ok('重置密码成功', reset.status === 200, JSON.stringify(reset.data));
  const loginNew = await req('POST', '/api/auth/login', { body: { email, password: newPwd } });
  ok('新密码可登录', loginNew.status === 200);
  const loginOld = await req('POST', '/api/auth/login', { body: { email, password: pwd } });
  ok('旧密码已失效', loginOld.status === 401);
  const reuseReset = await req('POST', '/api/auth/reset-password', { body: { email, code: resetCode, newPassword: 'hzau2026ef' } });
  ok('重置验证码一次性', reuseReset.status === 400, JSON.stringify(reuseReset.data));

  console.log('== 7. 改密与登出 ==');
  const changeWrong = await req('PUT', '/api/users/me/password', { token: loginNew.data.token, body: { oldPassword: 'nope1234', newPassword: 'hzau2026gh' } });
  ok('旧密码错误不能改密', changeWrong.status === 400);
  const changed = await req('PUT', '/api/users/me/password', { token: loginNew.data.token, body: { oldPassword: newPwd, newPassword: 'hzau2026gh', confirmPassword: 'hzau2026gh' } });
  ok('修改密码成功', changed.status === 200 && Boolean(changed.data.token));
  const sessions = await req('GET', '/api/auth/sessions', { token: changed.data.token });
  ok('可查询会话列表', sessions.status === 200 && Array.isArray(sessions.data.data));
  const out = await req('POST', '/api/auth/logout', { body: { refreshToken: changed.data.refreshToken } });
  ok('登出成功', out.status === 200);
  const reuseAfterLogout = await req('POST', '/api/auth/refresh', { body: { refreshToken: changed.data.refreshToken } });
  ok('登出后刷新令牌失效', reuseAfterLogout.status === 401);

  console.log('== 8. 旧演示账号兼容 ==');
  const legacy = await req('POST', '/api/auth/login', { body: { clientId: 'legacy-client-id-0001', nickName: '老用户' } });
  ok('旧 clientId 登录仍可用', legacy.status === 200);
  const legacyPublish = await req('POST', '/api/books', { token: legacy.data.token, body: { title: 'legacy', price: 1, condition: '八成新', imageUrls: ['/x.jpg'] } });
  ok('旧账号未因邮箱验证被误拦（返回 NOT_VERIFIED 而非 EMAIL_NOT_VERIFIED）',
    legacyPublish.status === 403 && legacyPublish.data.code === 'NOT_VERIFIED', JSON.stringify(legacyPublish.data));

  child.kill();
  wipeDataFiles();
  if (fs.existsSync(MAIL_CONFIG_FILE)) fs.rmSync(MAIL_CONFIG_FILE);
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('crash:', e); process.exit(1); });
