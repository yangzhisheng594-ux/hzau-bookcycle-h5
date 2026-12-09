// 三类学生身份端到端测试：登录 → 认证 → 发布教材 → 发布求购 → 检索 → 下单
// 运行：node server/.t/test-personas.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_FILE = path.join(ROOT, 'data', 'test-personas.json');
const PORT = 8357;
const BASE = `http://127.0.0.1:${PORT}`;

const wipe = () => {
  for (const f of [DATA_FILE, DATA_FILE.replace(/\.json$/, '.sqlite'), DATA_FILE.replace(/\.json$/, '.sqlite-wal'), DATA_FILE.replace(/\.json$/, '.sqlite-shm')]) {
    fs.rmSync(f, { force: true });
  }
};

let pass = 0, fail = 0;
const rows = [];
const assert = (cond, name, detail = '') => {
  if (cond) { pass++; rows.push(`  ✓ ${name}`); }
  else { fail++; rows.push(`  ✗ ${name} ${detail}`); }
};

async function api(method, url, { token, body } = {}) {
  const t0 = Date.now();
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try { json = await res.json(); } catch { /* 非 JSON */ }
  return { status: res.status, json, ms: Date.now() - t0 };
}

async function login(clientId, nickName) {
  const r = await api('POST', '/api/auth/login', { body: { clientId, nickName } });
  if (!r.json?.token) throw new Error('login failed ' + JSON.stringify(r.json));
  return r.json.token;
}

const PERSONAS = [
  {
    level: '本科',
    grade: '大三',
    major: '动物医学',
    clientId: 'persona-undergrad-2026',
    nickName: '本科·林同学',
    books: [
      { title: '兽医外科学（第4版）', isbn: '9787030244499', author: '王洪斌', publisher: '中国农业出版社', condition: '八成新', price: 32, originalPrice: 68, courseCode: 'VET301', major: '动物医学', grade: '大三', description: '只翻过前两章，内页无笔记。' },
      { title: '动物生理学（第4版）', isbn: '9787040255287', author: '杨秀平', publisher: '高等教育出版社', condition: '九成新', price: 28, originalPrice: 55, courseCode: 'VET201', major: '动物医学', grade: '大二', description: '书脊完好，配套习题未拆。' },
      { title: '大学英语四级真题超精解（2026版）', condition: '八成新', price: 12, originalPrice: 45, major: '专业不限', grade: '大二', description: '做过两套，其余全新。' },
    ],
    requests: [{ title: '家畜病理学（第2版）', expectedPrice: 30, major: '动物医学', grade: '大三', description: '下学期开课，急收一本。' }],
  },
  {
    level: '硕士',
    grade: '硕士',
    major: '作物遗传育种',
    clientId: 'persona-master-2026',
    nickName: '硕士·陈师姐',
    books: [
      { title: '作物育种学总论（第4版）', author: '', publisher: '中国农业出版社', condition: '八成新', price: 35, originalPrice: 72, courseCode: 'CRP501', major: '作物遗传育种', grade: '硕士', description: '研究生学位课用书，有少量荧光笔标记。' },
      { title: '分子遗传学（第3版）', publisher: '高等教育出版社', condition: '九成新', price: 40, originalPrice: 78, courseCode: 'CRP503', major: '作物遗传育种', grade: '硕士', description: '实验室书架下来的，几乎没怎么翻。' },
    ],
    requests: [{ title: '植物病理学研究方法', expectedPrice: 45, major: '作物遗传育种', grade: '硕士', description: '论文要用到，求一本带笔记的。' }],
  },
  {
    level: '博士',
    grade: '博士',
    major: '植物病理学',
    clientId: 'persona-phd-2026',
    nickName: '博士·张师兄',
    books: [
      { title: '植物病理学（第5版）', publisher: '中国农业出版社', condition: '七成新', price: 30, originalPrice: 65, courseCode: 'PLP701', major: '植物病理学', grade: '博士', description: '读过两遍，页边有铅笔批注。' },
      { title: '农业昆虫学（第4版）', publisher: '中国农业出版社', condition: '八成新', price: 33, originalPrice: 68, courseCode: 'PLP703', major: '植物病理学', grade: '博士', description: '博一课程用完，品相尚可。' },
    ],
    requests: [{ title: '基因组学（第3版）', expectedPrice: 50, major: '植物病理学', grade: '博士', description: '想收一本做方法参考。' }],
  },
];

