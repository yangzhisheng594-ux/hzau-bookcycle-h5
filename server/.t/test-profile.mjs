/* 个人资料与联系方式隐私验收
 * 覆盖：可编辑的交易资料字段 / 资料完整度 / 联系方式可见范围（public·order_only·private）
 *      / 书籍与求购详情下发联系方式 / 注销后抹除联系方式
 *
 * 设计要点（本测试逐一守住）：
 *  1) 邮箱只是登录凭据，不能当交易联系方式全站曝光 → 交易资料单独存 QQ/微信/手机。
 *  2) 默认可见范围必须是 order_only（仅交易对方可见）——校园场景下最保守的默认值。
 *  3) 无权查看时必须回 { visible:false }，而不是回一串空字段冒充"已授权但没填"。
 *  4) 未传的字段一律不改动，避免前端漏传把用户已填好的资料清空。
 *  5) 注销/匿名化后联系方式必须一并抹掉，否则"已注销用户"仍可被联系到。
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const PORT = 8797;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_FILE = path.join(ROOT, 'data', 'test-profile.json');
const wipeDataFiles = () => { for (const f of [DATA_FILE, DATA_FILE.replace(/\.json$/, '.sqlite'), DATA_FILE.replace(/\.json$/, '.sqlite-wal'), DATA_FILE.replace(/\.json$/, '.sqlite-shm')]) fs.rmSync(f, { force: true }); };
const ADMIN_PASSWORD = 'profile-test-pw';
// 本套用例不测邮件：用一份「关闭 SMTP」的临时配置，避免吃掉线上那份 mail-config.json，
// 也保证「未验证邮箱不得发布」这条门槛在这些用例里不生效
const MAIL_CONFIG_FILE = path.join(ROOT, 'data', 'test-profile-mail.json');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? ' -> ' + extra : '')); }
};

async function req(method, url, { body, token } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const res = await fetch(BASE + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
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

async function makeApprovedUser(email, pwd, nick, admin) {
  const reg = await req('POST', '/api/auth/register', { body: { email, password: pwd, nickName: nick } });
  const token = reg.data && reg.data.token;
  await req('POST', '/api/verification', { token, body: { proofImage: '/api/files/private/' + nick + '.jpg' } });
  const list = await req('GET', '/api/admin/verifications?status=pending', { token: admin });
  const record = (list.data && list.data.data || []).find(v => v.nickName === nick);
  if (record) await req('POST', `/api/admin/verifications/${record.id}/review`, { token: admin, body: { approve: true } });
  return { token, userId: reg.data && reg.data.userData && reg.data.userData.user_id };
}

const FULL_PROFILE = {
  avatarUrl: '/uploads/public/profile-avatar.jpg',
  contactQq: '123456789',
  contactWechat: 'hzau_book_2026',
  contactPhone: '13800138000',
  defaultMeetPoint: '狮子山校区·图书馆门口',
  bio: '水产学院大三，教材多为九成新，可送到宿舍楼下。',
  contactVisible: 'order_only'
};

async function main() {
  wipeDataFiles();

  fs.writeFileSync(MAIL_CONFIG_FILE, JSON.stringify({ enabled: false }));
  const child = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    env: {
      ...process.env, PORT: String(PORT), DATA_FILE, ADMIN_PASSWORD,
      MAIL_CONFIG_FILE, SKIP_MAIL_VERIFY: '1',
      SKIP_AUTO_CLEANUP: '1',
      LOGIN_IP_LIMIT: '10000', LOGIN_ACCOUNT_LIMIT: '10000', LOGIN_DIVERSITY_ACCOUNTS: '10000', EMAIL_GUARD_DISABLED: '1', READ_RATE_PER_MIN: '1000000', SEARCH_RATE_PER_MIN: '1000000'
    },
    stdio: 'ignore'
  });
  const up = await waitServer();
  if (!up) { console.log('server failed to start'); process.exit(1); }

  const suffix = String(Date.now()).slice(-6);
  const pwd = 'hzau2026ab';
  const al = await req('POST', '/api/auth/admin/login', { body: { password: ADMIN_PASSWORD } });
  const admin = al.data && al.data.token;
  ok('管理员登录成功', Boolean(admin));

  const seller = await makeApprovedUser(`pf-seller${suffix}@hzau.edu.cn`, pwd, '资料卖家' + suffix, admin);
  const buyer = await makeApprovedUser(`pf-buyer${suffix}@hzau.edu.cn`, pwd, '资料买家' + suffix, admin);
  const outsider = await makeApprovedUser(`pf-outsider${suffix}@hzau.edu.cn`, pwd, '资料路人' + suffix, admin);
  ok('A0 三个已认证账号就绪', Boolean(seller.token) && Boolean(buyer.token) && Boolean(outsider.token));

  /* ============ A. 资料字段读写 ============ */
  console.log('== A. 资料字段读写 ==');
  const me0 = await req('GET', '/api/auth/me', { token: seller.token });
  const u0 = (me0.data && me0.data.data) || {};
  ok('A1 新账号交易资料默认为空', !u0.contactQq && !u0.contactWechat && !u0.contactPhone && !u0.defaultMeetPoint && !u0.bio,
    JSON.stringify(u0));
  ok('A2 默认可见范围为 order_only（最保守默认）', u0.contactVisible === 'order_only', u0.contactVisible);

  const save = await req('PUT', '/api/users/me', { token: seller.token, body: FULL_PROFILE });
  ok('A3 保存全部交易资料成功', save.status === 200 && save.data.success, JSON.stringify(save.data).slice(0, 200));

  const me1 = await req('GET', '/api/auth/me', { token: seller.token });
  const u1 = me1.data.data;
  ok('A4 资料完整回显（QQ/微信/手机）',
    u1.contactQq === FULL_PROFILE.contactQq && u1.contactWechat === FULL_PROFILE.contactWechat && u1.contactPhone === FULL_PROFILE.contactPhone,
    JSON.stringify({ qq: u1.contactQq, wx: u1.contactWechat, phone: u1.contactPhone }));
  ok('A5 资料完整回显（交易地点/简介）',
    u1.defaultMeetPoint === FULL_PROFILE.defaultMeetPoint && u1.bio === FULL_PROFILE.bio,
    JSON.stringify({ mp: u1.defaultMeetPoint, bio: u1.bio }));

  // 只传一个字段：其余字段必须原样保留（防止前端漏传把资料清空）
  const partial = await req('PUT', '/api/users/me', { token: seller.token, body: { defaultMeetPoint: '狮子山校区·体育馆北门' } });
  ok('A6 部分字段更新返回成功', partial.status === 200 && partial.data.success, JSON.stringify(partial.data).slice(0, 150));
  const me2 = await req('GET', '/api/auth/me', { token: seller.token });
  const u2 = me2.data.data;
  ok('A7 未传的字段不被清空',
    u2.contactQq === FULL_PROFILE.contactQq && u2.contactWechat === FULL_PROFILE.contactWechat && u2.contactPhone === FULL_PROFILE.contactPhone,
    JSON.stringify({ qq: u2.contactQq, wx: u2.contactWechat }));
  ok('A8 传入的字段已更新', u2.defaultMeetPoint === '狮子山校区·体育馆北门', u2.defaultMeetPoint);

  const clearOne = await req('PUT', '/api/users/me', { token: seller.token, body: { contactQq: '' } });
  ok('A9 传空字符串可清空单个字段', clearOne.status === 200, JSON.stringify(clearOne.data).slice(0, 150));
  const me3 = await req('GET', '/api/auth/me', { token: seller.token });
  ok('A10 清空后该字段为空但其他字段仍在',
    !me3.data.data.contactQq && me3.data.data.contactWechat === FULL_PROFILE.contactWechat,
    JSON.stringify({ qq: me3.data.data.contactQq, wx: me3.data.data.contactWechat }));

  // 校验：一律拒绝明显不是联系方式的内容
  const badQq = await req('PUT', '/api/users/me', { token: seller.token, body: { contactQq: 'abc' } });
  ok('A11 非法 QQ 号被拒(400)', badQq.status === 400, JSON.stringify(badQq.data));
  const badPhone = await req('PUT', '/api/users/me', { token: seller.token, body: { contactPhone: '12345' } });
  ok('A12 非法手机号被拒(400)', badPhone.status === 400, JSON.stringify(badPhone.data));
  const badWx = await req('PUT', '/api/users/me', { token: seller.token, body: { contactWechat: '带空格 的' } });
  ok('A13 非法微信号被拒(400)', badWx.status === 400, JSON.stringify(badWx.data));
  const longBio = await req('PUT', '/api/users/me', { token: seller.token, body: { bio: 'x'.repeat(121) } });
  ok('A14 超长简介被拒(400)', longBio.status === 400, JSON.stringify(longBio.data));
  const badVis = await req('PUT', '/api/users/me', { token: seller.token, body: { contactVisible: 'everyone' } });
  ok('A15 非法可见范围被拒(400)', badVis.status === 400, JSON.stringify(badVis.data));
  const empty = await req('PUT', '/api/users/me', { token: seller.token, body: {} });
  ok('A16 空请求体被拒(400)', empty.status === 400, JSON.stringify(empty.data));
  const anonSave = await req('PUT', '/api/users/me', { body: { bio: 'x' } });
  ok('A17 未登录不能改资料(401)', anonSave.status === 401, String(anonSave.status));

  // 校验失败后资料应保持原样
  const me4 = await req('GET', '/api/auth/me', { token: seller.token });
  ok('A18 校验失败不改动已有资料', me4.data.data.contactWechat === FULL_PROFILE.contactWechat, me4.data.data.contactWechat);

  /* ============ B. 资料完整度 ============ */
  console.log('== B. 资料完整度 ==');
  const c1 = me4.data.profileCompleteness;
  ok('B1 返回资料完整度', c1 && typeof c1.percent === 'number', JSON.stringify(c1));
  ok('B2 完整度共 5 项', c1.total === 5, String(c1 && c1.total));
  ok('B3 资料齐全的账号完整度为 100%', c1.percent === 100, JSON.stringify({ percent: c1.percent }));
  ok('B4 已填写的项计入完成（联系方式/交易地点/简介）',
    (c1.items || []).filter(i => ['contact', 'meetPoint', 'bio'].includes(i.key)).every(i => i.done),
    JSON.stringify(c1.items));

  // 用另一个「什么都没填」的账号验证：完整度低时必须列出待补项，且能靠补齐变满
  const meOutsider = await req('GET', '/api/auth/me', { token: outsider.token });
  const cOut = meOutsider.data.profileCompleteness;
  ok('B5 未填资料的账号完整度低', cOut.percent < 100, String(cOut.percent));
  ok('B6 未填齐时给出待补项清单',
    Array.isArray(cOut.missing) && cOut.missing.length === cOut.total - cOut.done && cOut.missing.length > 0,
    JSON.stringify(cOut));
  await req('PUT', '/api/users/me', { token: outsider.token, body: FULL_PROFILE });
  const meOutsider2 = await req('GET', '/api/auth/me', { token: outsider.token });
  ok('B7 补齐后完整度升到 100%', meOutsider2.data.profileCompleteness.percent === 100,
    JSON.stringify(meOutsider2.data.profileCompleteness));
  ok('B8 完整度项与完成数一致',
    meOutsider2.data.profileCompleteness.done === meOutsider2.data.profileCompleteness.items.filter(i => i.done).length,
    JSON.stringify(meOutsider2.data.profileCompleteness));
  // 恢复路人账号的可见范围为默认，避免影响后面的匿名/无关用户断言
  await req('PUT', '/api/users/me', { token: outsider.token, body: { contactVisible: 'order_only' } });

  /* ============ C. 联系方式可见范围 ============ */
  console.log('== C. 联系方式可见范围 ==');
  const pub = await req('POST', '/api/books', {
    token: seller.token,
    body: { title: '资料隐私测试教材', price: 18, condition: '八成新', imageUrls: ['/uploads/public/pf-book.jpg'], major: '水产', grade: '2024' }
  });
  const bookId = pub.data && pub.data.data && (pub.data.data.bookId || pub.data.data.id);
  ok('C0 卖家发布书籍成功', Boolean(bookId), JSON.stringify(pub.data));

  // 默认 order_only：无关登录用户看不到
  const detailOutsider = await req('GET', `/api/books/${bookId}`, { token: outsider.token });
  ok('C1 默认(order_only) 无关用户看不到联系方式',
    detailOutsider.data.data.sellerContact && detailOutsider.data.data.sellerContact.visible === false,
    JSON.stringify(detailOutsider.data.data.sellerContact));
  ok('C2 被拒时不下发任何联系方式字段（不返回空壳）',
    !detailOutsider.data.data.sellerContact.wechat && !detailOutsider.data.data.sellerContact.phone,
    JSON.stringify(detailOutsider.data.data.sellerContact));

  const detailAnon = await req('GET', `/api/books/${bookId}`);
  ok('C3 匿名访客看不到联系方式', detailAnon.data.data.sellerContact.visible === false,
    JSON.stringify(detailAnon.data.data.sellerContact));

  const detailSelf = await req('GET', `/api/books/${bookId}`, { token: seller.token });
  ok('C4 本人始终能看到自己的联系方式',
    detailSelf.data.data.sellerContact.visible === true && detailSelf.data.data.sellerContact.isSelf === true,
    JSON.stringify(detailSelf.data.data.sellerContact));

  ok('C5 书籍详情同时下发交易地点与简介',
    detailSelf.data.data.sellerContact.meetPoint === '狮子山校区·体育馆北门' &&
    detailSelf.data.data.sellerProfile && detailSelf.data.data.sellerProfile.bio === FULL_PROFILE.bio,
    JSON.stringify({ c: detailSelf.data.data.sellerContact, p: detailSelf.data.data.sellerProfile }));

  // 交易对方（有订单关系）在 order_only 下应可见
  const order = await req('POST', '/api/orders', { token: buyer.token, body: { items: [{ bookId }] } });
  const orderId = order.data && order.data.data && (order.data.data.orderIds || [])[0];
  ok('C6 买家下单建立订单关系', Boolean(orderId), JSON.stringify(order.data));
  const detailBuyer = await req('GET', `/api/books/${bookId}`, { token: buyer.token });
  // 新语义：默认企业微信优先，个人微信/手机号不再随订单直接下发；只给搜索名与面交点
  ok('C7 order_only + 存在订单关系 → 对方可见联系方式（企业微信优先，不下发个人微信）',
    detailBuyer.data.data.sellerContact.visible === true && detailBuyer.data.data.sellerContact.wechat === '',
    JSON.stringify(detailBuyer.data.data.sellerContact));

  // 改成 public：无关登录用户也可见
  await req('PUT', '/api/users/me', { token: seller.token, body: { contactVisible: 'public' } });
  const detailPublic = await req('GET', `/api/books/${bookId}`, { token: outsider.token });
  ok('C8 改为 public 后无关登录用户可见',
    detailPublic.data.data.sellerContact.visible === true && detailPublic.data.data.sellerContact.phone === FULL_PROFILE.contactPhone,
    JSON.stringify(detailPublic.data.data.sellerContact));

  // 改成 private：连交易对方都看不到
  await req('PUT', '/api/users/me', { token: seller.token, body: { contactVisible: 'private' } });
  const detailPrivateBuyer = await req('GET', `/api/books/${bookId}`, { token: buyer.token });
  ok('C9 改为 private 后交易对方也看不到', detailPrivateBuyer.data.data.sellerContact.visible === false,
    JSON.stringify(detailPrivateBuyer.data.data.sellerContact));
  const detailPrivateSelf = await req('GET', `/api/books/${bookId}`, { token: seller.token });
  ok('C10 private 下本人仍可见（否则无法自查已填内容）', detailPrivateSelf.data.data.sellerContact.visible === true);

  // 求购帖列表也按同一规则下发
  await req('PUT', '/api/users/me', { token: seller.token, body: { contactVisible: 'public' } });
  const reqPub = await req('POST', '/api/requests', {
    token: seller.token,
    body: { requestData: { title: '求购：资料测试用书', expectedPrice: 12, major: '水产', grade: '2024' } }
  });
  ok('C11 卖家发布求购帖成功', reqPub.data && reqPub.data.success, JSON.stringify(reqPub.data).slice(0, 150));
  const reqList = await req('GET', '/api/requests', { token: outsider.token });
  const mineReq = (reqList.data.data || []).find(r => String(r.postUserId) === String(seller.userId));
  ok('C12 求购列表按同一隐私规则下发联系方式',
    mineReq && mineReq.posterContact && mineReq.posterContact.visible === true,
    JSON.stringify(mineReq && mineReq.posterContact));
  const reqListAnon = await req('GET', '/api/requests');
  const mineReqAnon = (reqListAnon.data.data || []).find(r => String(r.postUserId) === String(seller.userId));
  ok('C13 匿名看求购列表拿不到联系方式',
    mineReqAnon && mineReqAnon.posterContact && mineReqAnon.posterContact.visible === false,
    JSON.stringify(mineReqAnon && mineReqAnon.posterContact));

  /* ============ D. 注销后抹除联系方式 ============ */
  console.log('== D. 注销后抹除联系方式 ==');
  // 有进行中订单时服务端会拒绝注销，先让买家取消订单再删
  const cancel = await req('POST', `/api/orders/${orderId}/cancel`, { token: buyer.token, body: { reason: '资料测试结束' } });
  ok('D0 买家取消订单以便注销', cancel.status === 200 && cancel.data.success, JSON.stringify(cancel.data));
  const del = await req('DELETE', `/api/admin/users/${seller.userId}`, { token: admin, body: { reason: '资料测试' } });
  ok('D1 有交易的账号被匿名化', del.status === 200 && del.data.data.mode === 'anonymized', JSON.stringify(del.data));
  const detailAdmin = await req('GET', `/api/admin/users/${seller.userId}`, { token: admin });
  const contact = (detailAdmin.data.data || {}).contact || {};
  ok('D2 匿名化后微信/手机被抹掉', !contact.wechat && !contact.phone, JSON.stringify(contact));
  ok('D3 匿名化后可见范围重置为 private', contact.visible === 'private', JSON.stringify(contact));
  const afterDelete = await req('GET', `/api/books/${bookId}`);
  // 匿名化会连书籍一起清掉，此时书籍详情 404（本身也不会泄露任何联系人信息）
  const afterContact = afterDelete.data && afterDelete.data.data ? afterDelete.data.data.sellerContact : null;
  ok('D4 匿名化后书籍详情不再泄露联系方式',
    afterDelete.status === 404 || !afterContact || afterContact.visible === false,
    JSON.stringify({ status: afterDelete.status, contact: afterContact }));

  /* ============ E. 四档联系方式（旧三档不得绕过） ============ */
  console.log('== E. 四档联系方式 ==');
  const eSeller = await makeApprovedUser(`pf-eseller${suffix}@hzau.edu.cn`, pwd, '四档卖家' + suffix, admin);
  const eBuyer = await makeApprovedUser(`pf-ebuyer${suffix}@hzau.edu.cn`, pwd, '四档买家' + suffix, admin);
  await req('PUT', '/api/users/me', { token: eSeller.token, body: FULL_PROFILE });
  // 先留一个旧版「公开」值，再切到「什么都不留」：旧值必须失效
  await req('PUT', '/api/users/me', { token: eSeller.token, body: { contactVisible: 'public' } });
  await req('POST', '/api/users/contact-mode', { token: eSeller.token, body: { mode: 'none', wecomName: '', wecomId: '' } });
  const ePub = await req('POST', '/api/books', {
    token: eSeller.token,
    body: { title: '四档联系方式测试教材', price: 9, condition: '八成新', imageUrls: ['/uploads/public/e-book.jpg'], major: '农学', grade: '大一' }
  });
  const eBookId = ePub.data && ePub.data.data && ePub.data.data.bookId;
  ok('E0 四档测试书发布成功', Boolean(eBookId), JSON.stringify(ePub.data));

  const eOut = await req('GET', `/api/books/${eBookId}`, { token: outsider.token });
  ok('E1 旧 public 值不能绕过「什么都不留」档（无关用户不可见）',
    eOut.data.data.sellerContact.visible === false, JSON.stringify(eOut.data.data.sellerContact));

  await req('POST', '/api/users/contact-mode', {
    token: eSeller.token,
    body: { mode: 'wecom', wecomName: '张三-农学-大一', wecomId: 'hzau_zhangsan' }
  });
  const eBefore = await req('GET', `/api/books/${eBookId}`, { token: eBuyer.token });
  ok('E2 企业微信实名档：无订单关系时买家拿不到联系方式',
    eBefore.data.data.sellerContact.visible === false, JSON.stringify(eBefore.data.data.sellerContact));

  const eOrder = await req('POST', '/api/orders', { token: eBuyer.token, body: { items: [{ bookId: eBookId }] } });
  const eOrderId = eOrder.data && eOrder.data.data && (eOrder.data.data.orderIds || [])[0];
  ok('E3 买家下单成功', Boolean(eOrderId), JSON.stringify(eOrder.data));

  const eAfter = await req('GET', `/api/books/${eBookId}`, { token: eBuyer.token });
  const ec = eAfter.data.data.sellerContact;
  ok('E4 下单后直接给姓名/专业/年级/企业微信',
    ec.visible === true && ec.realName === '张三-农学-大一' && ec.wecomId === 'hzau_zhangsan' &&
    ec.major === '农学' && ec.grade === '大一', JSON.stringify(ec));

  const eNotes = await req('GET', '/api/notifications/mine', { token: eSeller.token });
  ok('E5 卖家收到「有人下单了」站内信',
    ((eNotes.data && eNotes.data.data) || []).some(n => n.type === 'order_new'), JSON.stringify(eNotes.data));

  await req('POST', '/api/users/contact-mode', {
    token: eSeller.token,
    body: { mode: 'wecom_name', wecomName: '张三-农学-大一', wecomId: 'hzau_zhangsan' }
  });
  const ecName = (await req('GET', `/api/books/${eBookId}`, { token: eBuyer.token })).data.data.sellerContact;
  ok('E6 只留姓名档：不下发企业微信号',
    ecName.visible === true && ecName.wecomId === '' && ecName.wecomName === '张三-农学-大一', JSON.stringify(ecName));

  await req('POST', '/api/users/contact-mode', { token: eSeller.token, body: { mode: 'phone', wecomName: '', wecomId: '' } });
  const ecPhone = (await req('GET', `/api/books/${eBookId}`, { token: eBuyer.token })).data.data.sellerContact;
  ok('E7 手机号档：下单后给完整手机号',
    ecPhone.visible === true && ecPhone.phone === FULL_PROFILE.contactPhone, JSON.stringify(ecPhone));

  await req('POST', '/api/users/contact-mode', { token: eSeller.token, body: { mode: 'none', wecomName: '', wecomId: '' } });
  const ecNone = (await req('GET', `/api/books/${eBookId}`, { token: eBuyer.token })).data.data.sellerContact;
  ok('E8 什么都不留档：仅锁单时仍不可见', ecNone.visible === false, JSON.stringify(ecNone));

  const eTrading = await req('POST', `/api/orders/${eOrderId}/trading`, { token: eSeller.token, body: {} });
  ok('E9 卖家确认出售', eTrading.status === 200 && eTrading.data.success, JSON.stringify(eTrading.data));
  const ecTrading = (await req('GET', `/api/books/${eBookId}`, { token: eBuyer.token })).data.data.sellerContact;
  ok('E10 卖家确认后才放开平台沟通', ecTrading.visible === true, JSON.stringify(ecTrading));

  console.log(`\n结果：${pass} 项通过，${fail} 项失败`);
  child.kill();
  try { if (fs.existsSync(MAIL_CONFIG_FILE)) fs.rmSync(MAIL_CONFIG_FILE); } catch (e) { /* ignore */ }
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
