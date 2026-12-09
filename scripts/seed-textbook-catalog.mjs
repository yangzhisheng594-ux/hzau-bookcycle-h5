#!/usr/bin/env node
/**
 * 把教材目录铺到平台上：每门课至少一本在售，并建立本科/硕士/博士三类测试账号。
 *
 *   node scripts/seed-textbook-catalog.mjs            # 铺货
 *   node scripts/seed-textbook-catalog.mjs --dry      # 只看统计不写库
 *
 * 直接写数据层（不走 HTTP）—— 8042 条走接口要几十分钟；写库前清掉上一轮本脚本产生的记录，
 * 反复执行不会堆叠。
 */
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const db = require(path.join(ROOT, 'server/db-sqlite.js'));

const DRY = process.argv.includes('--dry');
const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'server/assets/textbook-catalog.json'), 'utf8'));
const items = catalog.textbooks;

const now = () => new Date().toISOString();
const SEED_TAG = 'catalog-seed'; // 标记来源，便于重铺时精确清理

/* ---------------- 分类 ---------------- */

const CATEGORIES = [
  '农学与植物科学',
  '动物与水产',
  '生命科学',
  '食品科学',
  '资源与环境',
  '工程技术',
  '信息技术',
  '经济管理',
  '人文社科',
  '外语与考试',
  '化学与基础理科',
];

function categoryFor(item) {
  if (item.kind) return '外语与考试';
  const c = item.college || '';
  if (/植物科学/.test(c)) return '农学与植物科学';
  if (/动物|水产/.test(c)) return '动物与水产';
  if (/生命科学/.test(c)) return '生命科学';
  if (/食品/.test(c)) return '食品科学';
  if (/资源与环境|园艺林学/.test(c)) return '资源与环境';
  if (/工学院/.test(c)) return '工程技术';
  if (/信息/.test(c)) return '信息技术';
  if (/经济管理|公共管理/.test(c)) return '经济管理';
  if (/文法|外国语/.test(c)) return '人文社科';
  if (/化学/.test(c)) return '化学与基础理科';
  return '农学与植物科学';
}

/* ---------------- 卖家池 ---------------- */

const SURNAMES = ['林', '陈', '张', '李', '王', '刘', '周', '吴', '徐', '孙', '胡', '朱', '高', '何', '郭', '马', '罗', '梁', '宋', '郑'];
const TITLES = ['同学', '师兄', '师姐'];

// 三类身份账号：登录用的 clientId 固定，方便端到端测试与人工体验
const IDENTITY_ACCOUNTS = [
  { openid: 'seed-identity-undergrad-01', nickName: '本科·林同学', grade: '大三', major: '动物医学', level: 'undergrad' },
  { openid: 'seed-identity-master-01', nickName: '硕士·陈师姐', grade: '硕士', major: '作物遗传育种', level: 'master' },
  { openid: 'seed-identity-phd-01', nickName: '博士·张师兄', grade: '博士', major: '植物病理学', level: 'phd' },
];

function buildSellers() {
  const users = db.get('users');
  const sellers = [];

  // 身份账号：不存在就建，存在就校正身份与认证状态
  for (const acc of IDENTITY_ACCOUNTS) {
    let user = users.find(u => u.openid === acc.openid);
    if (!user) {
      user = {
        id: db.nextId('user'),
        openid: acc.openid,
        nickName: acc.nickName,
        avatarUrl: '/images/demo-avatar.png',
        verifyStatus: 'approved',
        rejectReason: '',
        proofImage: '',
        createdAt: now(),
        updatedAt: now(),
      };
      users.unshift(user);
    }
    Object.assign(user, {
      nickName: acc.nickName,
      major: acc.major,
      grade: acc.grade,
      verifyStatus: 'approved',
      rejectReason: '',
      updatedAt: now(),
    });
    sellers.push({ id: user.id, ...acc });
  }

  // 批量虚拟卖家：让在售书目有真实的多人分布，而不是全挂在一两个号上
  const existingSeed = users.filter(u => String(u.openid || '').startsWith('seed-seller-'));
  for (let i = 0; i < 120; i++) {
    const openid = `seed-seller-${String(i + 1).padStart(3, '0')}`;
    let user = existingSeed.find(u => u.openid === openid);
    if (!user) {
      const major = items[i % items.length].major;
      const gradePool = ['大一', '大二', '大三', '大四', '硕士', '博士'];
      user = {
        id: db.nextId('user'),
        openid,
        nickName: `${SURNAMES[i % SURNAMES.length]}${TITLES[i % TITLES.length]}`,
        avatarUrl: '/images/demo-avatar.png',
        major,
        grade: gradePool[i % gradePool.length],
        verifyStatus: 'approved',
        rejectReason: '',
        proofImage: '',
        createdAt: now(),
        updatedAt: now(),
      };
      users.unshift(user);
    }
    sellers.push({
      id: user.id,
      major: user.major,
      grade: user.grade,
      level: /硕士|博士/.test(user.grade) ? 'grad' : 'undergrad',
    });
  }
  return sellers;
}

