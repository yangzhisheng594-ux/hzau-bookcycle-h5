/* 账号生命周期 + 存储治理验收
 * 覆盖：用户自助注销 / 管理员删除用户 / 数据生命周期清理 / 孤儿图片 / 容量统计
 *      后台清理权限（登录记录删/清、求购帖删、订单删、操作日志清）
 *
 * 设计的核心取舍（本测试逐一守住）：
 *  1) 订单是买卖双方共有记录 → 有交易记录的用户只能「匿名化」，不能物理删，
 *     否则买家订单里的卖家会变成空壳。
 *  2) 注销后密码必须清空 + 旧令牌必须立刻失效（JWT 无法吊销，靠 auth 层拦截）。
 *  3) 物理删除的用户要进 purgedUsers 名单，否则旧令牌会走「载荷兜底」凭空造出用户。
 *  4) 有进行中订单时禁止注销/删除，避免交易半途失去一方。
 *  5) 只有「只写不删」的日志表会无限膨胀 → 必须能按保留期清理，且清理前可预演。
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_FILE = path.join(__dirname, '..', 'data', 'test-lifecycle.json');
const wipeDataFiles = () => { for (const f of [DATA_FILE, DATA_FILE.replace(/\.json$/, '.sqlite'), DATA_FILE.replace(/\.json$/, '.sqlite-wal'), DATA_FILE.replace(/\.json$/, '.sqlite-shm')]) fs.rmSync(f, { force: true }); };
const UPLOAD_PUBLIC = path.join(__dirname, '..', 'uploads', 'public');
// 本套用例不测邮件：用一份「关闭 SMTP」的临时配置，避免吃掉线上那份 mail-config.json，
// 也保证「未验证邮箱不得发布」这条门槛在这些用例里不生效（它们用的是内部测试账号）
const MAIL_CONFIG_FILE = path.join(__dirname, '..', 'data', 'test-lifecycle-mail.json');
const ADMIN_PASSWORD = 'lifecycle-test-pw';
const ORPHAN_NAME = 'orphan-lifecycle-test.jpg';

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

// 注册 + 提交认证 + 管理员审核通过 → 拿到可发布/可下单的账号
async function makeApprovedUser(email, pwd, nick, admin) {
  const reg = await req('POST', '/api/auth/register', { body: { email, password: pwd, nickName: nick } });
  const token = reg.data && reg.data.token;
  const userId = reg.data && reg.data.userData && reg.data.userData.user_id;
  await req('POST', '/api/verification', { token, body: { proofImage: '/api/files/private/' + nick + '.jpg' } });
  const list = await req('GET', '/api/admin/verifications?status=pending', { token: admin });
  const record = (list.data && list.data.data || []).find(v => v.nickName === nick);
  if (record) {
    await req('POST', `/api/admin/verifications/${record.id}/review`, { token: admin, body: { approve: true } });
  }
  return { token, userId };
}

async function main() {
  wipeDataFiles();
  // 预置一个「磁盘上有、但无人引用」的图片，用于验证孤儿图片识别
  fs.mkdirSync(UPLOAD_PUBLIC, { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_PUBLIC, ORPHAN_NAME), 'orphan');

  fs.writeFileSync(MAIL_CONFIG_FILE, JSON.stringify({ enabled: false }));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: {
      ...process.env,
      PORT: String(PORT), DATA_FILE, ADMIN_PASSWORD, MAIL_CONFIG_FILE, SKIP_MAIL_VERIFY: '1',
      // 保留期设成 -1：让「刚写入」的日志也算过期，从而能验证真删逻辑
      LOG_RETENTION_DAYS: '-1',
      // 关掉启动自动清理，否则日志在测试开始前就被清空了
      SKIP_AUTO_CLEANUP: '1',
      LOGIN_IP_LIMIT: '10000', ORDER_RATE_LIMIT: '10000', ORDER_MAX_ACTIVE_LOCKED: '10000', ORDER_CANCEL_COOLDOWN: '0', LOGIN_ACCOUNT_LIMIT: '10000', LOGIN_DIVERSITY_ACCOUNTS: '10000', EMAIL_GUARD_DISABLED: '1', READ_RATE_PER_MIN: '1000000', SEARCH_RATE_PER_MIN: '1000000'
    },
    stdio: 'ignore'
  });
  const up = await waitServer();
  if (!up) { console.log('server failed to start'); process.exit(1); }

  const suffix = String(Date.now()).slice(-6);
  const al = await req('POST', '/api/auth/admin/login', { body: { password: ADMIN_PASSWORD } });
  const admin = al.data && al.data.token;
  ok('管理员登录成功', Boolean(admin));

  /* ============ A. 权限 ============ */
  console.log('== A. 权限 ==');
  const anonDelete = await req('POST', '/api/users/me/delete', { body: { confirm: '注销' } });
  ok('A1 匿名注销被拦截', anonDelete.status === 401, String(anonDelete.status));
  const anonStorage = await req('GET', '/api/admin/storage');
  ok('A2 匿名读存储统计被拦截', anonStorage.status === 403, String(anonStorage.status));
  const anonCleanup = await req('POST', '/api/admin/cleanup', { body: { dryRun: true } });
  ok('A3 匿名触发清理被拦截', anonCleanup.status === 403, String(anonCleanup.status));
  const anonPurge = await req('DELETE', '/api/admin/users/1', { body: { reason: 'x' } });
  ok('A4 匿名删除用户被拦截', anonPurge.status === 403, String(anonPurge.status));

  /* ============ B. 注销参数校验 ============ */
  console.log('== B. 注销参数校验 ==');
  const sellerEmail = `life-seller${suffix}@hzau.edu.cn`;
  const buyerEmail = `life-buyer${suffix}@hzau.edu.cn`;
  const pwd = 'hzau2026ab';
  const seller = await makeApprovedUser(sellerEmail, pwd, '卖家甲' + suffix, admin);
  const buyer = await makeApprovedUser(buyerEmail, pwd, '买家乙' + suffix, admin);
  ok('B0 卖家/买家均已通过认证', Boolean(seller.token) && Boolean(buyer.token));

  const noConfirm = await req('POST', '/api/users/me/delete', { token: seller.token, body: { password: pwd } });
  ok('B1 缺少「注销」二次确认被拒', noConfirm.status === 400, JSON.stringify(noConfirm.data));
  const badConfirm = await req('POST', '/api/users/me/delete', { token: seller.token, body: { password: pwd, confirm: '删除' } });
  ok('B2 确认词不正确被拒', badConfirm.status === 400, JSON.stringify(badConfirm.data));
  const badPwd = await req('POST', '/api/users/me/delete', { token: seller.token, body: { password: 'wrong-pass', confirm: '注销' } });
  ok('B3 密码错误被拒', badPwd.status === 400, JSON.stringify(badPwd.data));
  const meAlive = await req('GET', '/api/auth/me', { token: seller.token });
  ok('B4 校验失败后账号仍可用', meAlive.status === 200 && meAlive.data.success, String(meAlive.status));

  // 制造登录审计记录（成功 + 失败各一次），供后面的清理测试用
  await req('POST', '/api/auth/login', { body: { email: sellerEmail, password: pwd } });
  await req('POST', '/api/auth/login', { body: { email: sellerEmail, password: 'definitely-wrong' } });

  /* ============ C. 进行中订单阻止注销 ============ */
  console.log('== C. 进行中订单阻止注销 ==');
  const pub = await req('POST', '/api/books', {
    token: seller.token,
    body: { title: '生命周期测试教材', price: 12.5, condition: '八成新', imageUrls: ['/uploads/public/life-book.jpg'], major: '水产', grade: '2024' }
  });
  const bookId = pub.data && pub.data.data && (pub.data.data.bookId || pub.data.data.id);
  ok('C1 卖家发布书籍成功', Boolean(bookId), JSON.stringify(pub.data));
  const order = await req('POST', '/api/orders', { token: buyer.token, body: { items: [{ bookId }] } });
  const orderId = order.data && order.data.data && (order.data.data.orderIds || [])[0];
  ok('C2 买家下单锁书成功', Boolean(orderId), JSON.stringify(order.data));

  const blocked = await req('POST', '/api/users/me/delete', { token: seller.token, body: { password: pwd, confirm: '注销' } });
  ok('C3 有进行中订单时注销被拒(409)', blocked.status === 409, String(blocked.status));
  const blockedAdmin = await req('DELETE', `/api/admin/users/${seller.userId}`, { token: admin, body: { reason: '测试' } });
  ok('C4 管理员删除有进行中订单的用户也被拒(409)', blockedAdmin.status === 409, String(blockedAdmin.status));

  /* ============ D. 注销成功后的状态 ============ */
  console.log('== D. 注销成功 ==');
  const cancel = await req('POST', `/api/orders/${orderId}/cancel`, { token: buyer.token, body: { reason: '测试取消' } });
  ok('D1 买家取消订单成功', cancel.status === 200 && cancel.data.success, JSON.stringify(cancel.data));

  const del = await req('POST', '/api/users/me/delete', { token: seller.token, body: { password: pwd, confirm: '注销' } });
  ok('D2 注销成功', del.status === 200 && del.data.success, JSON.stringify(del.data));
  ok('D3 注销响应报告清理了书籍', del.data.data && del.data.data.removed && del.data.data.removed.books >= 1,
    JSON.stringify(del.data.data));

  const oldToken = await req('GET', '/api/auth/me', { token: seller.token });
  ok('D4 注销后旧令牌立即失效（不等 2 小时过期）', oldToken.status === 401, String(oldToken.status));

  const relogin = await req('POST', '/api/auth/login', { body: { email: sellerEmail, password: pwd } });
  ok('D5 注销后无法再用原密码登录', relogin.status !== 200, String(relogin.status));
  ok('D6 登录失败文案统一（不泄露账号是否存在）',
    relogin.data && relogin.data.message === '账号或密码错误', JSON.stringify(relogin.data));

  const bookGone = await req('GET', `/api/books/${bookId}`);
  ok('D7 注销后其发布的书籍已删除', bookGone.status === 404, String(bookGone.status));

  const usersList = await req('GET', '/api/admin/users', { token: admin });
  const stillListed = (usersList.data && usersList.data.data || []).some(u => u.user_id === seller.userId);
  ok('D8 默认用户列表不再出现该账号', !stillListed);

  const tombList = await req('GET', '/api/admin/users?status=deleted', { token: admin });
  const tomb = (tombList.data && tombList.data.data || []).find(u => u.user_id === seller.userId);
  ok('D9 status=deleted 可查到注销墓碑', Boolean(tomb), JSON.stringify(tombList.data).slice(0, 200));
  ok('D10 墓碑昵称已匿名化', tomb && tomb.nick_name === '已注销用户', tomb && tomb.nick_name);
  ok('D11 墓碑不含邮箱', tomb && !tomb.email, tomb && tomb.email);

  const stats = await req('GET', '/api/admin/stats', { token: admin });
  ok('D12 概览统计已注销数', stats.data.data.users.deleted >= 1, JSON.stringify(stats.data.data.users));
  ok('D13 概览用户总数不含墓碑', stats.data.data.users.total >= 1 && stats.data.data.users.total < 3,
    JSON.stringify(stats.data.data.users));

  const orderDetail = await req('GET', '/api/orders/mine?role=buyer', { token: buyer.token });
  const keptOrder = (orderDetail.data && orderDetail.data.data || []).find(o => o.orderId === orderId);
  ok('D14 历史订单仍在（买家可查）', Boolean(keptOrder), JSON.stringify(orderDetail.data).slice(0, 200));
  ok('D15 订单里的卖家名显示为已注销用户', keptOrder && keptOrder.sellerName === '已注销用户', keptOrder && keptOrder.sellerName);

  /* ============ E. 管理员删除用户 ============ */
  console.log('== E. 管理员删除用户 ==');
  // E1 无任何交易的用户 → 物理删除
  const ghostEmail = `life-ghost${suffix}@hzau.edu.cn`;
  const ghost = await req('POST', '/api/auth/register', { body: { email: ghostEmail, password: pwd, nickName: '无交易' + suffix } });
  const ghostId = ghost.data.userData.user_id;
  const purge = await req('DELETE', `/api/admin/users/${ghostId}`, { token: admin, body: { reason: '测试彻底删除' } });
  ok('E1 无交易用户被彻底删除', purge.status === 200 && purge.data.data.mode === 'purged', JSON.stringify(purge.data));
  const ghostToken = await req('GET', '/api/auth/me', { token: ghost.data.token });
  ok('E2 被删除用户的旧令牌立即失效（不再凭空造用户）', ghostToken.status === 401, String(ghostToken.status));
  const ghostGone = await req('GET', '/api/admin/users?q=' + encodeURIComponent(ghostEmail), { token: admin });
  ok('E3 被删除用户从列表消失', (ghostGone.data.data || []).length === 0, JSON.stringify(ghostGone.data.data));

  // E4 有历史交易的用户 → 只匿名化
  const purgeTraded = await req('DELETE', `/api/admin/users/${buyer.userId}`, { token: admin, body: { reason: '测试匿名化' } });
  ok('E4 有历史订单的用户被匿名化而非物理删', purgeTraded.status === 200 && purgeTraded.data.data.mode === 'anonymized',
    JSON.stringify(purgeTraded.data));
  const buyerStill = await req('GET', `/api/admin/users/${buyer.userId}`, { token: admin });
  ok('E5 匿名化用户仍可查到（保住订单视图）', buyerStill.status === 200, String(buyerStill.status));
  ok('E5b 详情返回 hasTrade 供前端提示删除后果',
    buyerStill.data.data.basic.hasTrade === true, JSON.stringify(buyerStill.data.data.basic));
  const sellerDetail = await req('GET', `/api/admin/users/${seller.userId}`, { token: admin });
  ok('E5c 详情返回 deleted 供前端隐藏重复删除入口',
    sellerDetail.data.data.basic.deleted === true, JSON.stringify(sellerDetail.data.data.basic));

  const logs = await req('GET', '/api/admin/logs', { token: admin });
  const logActions = (logs.data.data || []).map(l => l.action);
  ok('E6 删除操作写入管理日志', logActions.includes('user.delete') || logActions.includes('user.delete.anonymize'),
    JSON.stringify(logActions.slice(0, 8)));

  /* ============ F. 存储统计与生命周期清理 ============ */
  console.log('== F. 存储统计与清理 ==');
  const st = await req('GET', '/api/admin/storage', { token: admin });
  ok('F1 可读取存储统计', st.status === 200 && st.data.success, String(st.status));
  const stData = st.data.data;
  ok('F2 返回数据库文件体积', typeof stData.dataBytes === 'number' && stData.dataBytes > 0, String(stData.dataBytes));
  const collNames = (stData.collections || []).map(c => c.name);
  ok('F3 集合列表完整（含登录审计与安全日志）',
    collNames.includes('loginAttempts') && collNames.includes('securityLogs') && collNames.includes('sessions'),
    JSON.stringify(collNames));
  ok('F4 集合按体积降序', (stData.collections || []).every((c, i, arr) => i === 0 || arr[i - 1].bytes >= c.bytes));
  ok('F5 返回图片目录占用', typeof stData.uploads.bytes === 'number' && stData.uploads.files >= 1,
    JSON.stringify(stData.uploads));
  ok('F6 识别出磁盘孤儿图片', stData.orphans.count >= 1 && stData.orphans.sample.includes(ORPHAN_NAME),
    JSON.stringify(stData.orphans));
  ok('F7 返回保留期设置', stData.retentionDays === -1, String(stData.retentionDays));
  ok('F8 概览含存储摘要', typeof stats.data.data.storage.dataBytes === 'number',
    JSON.stringify(stats.data.data.storage));

  const recordsBefore = await req('GET', '/api/admin/login-records?limit=500', { token: admin });
  const beforeCount = (recordsBefore.data.data || []).length;
  ok('F9 清理前存在登录记录', beforeCount > 0, String(beforeCount));

  const dry = await req('POST', '/api/admin/cleanup', { token: admin, body: { dryRun: true } });
  ok('F10 预演返回可清理条数', dry.status === 200 && dry.data.data.dryRun === true && dry.data.data.totalRemoved > 0,
    JSON.stringify(dry.data.data));
  const recordsAfterDry = await req('GET', '/api/admin/login-records?limit=500', { token: admin });
  ok('F11 预演不删除任何数据', (recordsAfterDry.data.data || []).length === beforeCount,
    `${beforeCount} -> ${(recordsAfterDry.data.data || []).length}`);

  const real = await req('POST', '/api/admin/cleanup', { token: admin, body: { purgeOrphans: true } });
  ok('F12 真清理执行成功', real.status === 200 && real.data.success && real.data.data.totalRemoved > 0,
    JSON.stringify(real.data.data));
  ok('F13 清理删除了孤儿图片', real.data.data.orphanRemoved >= 1, JSON.stringify(real.data.data));
  const recordsAfter = await req('GET', '/api/admin/login-records?limit=500', { token: admin });
  ok('F14 过期登录记录已被清理', (recordsAfter.data.data || []).length < beforeCount,
    `${beforeCount} -> ${(recordsAfter.data.data || []).length}`);

  const st2 = await req('GET', '/api/admin/storage', { token: admin });
  ok('F15 清理后孤儿图片归零', st2.data.data.orphans.count === 0, JSON.stringify(st2.data.data.orphans));

  const cleanupLog = await req('GET', '/api/admin/logs', { token: admin });
  ok('F16 清理操作写入管理日志',
    (cleanupLog.data.data || []).some(l => l.action === 'storage.cleanup'),
    JSON.stringify((cleanupLog.data.data || []).map(l => l.action).slice(0, 8)));

  /* ============ G. 后台清理权限扩充 ============
   * 用户诉求原话：「这些记录应该也设置删除的地方呀，还有用户发布的买书卖书的帖子
   * 应该也有删除的功能，不然这管理后台权限也太少了」
   * 覆盖：登录记录单条删/批量清、求购帖后台列表+删、订单删（仅终态）、操作日志清空。
   */
  console.log('== G. 后台清理权限 ==');
  const s2Email = `life-s2${suffix}@hzau.edu.cn`;
  const b2Email = `life-b2${suffix}@hzau.edu.cn`;
  const s2 = await makeApprovedUser(s2Email, pwd, '后台卖家' + suffix, admin);
  const b2 = await makeApprovedUser(b2Email, pwd, '后台买家' + suffix, admin);
  ok('G0 新造一对可交易账号并已认证', Boolean(s2.token) && Boolean(b2.token));

  /* --- G1~G8 求购帖：后台可见 → 可搜索 → 可删 --- */
  const reqPub = await req('POST', '/api/requests', {
    token: b2.token,
    body: { requestData: { title: '求购：高等数学下册', expectedPrice: 15, major: '水产', grade: '2024' } }
  });
  const reqId = reqPub.data && reqPub.data.data && reqPub.data.data.requestId;
  ok('G1 用户发布求购帖成功', Boolean(reqId), JSON.stringify(reqPub.data));

  const adminReqList = await req('GET', '/api/admin/requests', { token: admin });
  const foundReq = (adminReqList.data.data || []).find(r => String(r.id) === String(reqId));
  ok('G2 后台求购列表能看到该帖', Boolean(foundReq), JSON.stringify(adminReqList.data).slice(0, 200));
  ok('G3 后台求购列表带发布者昵称', foundReq && foundReq.posterName === '后台买家' + suffix,
    foundReq && foundReq.posterName);

  const adminReqSearch = await req('GET', '/api/admin/requests?q=' + encodeURIComponent('高等数学'), { token: admin });
  ok('G4 后台求购支持按书名搜索',
    (adminReqSearch.data.data || []).some(r => String(r.id) === String(reqId)),
    JSON.stringify(adminReqSearch.data).slice(0, 200));

  const anonReqDel = await req('DELETE', `/api/admin/requests/${reqId}`);
  ok('G5 匿名删求购帖被拦截', anonReqDel.status === 403, String(anonReqDel.status));

  const delReq = await req('DELETE', `/api/admin/requests/${reqId}`, { token: admin });
  ok('G6 管理员删除求购帖成功', delReq.status === 200 && delReq.data.success, JSON.stringify(delReq.data));
  const publicReqList = await req('GET', '/api/requests');
  ok('G7 求购帖已从公开列表消失',
    !(publicReqList.data.data || []).some(r => String(r.id) === String(reqId)),
    JSON.stringify(publicReqList.data).slice(0, 200));
  const delReqAgain = await req('DELETE', `/api/admin/requests/${reqId}`, { token: admin });
  ok('G8 重复删除返回 404', delReqAgain.status === 404, String(delReqAgain.status));

  /* --- G9~G12 订单：进行中禁删，终态可删 --- */
  const pub2 = await req('POST', '/api/books', {
    token: s2.token,
    body: { title: '后台订单测试教材', price: 20, condition: '八成新', imageUrls: ['/uploads/public/life-book2.jpg'], major: '水产', grade: '2024' }
  });
  const book2 = pub2.data && pub2.data.data && (pub2.data.data.bookId || pub2.data.data.id);
  const ord2 = await req('POST', '/api/orders', { token: b2.token, body: { items: [{ bookId: book2 }] } });
  const order2 = ord2.data && ord2.data.data && (ord2.data.data.orderIds || [])[0];
  ok('G9 新订单已锁定（进行中）', Boolean(order2), JSON.stringify(ord2.data));

  const delLocked = await req('DELETE', `/api/admin/orders/${order2}`, { token: admin });
  ok('G10 进行中的订单不允许删除(400)', delLocked.status === 400, String(delLocked.status));

  await req('POST', `/api/orders/${order2}/cancel`, { token: b2.token, body: { reason: '生命周期测试' } });
  const delOrder = await req('DELETE', `/api/admin/orders/${order2}`, { token: admin });
  ok('G11 终态订单可删除', delOrder.status === 200 && delOrder.data.success, JSON.stringify(delOrder.data));
  const ordList = await req('GET', '/api/admin/orders', { token: admin });
  ok('G12 已删除订单从后台列表消失',
    !(ordList.data.data || []).some(o => o.orderId === order2),
    JSON.stringify((ordList.data.data || []).map(o => o.orderId)));

  /* --- G13~G21 登录记录：单条删除 + 保留期保护 + 按筛选清空 --- */
  // 刻意造出「2 成功 + 2 失败」，这样删掉最新一条后仍有失败记录可用于验证筛选精确性
  await req('POST', '/api/auth/login', { body: { email: b2Email, password: pwd } });
  await req('POST', '/api/auth/login', { body: { email: b2Email, password: pwd } });
  await req('POST', '/api/auth/login', { body: { email: b2Email, password: 'definitely-wrong' } });
  await req('POST', '/api/auth/login', { body: { email: b2Email, password: 'also-wrong' } });
  const recBefore = await req('GET', '/api/admin/login-records?limit=500', { token: admin });
  const recCountBefore = (recBefore.data.data || []).length;
  ok('G13 存在登录记录可操作（成功与失败都有）',
    recCountBefore >= 4 && (recBefore.data.data || []).some(a => a.success) && (recBefore.data.data || []).some(a => !a.success),
    String(recCountBefore));

  const victim = (recBefore.data.data || [])[0];
  const delOne = await req('DELETE', `/api/admin/login-records/${victim.id}`, { token: admin });
  ok('G14 单条登录记录可删除', delOne.status === 200 && delOne.data.success, JSON.stringify(delOne.data));
  const recAfterOne = await req('GET', '/api/admin/login-records?limit=500', { token: admin });
  ok('G15 删除后记录数减少 1', (recAfterOne.data.data || []).length === recCountBefore - 1,
    `${recCountBefore} -> ${(recAfterOne.data.data || []).length}`);
  const delMissing = await req('DELETE', '/api/admin/login-records/99999999', { token: admin });
  ok('G16 删除不存在的记录返回 404', delMissing.status === 404, String(delMissing.status));

  // 保留期语义：刚写入的记录不该被 keepDays 误伤
  const keep30 = await req('POST', '/api/admin/login-records/clear', { token: admin, body: { keepDays: 30 } });
  ok('G17 保留期内(30天)的记录不被误删', keep30.status === 200 && keep30.data.count === 0,
    JSON.stringify(keep30.data));

  // 按筛选清空：只清「成功」的，失败记录必须留下
  const clearSuccess = await req('POST', '/api/admin/login-records/clear', { token: admin, body: { keepDays: 0, result: 'success' } });
  ok('G18 可按筛选只清成功记录', clearSuccess.status === 200 && clearSuccess.data.count >= 1,
    JSON.stringify(clearSuccess.data));
  const recAfterFilter = await req('GET', '/api/admin/login-records?limit=500', { token: admin });
  ok('G19 失败记录未被误删（筛选精确）',
    (recAfterFilter.data.data || []).length > 0 && (recAfterFilter.data.data || []).every(a => !a.success),
    JSON.stringify((recAfterFilter.data.data || []).map(a => a.success)));

  const clearAllRecords = await req('POST', '/api/admin/login-records/clear', { token: admin, body: { keepDays: 0 } });
  ok('G20 可全清剩余登录记录', clearAllRecords.data.count >= 1, JSON.stringify(clearAllRecords.data));
  const recAfterClear = await req('GET', '/api/admin/login-records?limit=500', { token: admin });
  ok('G21 清空后登录记录归零', (recAfterClear.data.data || []).length === 0,
    String((recAfterClear.data.data || []).length));

  /* --- G22~G25 操作日志清空（放最后，避免影响前面断言） --- */
  const logsBefore = await req('GET', '/api/admin/logs', { token: admin });
  ok('G22 清空前存在操作日志', (logsBefore.data.data || []).length > 0,
    String((logsBefore.data.data || []).length));

  const clearLogsRes = await req('POST', '/api/admin/logs/clear', { token: admin, body: { keepDays: 0 } });
  ok('G23 清空操作日志成功', clearLogsRes.status === 200 && clearLogsRes.data.success && clearLogsRes.data.count > 0,
    JSON.stringify(clearLogsRes.data));
  const logsAfter = await req('GET', '/api/admin/logs', { token: admin });
  const afterActions = (logsAfter.data.data || []).map(l => l.action);
  ok('G24 清空后只留「本次清空」这条记录（事后可追溯）',
    afterActions.length === 1 && afterActions[0] === 'log.clear', JSON.stringify(afterActions));

  // 保留期语义：全局只留最近 N 天时，刚写入的 log.clear 记录不该被误删
  const keepLogs = await req('POST', '/api/admin/logs/clear', { token: admin, body: { keepDays: 30 } });
  ok('G25 保留期内(30天)的日志不被误删', keepLogs.data.count === 0, JSON.stringify(keepLogs.data));

  console.log(`\n结果：${pass} 项通过，${fail} 项失败`);
  child.kill();
  try { if (fs.existsSync(MAIL_CONFIG_FILE)) fs.rmSync(MAIL_CONFIG_FILE); } catch (e) { /* ignore */ }
  try { if (fs.existsSync(path.join(UPLOAD_PUBLIC, ORPHAN_NAME))) fs.rmSync(path.join(UPLOAD_PUBLIC, ORPHAN_NAME)); } catch (e) { /* ignore */ }
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
