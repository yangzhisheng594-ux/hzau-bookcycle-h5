// 锁单超时自动释放 · 独立验收
//
// 为什么单独一个文件：
//   test-api.mjs 曾把 ORDER_LOCK_TIMEOUT_HOURS 设成 0.0001（≈0.36 秒）来测超时清扫，
//   结果 F 段创建的 locked 订单在跑到 J 段前必然已被清扫 → J1/R2/R4 随机失败（连跑两次必挂）。
//   超时窗口是全实例共用的配置，不能同时满足「主流程要 locked 存活十几轮请求」和「清扫要立刻发生」。
//   ⇒ 主流程用生产默认超时；清扫行为在这里用独立实例、独立数据文件验证。
//
// 运行：npm run test:timeout
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'data', 'test-timeout.json');
const wipeDataFiles = () => { for (const f of [DATA_FILE, DATA_FILE.replace(/\.json$/, '.sqlite'), DATA_FILE.replace(/\.json$/, '.sqlite-wal'), DATA_FILE.replace(/\.json$/, '.sqlite-shm')]) fs.rmSync(f, { force: true }); };
const PORT = 8359;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN_PW = 'timeout-test-pw';

// 超时窗口 3.6 秒（0.001h）—— 既要「刚锁单时还没超时」，又要「等一会儿必然超时」，
// 两边都留足裕量（T1→T4 只有几十毫秒的请求，3.6s 足够；到期等待 4.8s 稳定覆盖），
// 避免又退化成一个靠运气的测试。
const LOCK_TIMEOUT_HOURS = '0.001';
const SWEEP_INTERVAL_MS = '150';
const WAIT_PAST_TIMEOUT = 4800;

let passed = 0;
let failed = 0;
const failures = [];

function assert(cond, name, detail = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; failures.push(`${name} ${detail}`); console.log(`  ✗ ${name} ${detail}`); }
}

async function api(method, url, { token, body } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  let json = null;
  try { json = await res.json(); } catch (e) { /* 非 JSON */ }
  return { status: res.status, json };
}