/* ---------------- 书 ---------------- */

const CONDITIONS = ['全新', '九成新', '八成新', '七成新', '六成新及以下'];

function priceFor(item, idx) {
  if (item.suggestedPrice) return item.suggestedPrice;
  const base = item.level === '本科' ? 48 : 62;
  const orig = base + (idx % 7) * 6;
  const ratio = [0.32, 0.4, 0.45, 0.52, 0.58][idx % 5];
  return { orig, price: Math.max(3, Math.round(orig * ratio)) };
}

function buildBooks(sellers, categoryIdByName) {
  const out = [];
  let seq = 0;
  const dayAgo = () => {
    const d = new Date(Date.now() - Math.floor(Math.random() * 90 * 24 * 3600 * 1000));
    return d.toISOString();
  };

  for (const item of items) {
    seq += 1;
    const seller = sellers[seq % sellers.length];
    const p = priceFor(item, seq);
    const price = typeof p === 'number' ? p : p.price;
    const originalPrice = typeof p === 'number' ? (item.suggestedOriginalPrice || null) : p.orig;
    const condition = CONDITIONS[seq % CONDITIONS.length];
    const createdAt = dayAgo();
    // 没有真实封面的（数据集缺 ISBN 的课程教材）统一用占位图，避免列表里出现大片空白方块
    const cover = item.coverUrl || '/images/textbook-placeholder.png';

    out.push({
      id: db.nextId('book'),
      sellerId: seller.id,
      title: item.title,
      author: item.author || '',
      isbn: item.isbn || '',
      publisher: item.publisher || '',
      edition: item.edition || '',
      condition,
      price,
      originalPrice: originalPrice || null,
      // 数据集里有部分课程代码混进了课程英文名（形如 464645VeterinaryMicrobiology…），
      // 这类脏值直接丢空，别出现在卡片上
      courseCode: /^[A-Za-z]{0,6}\d{3,8}$/.test(String(item.courseCode || '')) ? item.courseCode : '',
      major: item.major || '',
      grade: item.grade || '',
      description: buildDescription(item, condition),
      categoryId: categoryIdByName[categoryFor(item)] || null,
      coverUrl: cover,
      imageUrls: cover ? [cover] : [],
      status: 'available',
      views: Math.floor(Math.random() * 260),
      createdAt,
      updatedAt: createdAt,
      seedTag: SEED_TAG,
      catalogKey: item.key,
      level: item.level,
      courseName: item.courseName || '',
      dataSource: item.source,
    });
  }
  return out;
}

function buildDescription(item, condition) {
  const parts = [];
  if (item.level !== '本科') parts.push(`${item.level}课程用书`);
  if (item.courseName) parts.push(`《${item.courseName}》指定教材`);
  parts.push(`${condition}，内页无缺页`);
  if (item.dataSource === 'inferred') parts.push('教材名以教学大纲为准，可先私信核对版次');
  return parts.join('，') + '。';
}

/* ---------------- 执行 ---------------- */

const t0 = Date.now();

// 分类：补齐缺失的
const categories = db.get('categories');
const categoryIdByName = {};
for (const name of CATEGORIES) {
  let c = categories.find(x => x.name === name);
  if (!c) {
    c = { id: db.nextId('category'), name, createdAt: now() };
    categories.push(c);
  }
  categoryIdByName[name] = c.id;
}

const sellers = buildSellers();
const newBooks = buildBooks(sellers, categoryIdByName);

// 清理上一轮铺的货（只删本脚本产生的）
const books = db.get('books');
const beforeCount = books.length;
const kept = books.filter(b => b.seedTag !== SEED_TAG);

if (!DRY) {
  books.length = 0;
  books.push(...newBooks, ...kept);
  db.persist();
}

const stat = {
  目录条目: items.length,
  本次铺货: newBooks.length,
  原有书籍: kept.length,
  铺后书籍总数: DRY ? beforeCount + newBooks.length : books.length,
  卖家数: sellers.length,
  分类数: Object.keys(categoryIdByName).length,
  耗时毫秒: Date.now() - t0,
};

console.log(JSON.stringify(stat, null, 2));

if (!DRY) {
  const byLevel = newBooks.reduce((a, b) => (a[b.level] = (a[b.level] || 0) + 1, a), {});
  const withCover = newBooks.filter(b => b.coverUrl).length;
  console.log('  分层:', JSON.stringify(byLevel), '| 有封面:', withCover);
  console.log('  身份账号（登录用 clientId）:');
  for (const a of IDENTITY_ACCOUNTS) console.log(`    ${a.grade.padEnd(3)} ${a.nickName}  →  ${a.openid}`);
}
