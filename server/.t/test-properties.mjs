// 属性测试：把已修复的历史缺陷固化成「不变量」，用随机输入反复验证。
// 与 test-api.mjs 的区别：那个是逐条用例，这个是对任意输入都必须成立的性质。
// 运行：node server/.t/test-properties.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'data', 'test-properties.json');
const PORT = 8359;
const BASE = `http://127.0.0.1:${PORT}`;

function wipe() {
  for (const f of [DATA_FILE, DATA_FILE.replace(/\.json$/, '.sqlite'), DATA_FILE.replace(/\.json$/, '.sqlite-wal'), DATA_FILE.replace(/\.json$/, '.sqlite-shm')]) {
    fs.rmSync(f, { force: true });
  }
}

/* ---------- 确定性伪随机：失败可复现 ---------- */
let seed = 20261209;
function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
const randInt = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = arr => arr[randInt(0, arr.length - 1)];

let pass = 0, fail = 0;
const failures = [];

async function api(method, url, { token, body } = {}) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* 非 JSON */ }
  return { status: res.status, json };
}

const login = async (clientId, nickName) => {
  const r = await api('POST', '/api/auth/login', { body: { clientId, nickName } });
  if (!r.json?.token) throw new Error('login failed ' + JSON.stringify(r.json));
  return r.json.token;
};

// ISBN-13 校验位
function isbn13Check(d12) {
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(d12[i]) * (i % 2 === 0 ? 1 : 3);
  const c = (10 - (sum % 10)) % 10;
  return d12 + c;
}

