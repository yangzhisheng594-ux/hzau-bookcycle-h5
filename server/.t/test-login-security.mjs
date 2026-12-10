/* 登录加固与后台处置验收（P0-1 / P0-2 / P0-4 / P0-5）
 *
 * 与 test-auth.mjs 的分工：那套只验功能（限流调到极大），本套专验安全策略本身，
 * 因此把阈值调小，并用 X-Forwarded-For 模拟不同来源 IP（clientIp() 优先读该头）。
 *
 * 覆盖：
 *   P0-1 统一失败文案 + dummy bcrypt 时序抹平（防账号枚举）
 *   P0-2 三层防护：账号锁定 429 / IP 维度 429 / 同 IP 多账号强制人机校验
 *   P0-5 用户完整画像（登录 IP、登录次数、注册 IP、脱敏与查看审计）
 *   登录审计：谁登录成功、谁没登上来、失败原因
 *   P0-4 账号处置：冻结/解冻、限制发布、限制购买、批量下架、黑名单
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_FILE = path.join(__dirname, '..', 'data', 'test-login-security.json');
const wipeDataFiles = () => { for (const f of [DATA_FILE, DATA_FILE.replace(/\.json$/, '.sqlite'), DATA_FILE.replace(/\.json$/, '.sqlite-wal'), DATA_FILE.replace(/\.json$/, '.sqlite-shm')]) fs.rmSync(f, { force: true }); };
const ADMIN_PW = 'login-sec-pw';

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? ' -> ' + extra : '')); }
};

async function req(method, url, { body, token, ip } = {}) {
  const sep = url.includes('?') ? '&' : '?';
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  if (ip) headers['X-Forwarded-For'] = ip;
  const res = await fetch(BASE + url + (token ? sep + 'token=' + encodeURIComponent(token) : ''), {
    method, headers, body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* ignore */ }
  return { status: res.status, data };
}

async function waitServer() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE + '/api/banners'); if (r.status === 200) return true; } catch (e) { /* retry */ }
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