async function main() {
  wipe();
  const server = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
    env: {
      ...process.env, PORT: String(PORT), DATA_FILE, ADMIN_PASSWORD: 'persona-admin-pw',
      LOGIN_IP_LIMIT: '10000', LOGIN_ACCOUNT_LIMIT: '10000', LOGIN_DIVERSITY_ACCOUNTS: '10000',
      EMAIL_GUARD_DISABLED: '1', READ_RATE_PER_MIN: '1000000', SEARCH_RATE_PER_MIN: '1000000',
    },
    stdio: 'ignore',
  });
  await new Promise(r => setTimeout(r, 1500));

  try {
    // 管理端登录，用于审批认证
    const admin = await api('POST', '/api/auth/admin/login', { body: { password: 'persona-admin-pw' } });
    assert(admin.status === 200 && admin.json?.token, 'A0 管理员登录');

    for (const p of PERSONAS) {
      rows.push(`\n== ${p.level}生（${p.grade}·${p.major}）==`);

      // 1. 登录
      const token = await login(p.clientId, p.nickName);
      const me = await api('GET', '/api/auth/me', { token });
      const meName = me.json?.data?.nickName || me.json?.data?.nick_name || '';
      assert(me.status === 200 && !!meName, `${p.level} 1. 登录成功（${meName || JSON.stringify(me.json)}）`);

      // 2. 未认证时发布应被拦截
      const blocked = await api('POST', '/api/books', {
        token,
        body: { ...p.books[0], imageUrls: ['/uploads/public/test.jpg'] },
      });
      assert(blocked.status === 403, `${p.level} 2. 未认证发布被拦（403）`, `got ${blocked.status}`);

      // 3. 提交认证 → 管理员审核
      const ver = await api('POST', '/api/verification', { token, body: { proofImage: '/api/files/private/proof.jpg' } });
      assert([200, 201].includes(ver.status), `${p.level} 3. 提交认证材料`, `got ${ver.status}`);
      const pending = await api('GET', '/api/admin/verifications?status=pending', { token: admin.json.token });
      const mine = (pending.json?.data || []).find(v => v.nickName === p.nickName);
      assert(!!mine, `${p.level} 4. 管理员看到待审记录`);
      const review = await api('POST', `/api/admin/verifications/${mine.id}/review`, { token: admin.json.token, body: { approve: true } });
      assert(review.status === 200, `${p.level} 5. 审核通过`);
      const me2 = await api('GET', '/api/auth/me', { token });
      assert(me2.json?.data?.verifyStatus === 'approved', `${p.level} 6. 身份变为已认证`);

      // 4. 发布自己的教材
      const bookIds = [];
      for (const b of p.books) {
        const r = await api('POST', '/api/books', { token, body: { ...b, imageUrls: ['/uploads/public/persona.jpg'] } });
        assert(r.status === 200 && r.json?.data?.bookId, `${p.level} 7. 发布《${b.title}》`, JSON.stringify(r.json));
        if (r.json?.data?.bookId) bookIds.push(r.json.data.bookId);
      }

      // 5. 发布求购
      for (const rq of p.requests) {
        const r = await api('POST', '/api/requests', { token, body: { requestData: rq } });
        assert(r.status === 200 && r.json?.data?.requestId, `${p.level} 8. 发布求购《${rq.title}》`, JSON.stringify(r.json));
      }

      // 6. 校验发布结果：列表里能查到、年级/专业正确
      const list = await api('GET', `/api/books?searchKeyword=${encodeURIComponent(p.books[0].title)}&page=1&pageSize=5`);
      const hit = (list.json?.data || []).find(b => b.title === p.books[0].title);
      assert(!!hit, `${p.level} 9. 搜索能搜到自己刚发布的书`);
      assert(hit && hit.grade === p.books[0].grade, `${p.level} 10. 年级字段落库正确（${hit?.grade}）`);
      assert(hit && hit.major === p.books[0].major, `${p.level} 11. 专业字段落库正确（${hit?.major}）`);

      // 7. 求购可被检索
      const rqList = await api('GET', `/api/requests?page=1&pageSize=50`);
      const rqHit = (rqList.json?.data || []).find(r => r.title === p.requests[0].title);
      assert(!!rqHit, `${p.level} 12. 求购列表能查到刚发布的求购`);

      p._token = token;
      p._bookIds = bookIds;
    }

    rows.push('\n== 跨身份交互 ==');
    const buyer = PERSONAS[0], master = PERSONAS[1], phd = PERSONAS[2];

    // 本科生浏览硕士生、博士生挂的书
    for (const seller of [master, phd]) {
      const list = await api('GET', `/api/books?searchKeyword=${encodeURIComponent(seller.books[0].title)}&page=1&pageSize=5`);
      const hit = (list.json?.data || []).find(b => b.title === seller.books[0].title);
      assert(!!hit, `X1 本科生能检索到${seller.level}生的书《${seller.books[0].title}》`);
      if (hit) {
        const detail = await api('GET', `/api/books/${hit.id}`, { token: buyer._token });
        assert(detail.status === 200 && detail.json.data.title === seller.books[0].title, `X2 本科生能打开${seller.level}生的书详情`);
      }
    }

    // 本科生加购 + 下单
    const target = (await api('GET', `/api/books?searchKeyword=${encodeURIComponent(master.books[0].title)}&page=1&pageSize=5`, { token: buyer._token })).json.data[0];
    const cart = await api('POST', '/api/cart', { token: buyer._token, body: { bookId: target.id } });
    assert([200, 201].includes(cart.status), 'X3 本科生加入购物车', `got ${cart.status}`);
    const cartList = await api('GET', '/api/cart', { token: buyer._token });
    assert((cartList.json?.data || []).some(x => (x.bookId || x.id) === target.id), 'X4 购物车里有这本书');
    const order = await api('POST', '/api/orders', { token: buyer._token, body: { items: [{ bookId: target.id }] } });
    assert([200, 201].includes(order.status), 'X5 本科生对硕士生的书下单成功', JSON.stringify(order.json));

    // 硕士生不能买自己刚被买走的书
    const dup = await api('POST', '/api/orders', { token: phd._token, body: { items: [{ bookId: target.id }] } });
    assert(dup.status >= 400, 'X6 已锁定的书不能再被下单', `got ${dup.status}`);

    // 硕士生看不到本科生订单
    const buyerOrders = await api('GET', '/api/orders/mine', { token: master._token });
    const leaked = (buyerOrders.json?.data || []).some(o => o.buyerId === PERSONAS[0].clientId);
    assert(!leaked, 'X7 订单数据按用户隔离');

    // 越权：本科生不能改博士生的书
    const phdBook = (await api('GET', `/api/books?searchKeyword=${encodeURIComponent(phd.books[0].title)}&page=1&pageSize=3`)).json.data[0];
    const hijack = await api('POST', '/api/books', { token: buyer._token, body: { ...phd.books[0], bookIdToEdit: phdBook.id, imageUrls: ['/x.jpg'], price: 1 } });
    const after = await api('GET', `/api/books/${phdBook.id}`);
    assert(after.json?.data?.price === phdBook.price && after.json?.data?.sellerId === phdBook.sellerId,
      'X8 他人的书数据未被篡改（价格/卖家不变）', `price=${after.json?.data?.price} seller=${after.json?.data?.sellerId}`);
    assert(hijack.status >= 400, 'X9 带他人 bookIdToEdit 提交应被拒绝，而不是静默新建', `got ${hijack.status}`);

  } finally {
    server.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 400));
    wipe();
  }

  console.log(rows.join('\n'));
  console.log(`\n通过 ${pass} / 失败 ${fail}`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('测试异常:', e); process.exit(1); });
