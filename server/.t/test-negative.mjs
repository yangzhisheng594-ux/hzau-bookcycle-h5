/* 负面测试回归：把人工攻击验证发现的三个问题锁成不变量
 *  1) 默认不信任 X-Forwarded-For：换假 IP 头不能绕过限流（P0）
 *  2) trading 状态超时自动关闭并释放商品，不再永久僵尸（P1）
 *  3) 登录失败响应与账号是否存在无关（P2 曾误报，锁住防退化）
 *
 * 运行：node server/.t/test-negative.mjs
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');

const PORT = 8803;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_FILE = path.join(ROOT, 'data', 'test-negative.json');
const wipe = () => {
  for (const f of [DATA_FILE, DATA_FILE.replace(/\.json$/, '.sqlite'),
    DATA_FILE.replace(/\.json$/, '.sqlite-wal'), DATA_FILE.replace(/\.json$/, '.sqlite-shm')]) {
    fs.rmSync(f, { force: true });
  }
};

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? ' -> ' + extra : '')); }
};

async function req(method, url, { body, token, ip } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (ip) headers['X-Forwarded-For'] = ip;
  const sep = url.includes('?') ? '&' : '?';
  const res = await fetch(BASE + url + (token ? sep + 'token=' + encodeURIComponent(token) : ''), {
    method, headers, body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch (_) {}
  return { status: res.status, data };
}
async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) return true; } catch (_) {}
    await new Promise(r => setTimeout(r, 200));
  }
  return false;
}
async function login(email, password, ip) {
  return req('POST', '/api/auth/login', { body: { email, password }, ip });
}

async function main() {
  wipe();
  // 不设 TRUST_PROXY → 默认不信任 XFF；搜索限流压到 3/min，快速验证绕过是否成立
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: {
      ...process.env, PORT: String(PORT), DATA_FILE,
      ADMIN_PASSWORD: 'negative-test-pw',
      SEARCH_RATE_PER_MIN: '3', READ_RATE_PER_MIN: '1000000',
      // 交易中超时压到约 6 秒：足以让刚确认时还是 trading，等一会儿必然超时
      TRADING_TIMEOUT_DAYS: String(6 / 86400), SWEEP_INTERVAL_MS: '300',
      LOGIN_IP_LIMIT: '10000', LOGIN_ACCOUNT_LIMIT: '10000', LOGIN_DIVERSITY_ACCOUNTS: '10000',
      EMAIL_GUARD_DISABLED: '1', ALLOW_DEV_CODE: '1'
    },
    stdio: 'ignore'
  });
  if (!await waitServer()) { console.log('server failed to start'); process.exit(1); }

  console.log('\n== N1. 默认不信任 X-Forwarded-For ==');
  // 搜索限流只认 q / searchKeyword 字段，keyword 不算搜索
  for (let i = 0; i < 3; i++) await req('GET', '/api/books?q=x');
  const blocked = await req('GET', '/api/books?q=x');
  ok('N1a 达到 3 次后被限流', blocked.status === 429, String(blocked.status));
  let bypassed = 0;
  for (let i = 0; i < 5; i++) {
    const r = await req('GET', '/api/books?q=x', { ip: `203.0.113.${i + 1}` });
    if (r.status === 200) bypassed++;
  }
  ok('N1b 换 5 个假 IP 头仍全部被限流', bypassed === 0, `放行 ${bypassed}/5`);

  console.log('\n== N2. 登录失败响应不泄露账号是否存在 ==');
  const exists = await login('nobody-a@hzau.test', 'wrongpass123', '198.51.100.1');
  const missing = await login('nobody-b@hzau.test', 'wrongpass123', '198.51.100.2');
  ok('N2a 不存在账号返回 401', missing.status === 401, String(missing.status));
  ok('N2b 两种失败文案逐字一致',
    exists.data?.message === missing.data?.message && exists.data?.message === '账号或密码错误',
    `${exists.data?.message} / ${missing.data?.message}`);
  ok('N2c 两种失败错误码一致',
    exists.data?.code === missing.data?.code && exists.data?.code === 'LOGIN_FAILED',
    `${exists.data?.code} / ${missing.data?.code}`);

  console.log('\n== N3. trading 超时自动关闭并释放商品 ==');
  // 与 test-timeout 一致：clientId 静默登录建账号
  const loginSimple = async (clientId, nickName) => {
    const r = await req('POST', '/api/auth/login', { body: { clientId, nickName } });
    return r.data?.token || '';
  };
  const buyerToken = await loginSimple('neg-buyer-01', '负面测试买家');
  const sellerToken = await loginSimple('neg-seller-01', '负面测试卖家');
  const adminToken = (await req('POST', '/api/auth/admin/login', { body: { password: 'negative-test-pw' } })).data?.token;
  ok('N3a 测试账号与管理员登录成功', !!buyerToken && !!sellerToken && !!adminToken);

  if (buyerToken && sellerToken && adminToken) {
    // 买卖双方都要过认证才能发布/下单
    for (const t of [sellerToken, buyerToken]) {
      await req('POST', '/api/verification?token=' + t, { body: { proofImage: '/api/files/private/t.jpg' } });
    }
    const pending = await req('GET', '/api/admin/verifications?status=pending&token=' + adminToken);
    for (const v of (pending.data?.data || [])) {
      await req('POST', `/api/admin/verifications/${v.id}/review?token=` + adminToken, { body: { approve: true } });
    }

    const pub = await req('POST', '/api/books?token=' + sellerToken, {
      body: { title: '超时测试书', price: 10, condition: '九成新', imageUrls: ['/images/textbook-placeholder.png'] }
    });
    const bookId = pub.data?.data?.bookId;
    ok('N3b 测试书发布成功', !!bookId, String(bookId));

    if (bookId) {
      const ord = await req('POST', '/api/orders?token=' + buyerToken, {
        body: { items: [{ bookId, quantity: 1 }] }
      });
      const orderId = ord.data?.data?.orders?.[0]?.orderId;
      ok('N3c 下单成功', !!orderId, JSON.stringify(ord.data).slice(0, 100));

      if (orderId) {
        await req('POST', `/api/orders/${orderId}/trading?token=` + sellerToken, {});
        const trading = await req('GET', '/api/books/' + bookId);
        ok('N3d 卖家确认后书进入 trading', trading.data?.data?.status === 'trading', trading.data?.data?.status);

        // tradingTimeoutDays 已压到 6 秒，等 sweeper 自然扫到即可
        let swept = false;
        for (let i = 0; i < 40; i++) {
          await new Promise(r => setTimeout(r, 300));
          const check = await req('GET', `/api/books/${bookId}`);
          if (check.data?.data?.status === 'available') { swept = true; break; }
        }
        ok('N3e trading 超时后书恢复在售', swept, '等待 sweeper 扫描');

        const n = await req('GET', '/api/notifications/mine?token=' + buyerToken);
        const notices = n.data?.data || [];
        ok('N3f 超时后收到站内信', notices.some(x => x.type === 'order_timeout'), `count=${notices.length}`);
      }
    }
  }

  child.kill('SIGTERM');
  console.log(`\n结果：${pass} 项通过，${fail} 项失败`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(1); });
