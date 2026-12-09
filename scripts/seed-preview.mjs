#!/usr/bin/env node
/**
 * 本地预览用样例数据：给空的开发库灌入可浏览的书籍与求购。
 * 只在开发环境执行，不涉及线上库。
 *   node scripts/seed-preview.mjs
 */
import { createRequire } from 'module';
const require = createRequire(import.meta.url);

const db = require('../server/db-sqlite.js');
const index = require('../server/assets/isbn-index.json');

const now = () => new Date().toISOString();

const SELLERS = [
  { id: 3, name: '华农书友', major: '动物医学' },
  { id: 2, name: '华农书友', major: '生物科学' },
];

const PICKS = [
  { isbn: '9787030244499', price: 32, orig: 68, condition: '八成新', major: '动物医学', grade: '大三', code: 'VET301', desc: '只翻过前两章，无笔记，书脊完好。' },
  { isbn: '9787040184617', price: 18, orig: 45, condition: '七成新', major: '专业不限', grade: '大一', code: 'CHEM101', desc: '有少量铅笔标注，可擦除。' },
  { isbn: '9787040193824', price: 22, orig: 52, condition: '九成新', major: '专业不限', grade: '大一', code: 'CHEM102', desc: '基本全新，习题册未拆。' },
  { isbn: '9787040231267', price: 28, orig: 58, condition: '八成新', major: '动物科学', grade: '大三', code: 'ANM301', desc: '重点章节有荧光笔标记。' },
  { isbn: '9787040255287', price: 25, orig: 55, condition: '八成新', major: '动物医学', grade: '大二', code: 'VET201', desc: '书页平整，无水渍。' },
  { isbn: '9787040267136', price: 20, orig: 42, condition: '七成新', major: '生物科学', grade: '大二', code: 'BIO202', desc: '有课堂笔记，字迹工整。' },
  { isbn: '9787040314045', price: 35, orig: 72, condition: '九成新', major: '生物科学', grade: '大三', code: 'BIO305', desc: '只在期末用过，非常新。' },
  { isbn: '9787040321753', price: 30, orig: 65, condition: '八成新', major: '生物科学', grade: '大二', code: 'BIO203', desc: '封底有一道折痕，内页干净。' },
  { isbn: '9787040351590', price: 26, orig: 56, condition: '八成新', major: '植物科学', grade: '大三', code: 'PLT302', desc: '配套实验手册一起送。' },
  { isbn: '9787040276534', price: 24, orig: 50, condition: '六成新', major: '动物医学', grade: '大二', code: 'VET205', desc: '借同学用过一学期，有使用痕迹但不缺页。' },
  { isbn: '9787040306361', price: 8, orig: 20, condition: '九成新', major: '专业不限', grade: '大一', code: 'POL101', desc: '时事类教材，版本较新。' },
  { isbn: '9787040267150', price: 29, orig: 60, condition: '八成新', major: '动物科学', grade: '大三', code: 'ANM303', desc: '书角有轻微卷边，不影响阅读。' },
];

function reset() {
  // 清掉旧的样例书与样例求购，避免重复执行时堆积
  const books = db.get('books');
  const keptBooks = books.filter(b => b.sellerId !== 3 && b.sellerId !== 2);
  books.length = 0;
  books.push(...keptBooks);
  const requests = db.get('requests');
  const keptRequests = requests.filter(r => r.postUserId !== 3 && r.postUserId !== 2);
  requests.length = 0;
  requests.push(...keptRequests);
  db.persist();
}

function ensureSellers() {
  for (const s of SELLERS) {
    const user = db.findById('users', s.id);
    if (!user) continue;
    user.nickName = s.name;
    user.major = s.major;
    user.verifyStatus = 'approved';
    user.rejectReason = '';
    user.updatedAt = now();
  }
  db.persist();
}

function seedBooks() {
  let i = 0;
  const created = [];
  for (const p of PICKS) {
    const meta = index[p.isbn] || {};
    i += 1;
    const seller = SELLERS[i % SELLERS.length];
    const book = {
      id: db.nextId('book'),
      sellerId: seller.id,
      title: meta.title || p.isbn,
      author: meta.author || '',
      isbn: p.isbn,
      publisher: meta.publisher || '',
      edition: '',
      condition: p.condition,
      price: p.price,
      originalPrice: p.orig,
      courseCode: p.code,
      major: p.major,
      grade: p.grade,
      description: p.desc,
      categoryId: null,
      coverUrl: meta.coverUrl || '',
      imageUrls: meta.coverUrl ? [meta.coverUrl] : [],
      status: 'available',
      views: Math.floor(Math.random() * 40) + 3,
      createdAt: now(),
      updatedAt: now(),
    };
    db.insert('books', book);
    created.push(book.id);
  }
  return created;
}

function seedRequests() {
  const rows = [
    { title: '植物生理学（第8版）', publisher: '高等教育出版社', major: '植物科学', grade: '大二', budget: 30, note: '课件上要求这一版，其他版次也可，价格好谈。' },
    { title: '家畜环境卫生学', publisher: '中国农业出版社', major: '动物科学', grade: '大三', budget: 25, note: '下周开课要用，急收。' },
    { title: '大学英语视听说教程 第三册', publisher: '外语教学与研究出版社', major: '专业不限', grade: '大一', budget: 15, note: '配套光盘有的更好。' },
  ];
  for (const r of rows) {
    db.insert('requests', {
      id: db.nextId('request'),
      postUserId: SELLERS[0].id,
      title: r.title,
      author: '',
      courseCode: '',
      major: r.major,
      grade: r.grade,
      expectedPrice: r.budget,
      description: r.note,
      coverUrl: '/images/demo-request-cover.png',
      status: 'open',
      createdAt: now(),
      updatedAt: now(),
    });
  }
}

reset();
ensureSellers();
const ids = seedBooks();
seedRequests();

const count = db.get('books').length;
console.log(`样例数据已写入：${ids.length} 本书、3 条求购，当前书籍总数 ${count}`);