async function login(clientId, nickName) {
  const { status, json } = await api('POST', '/api/auth/login', { body: { clientId, nickName } });
  if (status !== 200) throw new Error('login failed: ' + JSON.stringify(json));
  return json.token;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 卖家须先通过认证才能发布
async function approveAllPending(adminToken) {
  const pending = await api('GET', '/api/admin/verifications?status=pending', { token: adminToken });
  for (const v of pending.json.data) {
    await api('POST', `/api/admin/verifications/${v.id}/review`, { token: adminToken, body: { approve: true } });
  }
}

async function findOrder(token, orderId) {
  const mine = await api('GET', '/api/orders/mine?role=seller&status=all', { token });
  return mine.json.data.find(o => o.orderId === orderId) || null;
}

async function main() {
  wipeDataFiles();
  const server = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    env: {
      ...process.env,
      PORT: String(PORT), DATA_FILE, ADMIN_PASSWORD: ADMIN_PW,
      ORDER_LOCK_TIMEOUT_HOURS: LOCK_TIMEOUT_HOURS,
      SWEEP_INTERVAL_MS,
      LOGIN_IP_LIMIT: '10000', LOGIN_ACCOUNT_LIMIT: '10000', LOGIN_DIVERSITY_ACCOUNTS: '10000', EMAIL_GUARD_DISABLED: '1', READ_RATE_PER_MIN: '1000000', SEARCH_RATE_PER_MIN: '1000000'
    },
    stdio: 'ignore'
  });
  await sleep(1200);

  try {
    const buyerToken = await login('timeout-buyer-01', '超时买家');
    const sellerToken = await login('timeout-seller-01', '超时卖家');
    const adminToken = (await api('POST', '/api/auth/admin/login', { body: { password: ADMIN_PW } })).json.token;

    await api('POST', '/api/verification', { token: sellerToken, body: { proofImage: '/api/files/private/t.jpg' } });
    // 买家也要过认证：核心操作（下单/发布）要求 approved，否则 POST /api/orders 会被 403 挡掉
    await api('POST', '/api/verification', { token: buyerToken, body: { proofImage: '/api/files/private/b.jpg' } });
    await approveAllPending(adminToken);
    const buyerMe = await api('GET', '/api/auth/me', { token: buyerToken });
    const sellerMe = await api('GET', '/api/auth/me', { token: sellerToken });
    assert(buyerMe.json.data.verifyStatus === 'approved' && sellerMe.json.data.verifyStatus === 'approved', 'T0-前置 买卖双方均已认证');

    console.log('\n== T0. 前置：认证卖家发布两本书 ==');
    const pub1 = await api('POST', '/api/books', { token: sellerToken, body: { title: '超时用例·待释放', price: 20, condition: '八成新', imageUrls: ['/uploads/public/t1.jpg'] } });
    const pub2 = await api('POST', '/api/books', { token: sellerToken, body: { title: '超时用例·已完成', price: 30, condition: '八成新', imageUrls: ['/uploads/public/t2.jpg'] } });
    const b1 = pub1.json.data.bookId;
    const b2 = pub2.json.data.bookId;
    assert(!!b1 && !!b2, 'T0 发布两本书', `b1=${b1} b2=${b2}`);

    console.log('\n== T1. 刚锁单：未到超时窗口，不得被清扫 ==');
    const buy1 = await api('POST', '/api/orders', { token: buyerToken, body: { items: [{ bookId: b1 }] } });
    const o1 = buy1.json.data.orders[0].orderId;
    assert(buy1.status === 200 && buy1.json.data.orders[0].status === 'locked', 'T1 锁单成功且状态=locked');
    const early = await findOrder(sellerToken, o1);
    assert(early && early.status === 'locked', 'T2 立即复查仍为 locked（sweeper 不误伤未到期订单）', `status=${early && early.status}`);
    const book1Early = await api('GET', `/api/books/${b1}`);
    assert(book1Early.json.data.status === 'locked', 'T3 未到期商品仍是 locked');

    console.log('\n== T4. 已完成订单不得被清扫（sweeper 只碰 locked） ==');
    const buy2 = await api('POST', '/api/orders', { token: buyerToken, body: { items: [{ bookId: b2 }] } });
    const o2 = buy2.json.data.orders[0].orderId;
    await api('POST', `/api/orders/${o2}/trading`, { token: sellerToken });
    await api('POST', `/api/orders/${o2}/complete`, { token: buyerToken });
    const doneNow = await findOrder(sellerToken, o2);
    assert(doneNow && doneNow.status === 'completed', 'T4 另一单已完成', `status=${doneNow && doneNow.status}`);

    console.log(`\n== T5. 等待超过超时窗口（${WAIT_PAST_TIMEOUT}ms） ==`);
    await sleep(WAIT_PAST_TIMEOUT);

    const expired = await findOrder(sellerToken, o1);
    assert(expired && expired.status === 'timeout', 'T5 超时订单状态=timeout', `status=${expired && expired.status}`);
    assert(expired && !!expired.cancelReason, 'T6 超时留可追溯原因', `reason=${expired && expired.cancelReason}`);
    const book1After = await api('GET', `/api/books/${b1}`);
    assert(book1After.json.data.status === 'available', 'T7 超时后商品自动释放为 available', `status=${book1After.json.data.status}`);

    const stillDone = await findOrder(sellerToken, o2);
    assert(stillDone && stillDone.status === 'completed', 'T8 已完成订单未被误清成 timeout', `status=${stillDone && stillDone.status}`);
    const book2After = await api('GET', `/api/books/${b2}`);
    assert(book2After.json.data.status === 'sold', 'T9 已售出商品未被超时释放覆盖', `status=${book2After.json.data.status}`);

    console.log('\n== T10. 释放后可再次购买 ==');
    const rebuy = await api('POST', '/api/orders', { token: buyerToken, body: { items: [{ bookId: b1 }] } });
    assert(rebuy.status === 200 && rebuy.json.data.orders[0].status === 'locked', 'T10 释放后商品可重新下单');

    console.log('\n== T11. 超时订单不能再被操作 ==');
    const completeTimeout = await api('POST', `/api/orders/${o1}/complete`, { token: sellerToken });
    assert(completeTimeout.status === 400 && /状态不能完成/.test(completeTimeout.json.message), 'T11 超时订单禁止完成',
      `status=${completeTimeout.status} msg=${completeTimeout.json && completeTimeout.json.message}`);
    const cancelTimeout = await api('POST', `/api/orders/${o1}/cancel`, { token: sellerToken, body: {} });
    assert(cancelTimeout.status === 400, 'T12 超时订单禁止取消', `status=${cancelTimeout.status}`);

    console.log('\n== T13. 待发/超时均可被后台看到 ==');
    const adminOrders = await api('GET', '/api/admin/orders', { token: adminToken });
    const timeoutRow = adminOrders.json.data.find(o => o.id === o1 || o.orderId === o1);
    assert(!!timeoutRow, 'T13 后台订单列表含该超时订单');
  } catch (e) {
    failed++;
    failures.push('执行异常: ' + e.message);
    console.log('\n执行异常: ' + e.message);
  } finally {
    server.kill();
    await sleep(300);
    wipeDataFiles();
    console.log(`\n结果: ${passed} 通过 / ${failed} 失败`);
    if (failures.length) console.log('失败项:\n  - ' + failures.join('\n  - '));
    process.exit(failed === 0 ? 0 : 1);
  }
}

main();