async function main() {
  wipe();
  const server = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    env: {
      ...process.env, PORT: String(PORT), DATA_FILE, ADMIN_PASSWORD: 'prop-admin-pw',
      LOGIN_IP_LIMIT: '100000', ORDER_RATE_LIMIT: '100000', ORDER_MAX_ACTIVE_LOCKED: '100000', ORDER_CANCEL_COOLDOWN: '0', LOGIN_ACCOUNT_LIMIT: '100000', LOGIN_DIVERSITY_ACCOUNTS: '100000',
      EMAIL_GUARD_DISABLED: '1', READ_RATE_PER_MIN: '1000000', SEARCH_RATE_PER_MIN: '1000000',
    },
    stdio: 'ignore',
  });
  await new Promise(r => setTimeout(r, 1600));

  try {
    const adminToken = (await api('POST', '/api/auth/admin/login', { body: { password: 'prop-admin-pw' } })).json.token;
    const seller = await login('prop-seller-account', '卖家');
    const buyer = await login('prop-buyer-account', '买家');
    const other = await login('prop-other-account', '路人');

    // 三个账号都过认证，否则发布/下单会被 403 挡住
    for (const [tok] of [[seller], [buyer], [other]]) {
      await api('POST', '/api/verification', { token: tok, body: { proofImage: '/x.jpg' } });
    }
    const pend = (await api('GET', '/api/admin/verifications?status=pending', { token: adminToken })).json.data || [];
    for (const v of pend) await api('POST', `/api/admin/verifications/${v.id}/review`, { token: adminToken, body: { approve: true } });

    /* ============ P1：ISBN 归一化与校验位 ============ */
    // 历史缺陷：扫码/手输进来的串可能带连字符、空格、ISBN-10，接口必须归一化后严格校验。
    console.log('\n== P1 ISBN 归一化的不变量 ==');
    {
      let bad = null;
      for (let i = 0; i < 40; i++) {
        const len = pick([1, 2, 5, 9, 11, 12, 14, 20]);
        const junk = Array.from({ length: len }, () => pick('0123456789Xx- ')).join('');
        const r = await api('GET', `/api/books/lookup?isbn=${encodeURIComponent(junk)}`);
        if (r.status !== 400) { bad = `"${junk}" → ${r.status}`; break; }
      }
      if (bad) { fail++; failures.push(`P1a 非 10/13 位 → 400`); console.log(`  ✗ P1a  ${bad}`); }
      else { pass++; console.log('  ✓ P1a 任意非 10/13 位输入必须 400（40 次）'); }
    }

    {
      let bad = null;
      for (let i = 0; i < 30; i++) {
        // 图书 ISBN-13 必须以 978/979 开头；其他前缀被拒是正确行为，不能算失败
        const d12 = pick(['978', '979']) + String(randInt(100000000, 999999999));
        const valid = isbn13Check(d12);
        const wrongLast = valid.slice(0, 12) + String((Number(valid[12]) + randInt(1, 9)) % 10);
        const r = await api('GET', `/api/books/lookup?isbn=${wrongLast}`);
        if (r.status !== 400) { bad = `校验位错 ${wrongLast} → ${r.status}`; break; }
        // 合法校验位：不能是 400（可能是 404 未收录）
        const ok = await api('GET', `/api/books/lookup?isbn=${valid}`);
        if (ok.status === 400) { bad = `合法 ISBN ${valid} 被当成格式错误`; break; }
      }
      if (bad) { fail++; failures.push('P1b 校验位'); console.log(`  ✗ P1b  ${bad}`); }
      else { pass++; console.log('  ✓ P1b 校验位错误的 13 位串必须 400，合法校验位不得 400（30 次）'); }
    }

    // 带连字符与空格必须与纯数字等价
    {
      const r1 = await api('GET', '/api/books/lookup?isbn=9787030244499');
      const r2 = await api('GET', '/api/books/lookup?isbn=978-7-03-024449-9');
      const r3 = await api('GET', '/api/books/lookup?isbn=978 7030244499');
      const same = r1.status === r2.status && r1.status === r3.status;
      if (same) { pass++; console.log('  ✓ P1c 连字符/空格与纯数字结果一致'); }
      else { fail++; failures.push('P1c 归一化'); console.log(`  ✗ P1c 三种写法状态不同: ${r1.status}/${r2.status}/${r3.status}`); }
    }

    /* ============ P2：锁单唯一性 ============ */
    console.log('\n== P2 并发锁单的不变量 ==');
    const publishBook = async (title) => {
      const r = await api('POST', '/api/books', {
        token: seller,
        body: { title, author: '测试', condition: '八成新', price: 20, imageUrls: ['/a.jpg'], major: '农学', grade: '大二' },
      });
      return r.json?.data?.bookId;
    };

    {
      let bad = null;
      for (let round = 0; round < 5; round++) {
        const bookId = await publishBook(`锁单测试-${round}`);
        const tokens = [buyer, other];
        const results = await Promise.all(tokens.map(t => api('POST', '/api/orders', { token: t, body: { items: [{ bookId }] } })));
        const okCount = results.filter(r => r.status === 200).length;
        if (okCount !== 1) { bad = `第 ${round} 轮成功 ${okCount} 次（应为 1）`; break; }
        const detail = await api('GET', `/api/books/${bookId}`);
        if (detail.json?.data?.status !== 'locked') { bad = `书状态 ${detail.json?.data?.status}，应为 locked`; break; }
      }
      if (bad) { fail++; failures.push('P2 锁单唯一'); console.log(`  ✗ P2  ${bad}`); }
      else { pass++; console.log('  ✓ P2 任意两人同时抢同一本书，成功数恒为 1（5 轮）'); }
    }

    /* ============ P3：越权编辑 ============ */
    console.log('\n== P3 越权编辑的不变量 ==');
    {
      const bookId = await publishBook('越权测试书');
      const before = (await api('GET', `/api/books/${bookId}`)).json.data;
      let bad = null;
      for (let i = 0; i < 10; i++) {
        const price = randInt(1, 999);
        const r = await api('POST', '/api/books', {
          token: buyer,
          body: { title: before.title, condition: '八成新', price, imageUrls: ['/x.jpg'], bookIdToEdit: bookId },
        });
        if (r.status !== 403 && r.status !== 404) { bad = `返回 ${r.status}，期望 403/404`; break; }
      }
      const after = (await api('GET', `/api/books/${bookId}`)).json.data;
      if (!bad && after.price !== before.price) bad = `价格被改：${before.price} → ${after.price}`;
      if (!bad && after.sellerId !== before.sellerId) bad = '卖家被改';
      if (bad) { fail++; failures.push('P3 越权编辑'); console.log(`  ✗ P3  ${bad}`); }
      else { pass++; console.log('  ✓ P3 任意用户带他人 bookIdToEdit 必被拒，且原书不被篡改（10 次）'); }
    }

    /* ============ P4：分页完备性 ============ */
    console.log('\n== P4 分页的不变量 ==');
    // 先堆够数据，保证多页
    for (let i = 0; i < 45; i++) await publishBook(`分页测试-${i}`);

    {
      let bad = null;
      for (let i = 0; i < 12; i++) {
        const pageSize = randInt(1, 20);
        const r1 = await api('GET', `/api/admin/books?page=1&pageSize=${pageSize}`, { token: adminToken });
        const total = r1.json?.total;
        const pages = r1.json?.pagination?.totalPages;
        if (!total || !pages) { bad = '分页字段缺失'; break; }
        // 遍历所有页，拼起来必须等于全集且无重复
        const seen = new Set();
        let count = 0;
        for (let pg = 1; pg <= pages; pg++) {
          const r = await api('GET', `/api/admin/books?page=${pg}&pageSize=${pageSize}`, { token: adminToken });
          const data = r.json?.data || [];
          if (data.length > pageSize) { bad = `第 ${pg} 页返回 ${data.length} 条 > pageSize ${pageSize}`; break; }
          for (const b of data) { if (seen.has(b.id)) { bad = `书籍 ${b.id} 在分页结果中重复`; break; } seen.add(b.id); count++; }
          if (bad) break;
        }
        if (bad) break;
        if (count !== total) { bad = `拼接 ${count} 条 ≠ total ${total}`; break; }
      }
      if (bad) { fail++; failures.push('P4 分页完备'); console.log(`  ✗ P4  ${bad}`); }
      else { pass++; console.log('  ✓ P4 任意 pageSize 下，各页不重复且拼接数等于 total（12 组随机 pageSize）'); }
    }

    /* ============ P5：成色必填 ============ */
    console.log('\n== P5 成色校验的不变量 ==');
    {
      const valid = ['全新', '九成新', '八五成新', '八成新', '七成新', '六成新及以下'];
      let bad = null;
      for (let i = 0; i < 20; i++) {
        const junk = Array.from({ length: randInt(0, 8) }, () => pick('新九八七六成很旧破损ABC123')).join('');
        if (valid.includes(junk)) continue;
        const r = await api('POST', '/api/books', {
          token: seller,
          body: { title: `成色测试-${i}`, condition: junk, price: 10, imageUrls: ['/a.jpg'] },
        });
        if (r.status !== 400) { bad = `成色 "${junk}" → ${r.status}，期望 400`; break; }
      }
      if (!bad) {
        for (const c of valid) {
          const r = await api('POST', '/api/books', {
            token: seller, body: { title: `成色合法-${c}`, condition: c, price: 10, imageUrls: ['/a.jpg'] },
          });
          if (r.status !== 200) { bad = `合法成色 "${c}" → ${r.status}`; break; }
        }
      }
      if (bad) { fail++; failures.push('P5 成色'); console.log(`  ✗ P5  ${bad}`); }
      else { pass++; console.log('  ✓ P5 六档之外的成色一律 400，六档之内一律 200'); }
    }

    /* ============ P6：搜索缓存不吞新数据 ============ */
    console.log('\n== P6 搜索缓存的不变量 ==');
    {
      let bad = null;
      for (let i = 0; i < 8; i++) {
        const kw = `唯一词${randInt(1000, 9999)}`;
        // 先搜一次建立缓存
        await api('GET', `/api/books?searchKeyword=${encodeURIComponent(kw)}&page=1&pageSize=10`);
        const r0 = await api('GET', `/api/books?searchKeyword=${encodeURIComponent(kw)}&page=1&pageSize=10`);
        const before = r0.json?.pagination?.totalItems || 0;
        const bookId = await publishBook(`${kw} 教材`);
        const r1 = await api('GET', `/api/books?searchKeyword=${encodeURIComponent(kw)}&page=1&pageSize=10`);
        const after = r1.json?.pagination?.totalItems || 0;
        const hit = (r1.json?.data || []).some(b => b.id === bookId);
        if (after !== before + 1 || !hit) { bad = `关键词 ${kw}：发布前 ${before}、发布后 ${after}，命中=${hit}`; break; }
      }
      if (bad) { fail++; failures.push('P6 搜索缓存'); console.log(`  ✗ P6  ${bad}`); }
      else { pass++; console.log('  ✓ P6 发布后立刻搜索必能查到新书（8 次，含缓存预热）'); }
    }

    /* ============ P7：浏览量单调递增 ============ */
    console.log('\n== P7 浏览量计数的不变量 ==');
    {
      const bookId = await publishBook('计数测试书');
      const base = (await api('GET', `/api/books/${bookId}`)).json.data.views;
      let bad = null;
      const n = randInt(5, 15);
      for (let i = 0; i < n; i++) await api('GET', `/api/books/${bookId}`);
      const now = (await api('GET', `/api/books/${bookId}`)).json.data.views;
      if (now !== base + n + 1) bad = `连续访问 ${n} 次后 views ${base} → ${now}，期望 ${base + n + 1}`;
      if (bad) { fail++; failures.push('P7 views'); console.log(`  ✗ P7  ${bad}`); }
      else { pass++; console.log(`  ✓ P7 每次详情访问 views 恰好 +1（随机 ${n} 次）`); }
    }

    /* ============ P8：首页缓存失效 ============ */
    console.log('\n== P8 首页缓存失效的不变量 ==');
    {
      let bad = null;
      for (let i = 0; i < 5; i++) {
        await api('GET', '/api/books/homepage'); // 预热缓存
        await new Promise(r => setTimeout(r, 20)); // 让 createdAt 严格大于前面批量发布的书
        const title = `首页新书${randInt(10000, 99999)}`;
        const r = await api('POST', '/api/books', {
          token: seller, body: { title, condition: '九成新', price: 15, imageUrls: ['/a.jpg'] },
        });
        const newId = r.json?.data?.bookId;
        if (!newId) { bad = '发布失败'; break; }
        const hp = await api('GET', '/api/books/homepage');
        const recent = hp.json?.data?.recentReleases || [];
        const inRecent = recent.some(b => b.id === newId);
        if (!inRecent) {
          const fresh = await api('GET', `/api/books/${newId}`);
          const top = await api('GET', `/api/books/${recent[0]?.id}`);
          bad = `新书 ${newId} 不在首页；8 条=[${recent.map(b => b.id).join(',')}]；` +
            `新书 createdAt=${fresh.json?.data?.createdAt}，首页第一 createdAt=${top.json?.data?.createdAt}`;
          break;
        }
      }
      if (bad) { fail++; failures.push('P8 首页缓存'); console.log(`  ✗ P8  ${bad}`); }
      else { pass++; console.log('  ✓ P8 发布后首页立刻能看到新书（5 次，含缓存预热）'); }
    }

  } finally {
    server.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 300));
    wipe();
  }

  console.log(`\n属性测试：通过 ${pass} / 失败 ${fail}`);
  if (failures.length) { console.log('失败项：'); failures.forEach(f => console.log('  - ' + f)); }
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('属性测试异常:', e); process.exit(1); });