async function main() {
  wipeDataFiles();
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: {
      ...process.env, PORT: String(PORT), DATA_FILE, ADMIN_PASSWORD: ADMIN_PW,
      TRUST_PROXY: '1',                 // 本套用 XFF 模拟不同 IP，测试实例显式开启
      LOGIN_IP_LIMIT: '6',              // 同一 IP 每分钟 6 次即触发
      LOGIN_ACCOUNT_LIMIT: '10000',     // 账号频率放宽，避免干扰锁定用例
      LOGIN_DIVERSITY_ACCOUNTS: '2',    // 同 IP 命中第 3 个账号即要求人机校验
      // 注册验证码防护默认开启（要打人机校验 + 前置令牌），本套只测登录，这里关掉
      EMAIL_GUARD_DISABLED: '1', READ_RATE_PER_MIN: '1000000', SEARCH_RATE_PER_MIN: '1000000'
    },
    stdio: 'ignore'
  });
  const up = await waitServer();
  if (!up) { console.log('server failed to start'); process.exit(1); }

  const suffix = String(Date.now()).slice(-6);
  const pwd = 'hzau2026ab';

  try {
    const adminLogin = await req('POST', '/api/auth/admin/login', { body: { password: ADMIN_PW } });
    const adminToken = adminLogin.data.token;
    ok('管理员登录成功', adminLogin.status === 200 && !!adminToken);

    /* ---------------- P0-1 防账号枚举 ---------------- */
    console.log('\n== P0-1 登录失败文案统一 + 时序抹平 ==');
    const realEmail = `enum${suffix}@hzau.edu.cn`;
    await req('POST', '/api/auth/register', { body: { email: realEmail, password: pwd, nickName: '枚举' + suffix } });
    const IP1 = '10.0.0.1';
    const t0 = Date.now();
    const noSuch = await req('POST', '/api/auth/login', { body: { email: `ghost${suffix}@hzau.edu.cn`, password: pwd }, ip: IP1 });
    const dNoSuch = Date.now() - t0;
    const t1 = Date.now();
    const wrongPwd = await req('POST', '/api/auth/login', { body: { email: realEmail, password: 'wrongpass123' }, ip: IP1 });
    const dWrong = Date.now() - t1;

    ok('不存在的账号返回 401', noSuch.status === 401, String(noSuch.status));
    ok('存在的账号+错误密码返回 401', wrongPwd.status === 401, String(wrongPwd.status));
    ok('两条分支文案逐字一致', noSuch.data.message === wrongPwd.data.message,
      `"${noSuch.data.message}" vs "${wrongPwd.data.message}"`);
    ok('失败文案为「账号或密码错误」', noSuch.data.message === '账号或密码错误', String(noSuch.data.message));
    ok('不存在的账号也执行了 bcrypt（耗时 >= 20ms）', dNoSuch >= 20, `${dNoSuch}ms`);
    ok('两条分支耗时同量级（比值 < 3）', Math.max(dNoSuch, dWrong) / Math.max(1, Math.min(dNoSuch, dWrong)) < 3,
      `不存在=${dNoSuch}ms 密码错=${dWrong}ms`);

    /* ---------------- P0-2 第 1 层：账号锁定 ---------------- */
    console.log('\n== P0-2-a 账号维度：连续 5 次失败锁定 15 分钟 → 429 ==');
    const IP2 = '10.0.0.2';
    const lockEmail = `lock${suffix}@hzau.edu.cn`;
    await req('POST', '/api/auth/register', { body: { email: lockEmail, password: pwd, nickName: '锁定' + suffix } });
    const codes = [];
    for (let i = 1; i <= 5; i++) {
      const r = await req('POST', '/api/auth/login', { body: { email: lockEmail, password: 'badpass123' }, ip: IP2 });
      codes.push(r.status);
    }
    ok('前 4 次失败为 401', codes.slice(0, 4).every(c => c === 401), codes.join(','));
    ok('第 5 次失败触发锁定并返回 429', codes[4] === 429, codes.join(','));
    const sixth = await req('POST', '/api/auth/login', { body: { email: lockEmail, password: pwd }, ip: IP2 });
    ok('第 6 次用正确密码仍返回 429', sixth.status === 429, String(sixth.status));
    ok('锁定响应含 ACCOUNT_LOCKED 与剩余分钟', sixth.data.code === 'ACCOUNT_LOCKED' && sixth.data.retryAfterMinutes > 0,
      JSON.stringify(sixth.data));
    ok('锁定提示含「账号已临时锁定」', String(sixth.data.message).includes('账号已临时锁定'), String(sixth.data.message));
    const fromOtherIp = await req('POST', '/api/auth/login', { body: { email: lockEmail, password: pwd }, ip: '10.0.0.21' });
    ok('锁定是账号级（换 IP 仍被锁）', fromOtherIp.status === 429, String(fromOtherIp.status));

    /* ---------------- P0-2 第 2 层：IP 维度限流 ---------------- */
    console.log('\n== P0-2-b IP 维度：同一 IP 每分钟超过阈值 → 429 + 退避 ==');
    const IP3 = '10.0.0.3';
    const ghost = `ghost2${suffix}@hzau.edu.cn`;
    const ipCodes = [];
    for (let i = 1; i <= 7; i++) {
      const r = await req('POST', '/api/auth/login', { body: { email: ghost, password: pwd }, ip: IP3 });
      ipCodes.push(r.status);
    }
    ok('阈值内（前 6 次）返回 401', ipCodes.slice(0, 6).every(c => c === 401), ipCodes.join(','));
    const limited = await req('POST', '/api/auth/login', { body: { email: ghost, password: pwd }, ip: IP3 });
    ok('超出阈值返回 429', limited.status === 429, String(limited.status));
    ok('限流响应含 RATE_LIMITED 与退避秒数', limited.data.code === 'RATE_LIMITED' && limited.data.retryAfter > 0, JSON.stringify(limited.data));

    /* ---------------- P0-2 第 3 层：多账号人机校验 ---------------- */
    console.log('\n== P0-2-c 同 IP 撞多个账号 → 强制人机校验 ==');
    const IP4 = '10.0.0.4';
    const a1 = await req('POST', '/api/auth/login', { body: { email: `d1${suffix}@x.com`, password: pwd }, ip: IP4 });
    const a2 = await req('POST', '/api/auth/login', { body: { email: `d2${suffix}@x.com`, password: pwd }, ip: IP4 });
    const a3 = await req('POST', '/api/auth/login', { body: { email: `d3${suffix}@x.com`, password: pwd }, ip: IP4 });
    ok('前两个账号不触发校验', a1.data.code !== 'CHALLENGE_REQUIRED' && a2.data.code !== 'CHALLENGE_REQUIRED');
    ok('第三个不同账号触发 CHALLENGE_REQUIRED', a3.status === 403 && a3.data.code === 'CHALLENGE_REQUIRED', JSON.stringify(a3.data));
    ok('返回可作答的校验题', Boolean(a3.data.challenge && a3.data.challenge.challengeId && a3.data.challenge.question),
      JSON.stringify(a3.data.challenge));
    // 错误答案 → 仍被拦截
    const badAnswer = await req('POST', '/api/auth/login', {
      body: { email: `d3${suffix}@x.com`, password: pwd, challengeId: a3.data.challenge.challengeId, challengeAnswer: -1 }, ip: IP4
    });
    ok('错误答案仍被拦截', badAnswer.data.code === 'CHALLENGE_REQUIRED', JSON.stringify(badAnswer.data));
    // 正确答案 → 放行（账号不存在，故最终 401，但不再是 CHALLENGE_REQUIRED）
    const q = badAnswer.data.challenge.question;
    const nums = q.match(/\d+/g);
    const answer = Number(nums[0]) + Number(nums[1]);
    const solved = await req('POST', '/api/auth/login', {
      body: { email: `d3${suffix}@x.com`, password: pwd, challengeId: badAnswer.data.challenge.challengeId, challengeAnswer: answer }, ip: IP4
    });
    ok('答对校验题后放行（不再要求校验）', solved.data.code !== 'CHALLENGE_REQUIRED', JSON.stringify(solved.data));
    ok('单独取题接口可用', (await req('GET', '/api/auth/login-challenge')).data.challenge.question.includes('='));

    /* ---------------- 登录成功清零 ---------------- */
    console.log('\n== P0-2-d 登录成功清零失败计数 ==');
    const IP5 = '10.0.0.5';
    const clearEmail = `clear${suffix}@hzau.edu.cn`;
    const reg5 = await req('POST', '/api/auth/register', { body: { email: clearEmail, password: pwd, nickName: '清零' + suffix } });
    for (let i = 0; i < 3; i++) await req('POST', '/api/auth/login', { body: { email: clearEmail, password: 'nope12345' }, ip: IP5 });
    const okLogin = await req('POST', '/api/auth/login', { body: { email: clearEmail, password: pwd }, ip: IP5 });
    ok('未达上限时正确密码可登录', okLogin.status === 200 && !!okLogin.data.token, String(okLogin.status));
    const clearUserId = reg5.data.userData.user_id;
    const detailAfter = await req('GET', `/api/admin/users/${clearUserId}`, { token: adminToken });
    ok('登录成功后失败计数归零', detailAfter.data.data.risk.failedLogins === 0, String(detailAfter.data.data.risk.failedLogins));

    /* ---------------- P0-5 用户完整画像 ---------------- */
    console.log('\n== P0-5 后台用户详情与登录画像 ==');
    const detail = await req('GET', `/api/admin/users/${clearUserId}`, { token: adminToken });
    const d = detail.data.data;
    ok('详情接口返回完整分组', detail.status === 200 && d.basic && d.verify && d.contact && d.trade && d.risk, JSON.stringify(Object.keys(d || {})));
    ok('含注册 IP', Boolean(d.basic.registerIp), String(d.basic.registerIp));
    ok('含最后登录 IP 与登录次数', d.basic.lastLoginIp === IP5 && d.basic.loginCount >= 1,
      `ip=${d.basic.lastLoginIp} count=${d.basic.loginCount}`);
    ok('含最后登录时间', Boolean(d.basic.lastLoginAt), String(d.basic.lastLoginAt));
    ok('含登录设备数', typeof d.basic.deviceCount === 'number', String(d.basic.deviceCount));
    ok('含风控字段（信用分/违规/冻结/黑名单）',
      typeof d.risk.creditScore === 'number' && d.risk.frozen === false && d.risk.blacklisted === false);
    ok('含最近登录记录', Array.isArray(d.loginAttempts) && d.loginAttempts.length > 0, String(d.loginAttempts && d.loginAttempts.length));
    ok('联系方式默认脱敏（未显式查看）', d.contact.revealed === false);
    const detailReveal = await req('GET', `/api/admin/users/${clearUserId}?revealContacts=1`, { token: adminToken });
    ok('显式查看时标记为已披露', detailReveal.data.data.contact.revealed === true);
    const notFound = await req('GET', '/api/admin/users/999999', { token: adminToken });
    ok('用户不存在返回 404', notFound.status === 404, String(notFound.status));
    const detailGuard = await req('GET', `/api/admin/users/${clearUserId}`, { token: okLogin.data.token });
    ok('普通用户不能看他人详情', detailGuard.status === 403, String(detailGuard.status));

    /* ---------------- 登录审计：谁登录了/谁没登上来 ---------------- */
    console.log('\n== 登录审计：后台可见「谁登录成功、谁失败、为何失败」 ==');
    const records = await req('GET', '/api/admin/login-records', { token: adminToken });
    ok('登录记录接口可用', records.status === 200 && Array.isArray(records.data.data), String(records.status));
    ok('记录含成功条目', records.data.data.some(r => r.success && r.reasonText === '登录成功'));
    ok('记录含「账号不存在」条目', records.data.data.some(r => r.reasonText === '账号不存在'));
    ok('记录含「密码错误」条目', records.data.data.some(r => r.reasonText === '密码错误'));
    ok('记录含「账号已锁定」条目', records.data.data.some(r => r.reasonText === '账号已锁定'));
    ok('记录含「触发频率限制」条目', records.data.data.some(r => r.reasonText === '触发频率限制'));
    ok('记录含「需要人机校验」条目', records.data.data.some(r => r.reasonText === '需要人机校验'));
    ok('每条记录带 IP 与时间', records.data.data.every(r => typeof r.ip === 'string' && Boolean(r.createdAt)));
    ok('汇总统计齐全', records.data.summary.success > 0 && records.data.summary.fail > 0 && records.data.summary.locked > 0,
      JSON.stringify(records.data.summary));
    const onlyFail = await req('GET', '/api/admin/login-records?result=fail', { token: adminToken });
    ok('可按结果筛选（仅失败）', onlyFail.data.data.length > 0 && onlyFail.data.data.every(r => !r.success));
    const onlySuccess = await req('GET', '/api/admin/login-records?result=success', { token: adminToken });
    ok('可按结果筛选（仅成功）', onlySuccess.data.data.every(r => r.success));
    const searchByIp = await req('GET', `/api/admin/login-records?q=${encodeURIComponent(IP5)}`, { token: adminToken });
    ok('可按 IP 搜索登录记录', searchByIp.data.data.length > 0 && searchByIp.data.data.every(r => r.ip === IP5), String(searchByIp.data.data.length));
    const recGuard = await req('GET', '/api/admin/login-records', { token: okLogin.data.token });
    ok('普通用户不能看登录记录', recGuard.status === 403, String(recGuard.status));

    /* ---------------- P0-4 账号处置 ---------------- */
    console.log('\n== P0-4 后台账号处置 ==');
    // 造一个「已认证」用户（走 clientId 免密登录，再提交认证并审核通过）
    const demo = await req('POST', '/api/auth/login', { body: { clientId: 'dispose-client-' + suffix, nickName: '待处置' + suffix } });
    const demoToken = demo.data.token;
    const demoId = demo.data.userData.user_id;
    await req('POST', '/api/verification', { token: demoToken, body: { proofImage: '/api/files/private/proof-d.jpg' } });
    const pending = await req('GET', '/api/admin/verifications?status=pending', { token: adminToken });
    const mine = pending.data.data.find(v => v.userId === demoId);
    await req('POST', `/api/admin/verifications/${mine.id}/review`, { token: adminToken, body: { approve: true } });
    const approved = await req('GET', '/api/auth/me', { token: demoToken });
    ok('准备：处置目标已认证', approved.data.data.verifyStatus === 'approved');

    // 原因必填
    const noReason = await req('POST', `/api/admin/users/${demoId}/status`, { token: adminToken, body: { action: 'freeze' } });
    ok('处置原因为空被拒', noReason.status === 400, String(noReason.status));
    const badAction = await req('POST', `/api/admin/users/${demoId}/status`, { token: adminToken, body: { action: 'nonsense', reason: 'x' } });
    ok('非法处置动作被拒', badAction.status === 400, String(badAction.status));

    // 限制发布
    const restrictPub = await req('POST', `/api/admin/users/${demoId}/status`, { token: adminToken, body: { action: 'restrict_publish', days: 1, reason: '重复刷屏发布' } });
    ok('限制发布成功', restrictPub.status === 200, JSON.stringify(restrictPub.data));
    const pubBlocked = await req('POST', '/api/books', { token: demoToken, body: { title: '测试书', price: 5, condition: '八成新', imageUrls: ['/a.jpg'] } });
    ok('被限制发布后发布返回 403', pubBlocked.status === 403 && pubBlocked.data.code === 'PUBLISH_RESTRICTED', JSON.stringify(pubBlocked.data));

    // 限制购买
    const restrictBuy = await req('POST', `/api/admin/users/${demoId}/status`, { token: adminToken, body: { action: 'restrict_buy', days: 1, reason: '恶意锁单' } });
    ok('限制购买成功', restrictBuy.status === 200);
    const buyBlocked = await req('POST', '/api/orders', { token: demoToken, body: { items: [{ bookId: 1 }] } });
    ok('被限制购买后下单返回 403', buyBlocked.status === 403 && buyBlocked.data.code === 'BUY_RESTRICTED', JSON.stringify(buyBlocked.data));

    // 解除限制后可发布
    await req('POST', `/api/admin/users/${demoId}/status`, { token: adminToken, body: { action: 'clear_restriction', reason: '申诉通过' } });
    const pubOk = await req('POST', '/api/books', { token: demoToken, body: { title: '违规测试书', price: 6, condition: '八成新', imageUrls: ['/b.jpg'] } });
    ok('解除限制后恢复发布', pubOk.status === 200 && pubOk.data.data.bookId, JSON.stringify(pubOk.data));

    // 批量下架
    const batch = await req('POST', '/api/admin/books/batch-offline', { token: adminToken, body: { userId: demoId, reason: '批量违规下架' } });
    ok('一键下架该用户全部在架商品', batch.status === 200 && batch.data.count >= 1, JSON.stringify(batch.data));
    const detailAfterBatch = await req('GET', `/api/admin/users/${demoId}`, { token: adminToken });
    ok('批量下架后该书已下架', detailAfterBatch.data.data.books.every(b => b.status === 'removed'),
      JSON.stringify(detailAfterBatch.data.data.books.map(b => b.status)));

    // 冻结
    const freeze = await req('POST', `/api/admin/users/${demoId}/status`, { token: adminToken, body: { action: 'freeze', reason: '涉嫌诈骗' } });
    ok('冻结成功', freeze.status === 200, JSON.stringify(freeze.data));
    const frozenUseToken = await req('GET', '/api/auth/me', { token: demoToken });
    ok('冻结后旧令牌立即失效（403 ACCOUNT_FROZEN）',
      frozenUseToken.status === 403 && frozenUseToken.data.code === 'ACCOUNT_FROZEN', JSON.stringify(frozenUseToken.data));
    const frozenPublish = await req('POST', '/api/books', { token: demoToken, body: { title: 'x', price: 1, condition: '八成新', imageUrls: ['/c.jpg'] } });
    ok('冻结后不能发布', frozenPublish.status === 403 && frozenPublish.data.code === 'ACCOUNT_FROZEN');
    const frozenDetail = await req('GET', `/api/admin/users/${demoId}`, { token: adminToken });
    ok('冻结状态写入用户画像', frozenDetail.data.data.risk.frozen === true && frozenDetail.data.data.risk.frozenReason === '涉嫌诈骗',
      JSON.stringify(frozenDetail.data.data.risk));

    // 解冻
    const unfreeze = await req('POST', `/api/admin/users/${demoId}/status`, { token: adminToken, body: { action: 'unfreeze', reason: '误判，已核实' } });
    ok('解冻成功', unfreeze.status === 200);
    const afterUnfreeze = await req('GET', '/api/auth/me', { token: demoToken });
    ok('解冻后令牌恢复可用', afterUnfreeze.status === 200, String(afterUnfreeze.status));

    // 黑名单：需先给该用户一个可登录的密码账号
    const blEmail = `bad${suffix}@hzau.edu.cn`;
    const blReg = await req('POST', '/api/auth/register', { body: { email: blEmail, password: pwd, nickName: '黑名单' + suffix } });
    const blId = blReg.data.userData.user_id;
    const blAbout = await req('POST', `/api/admin/users/${blId}/blacklist`, { token: adminToken, body: { reason: '诈骗，禁止再注册' } });
    ok('列入黑名单成功', blAbout.status === 200 && blAbout.data.blacklist.email === blEmail, JSON.stringify(blAbout.data));
    const blLogin = await req('POST', '/api/auth/login', { body: { email: blEmail, password: pwd }, ip: '10.0.0.9' });
    ok('黑名单账号无法登录', blLogin.status === 403, String(blLogin.status));
    const blReregister = await req('POST', '/api/auth/register', { body: { email: blEmail, password: pwd, nickName: '再注册' + suffix } });
    ok('黑名单邮箱无法再次注册', blReregister.status === 403, String(blReregister.status));
    const blDetail = await req('GET', `/api/admin/users/${blId}`, { token: adminToken });
    ok('黑名单标记写入画像', blDetail.data.data.risk.blacklisted === true);
    const blRemove = await req('POST', `/api/admin/users/${blId}/blacklist`, { token: adminToken, body: { remove: true, reason: '误判' } });
    ok('可移出黑名单', blRemove.status === 200);

    // 权限隔离
    const disposeGuard = await req('POST', `/api/admin/users/${demoId}/status`, { token: okLogin.data.token, body: { action: 'freeze', reason: 'x' } });
    ok('普通用户不能处置账号', disposeGuard.status === 403, String(disposeGuard.status));
    const offlineGuard = await req('POST', '/api/admin/books/batch-offline', { token: okLogin.data.token, body: { userId: demoId, reason: 'x' } });
    ok('普通用户不能批量下架', offlineGuard.status === 403, String(offlineGuard.status));

    console.log('\n== 概览指标含登录维度 ==');
    const stats = await req('GET', '/api/admin/stats', { token: adminToken });
    ok('概览含登录成功/失败统计', stats.data.data.login && typeof stats.data.data.login.successTotal === 'number',
      JSON.stringify(stats.data.data.login));
    ok('概览含在线用户数', typeof stats.data.data.users.onlineNow === 'number');
    ok('概览含从未登录用户数', typeof stats.data.data.users.neverLoggedIn === 'number');
  } catch (err) {
    fail++;
    console.log('  [FAIL] 运行异常: ' + err.message);
    console.error(err);
  } finally {
    child.kill();
  }

  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

main();
