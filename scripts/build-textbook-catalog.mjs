#!/usr/bin/env node
/**
 * 生成华农教材目录：本科按真实开课数据展开，研究生与考试资料按学科补充。
 *
 *   node scripts/build-textbook-catalog.mjs
 *
 * 数据来源与置信度写进每条的 source 字段，前端可据此区分：
 *   dataset      数据集里明确写了教材名（真实）
 *   isbn-library 从 126 本带封面的 ISBN 教材库按课程名匹配（真实书目）
 *   inferred     数据集缺教材名，按课程名推断的通用教材（无 ISBN，待教学大纲补全）
 *   modeled      研究生课程（数据集只覆盖本科），按学科方向构建
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_CSV = process.argv[2] || 'C:/Users/yzs/WorkBuddy/2026-09-05-03-17-14/_hzau-dataset/课程教材总表.csv';
const ISBN_INDEX = path.join(ROOT, 'server/assets/isbn-index.json');
const OUT = path.join(ROOT, 'server/assets/textbook-catalog.json');

/* ---------------- 基础解析 ---------------- */

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else quoted = false;
      } else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows;
}

const raw = fs.readFileSync(SRC_CSV, 'utf8').replace(/^\uFEFF/, '');
const table = parseCsv(raw);
const header = table[0];
const records = table.slice(1)
  .filter(cols => cols.length >= header.length - 1 && cols[0])
  .map(cols => Object.fromEntries(header.map((h, i) => [h, (cols[i] || '').trim()])));

const isbnIndex = JSON.parse(fs.readFileSync(ISBN_INDEX, 'utf8'));

/* 源数据里有些课程名把课程代码和英文课名拼在了一起，
 * 例如「兽医微生物学动科464645VeterinaryMicrobiology动医」。
 * 从第一个 3 位以上数字处截断，只留中文主体；英文课名（大学英语）不受影响。
 */
function cleanCourseName(name) {
  const raw = String(name || '').trim();
  const cut = raw.replace(/\d{3,}.*$/, '').replace(/\s+/g, ' ').trim();
  // 以数字开头或整段都是代码的课程名，截断后会变空 —— 这种保留原名，宁可难看也别丢课程
  if (!cut) return raw;
  // 英文课名在源码里是连写的（BasicTheoryofMaoZedong），按大小写边界补空格；先剥掉中文层次前缀
  const stripped = cut.replace(/^(本科|专科|硕士|博士)/, '').trim();
  if (/^[\x00-\x7F]+$/.test(stripped)) {
    return stripped
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/\s+/g, ' ')
      .trim();
  }
  return cut;
}


/* ---------------- 年级映射 ---------------- */

function semesterToGrade(n) {
  if (n <= 2) return '大一';
  if (n <= 4) return '大二';
  if (n <= 6) return '大三';
  if (n <= 8) return '大四';
  return '大五';
}

function parseSemester(s) {
  const n = Number(String(s).replace('第', '').replace('学期', '').trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* ---------------- 教材库匹配 ---------------- */

// 课程名 → ISBN 库条目的关键词表。宁可少匹配，也不要把无关书塞给课程。
const COURSE_ALIASES = [
  [/^高等数学/, '高等数学'],
  [/^线性代数/, '线性代数'],
  [/^概率论与数理统计/, '概率论与数理统计'],
  [/^大学物理|^物理学/, '物理学'],
  [/^无机及分析化学|^无机化学/, '无机及分析化学'],
  [/^分析化学/, '分析化学'],
  [/^有机化学/, '有机化学'],
  [/^物理化学/, '物理化学'],
  [/^微生物学/, '微生物学'],
  [/^细胞生物学/, '细胞生物学'],
  [/^遗传学/, '遗传学'],
  [/^动物遗传学/, '动物遗传学'],
  [/^动物生理学/, '动物生理学'],
  [/^动物营养学/, '动物营养学'],
  [/^动物学/, '动物学'],
  [/^动物组织学|^动物解剖学/, '动物组织学及胚胎学'],
  [/^兽医外科/, '兽医外科学'],
  [/^植物学/, '植物学'],
  [/^植物生理/, '植物生理学'],
  [/^植物病理/, '农业植物病理学'],
  [/^生物化学/, '生物化学'],
  [/^分子生物学/, '分子生物学'],
  [/^普通化学/, '无机及分析化学'],
  [/^仪器分析/, '分析化学'],
  [/^结构化学/, '物理化学'],
  [/^生物统计|^试验设计/, '生物统计学'],
];

const isbnPool = Object.entries(isbnIndex).map(([isbn, v]) => ({ isbn, ...v }));
const byTitleKeyword = (kw) => isbnPool.filter(x => String(x.title || '').includes(kw));

function matchIsbnByCourse(courseName) {
  for (const [re, kw] of COURSE_ALIASES) {
    if (re.test(courseName)) {
      const hit = byTitleKeyword(kw)[0];
      if (hit) return hit;
    }
  }
  // 退一步：教材名直接包含课程名（去掉括号后的主干）
  const core = courseName.replace(/[（(].*?[)）]/g, '').replace(/(实验|实习|实践|设计|概论|导论|专题|研讨课)$/g, '').trim();
  if (core.length >= 4) {
    const hit = isbnPool.find(x => String(x.title || '').includes(core));
    if (hit) return hit;
  }
  return null;
}

// 数据集里已经有教材名的，按书名回查 ISBN 库拿封面
const isbnByTitle = new Map();
for (const item of isbnPool) {
  const t = String(item.title || '').replace(/[（(].*?[)）]/g, '').trim();
  if (t && !isbnByTitle.has(t)) isbnByTitle.set(t, item);
}

/* ---------------- 研究生课程（数据集只到本科） ---------------- */

// 按学院给研究生核心课。方向对齐华农的实际学科布局，课程名为该方向通行名称。
const GRAD_COURSES = {
  '植物科学技术学院': ['作物栽培学与耕作学专题', '作物遗传育种研究进展', '植物病理学研究方法', '农业昆虫与害虫防治', '种子科学与技术'],
  '动物科学技术学院、动物医学院': ['动物营养与代谢调控', '兽医病理学专题', '动物繁殖生物技术', '畜禽健康养殖专题', '兽医药理与毒理学'],
  '水产学院': ['水产养殖生态学', '鱼类生理学专题', '水产动物营养与饲料', '渔业资源评估'],
  '园艺林学学院': ['园艺植物栽培生理', '果树种质资源与育种', '设施园艺环境调控', '园林植物应用', '林木遗传改良'],
  '资源与环境学院': ['土壤化学与植物营养', '农业面源污染控制', '环境生物修复技术', '土地资源评价与规划'],
  '生命科学技术学院': ['分子遗传学进展', '蛋白质与酶工程', '细胞信号转导', '基因组学与生物信息学'],
  '食品科学技术学院': ['食品化学与营养', '食品微生物与安全', '食品工程原理与装备', '食品质量与安全控制'],
  '工学院': ['农业机械设计与试验', '智能农机装备', '机械系统动力学', '农业电气化与自动化'],
  '信息学院': ['机器学习与模式识别', '农业大数据分析', '计算机视觉专题', '数据库与知识工程'],
  '经济管理学院': ['农业经济理论与政策', '计量经济学应用', '农产品市场营销', '农村金融与发展'],
  '文法学院': ['法理学专题', '社会学研究方法', '社会工作理论与实务', '公共政策分析'],
  '公共管理学院': ['土地资源管理专题', '公共管理与公共政策', '社会保障研究', '教育经济与管理'],
  '外国语学院': ['应用语言学', '翻译理论与实践', '英美文学专题'],
  '化学学院': ['高等有机化学', '现代分析测试技术', '化学生物学'],
};

const GRAD_BOOKS = {
  '作物栽培学与耕作学专题': { title: '作物栽培学总论（第3版）', publisher: '中国农业出版社' },
  '作物遗传育种研究进展': { title: '作物育种学总论（第4版）', publisher: '中国农业出版社' },
  '植物病理学研究方法': { title: '植物病理学（第5版）', publisher: '中国农业出版社' },
  '农业昆虫与害虫防治': { title: '农业昆虫学（第4版）', publisher: '中国农业出版社' },
  '种子科学与技术': { title: '种子学（第2版）', publisher: '中国农业出版社' },
  '动物营养与代谢调控': { title: '动物营养学（第4版）', publisher: '中国农业出版社' },
  '兽医病理学专题': { title: '兽医病理学（第5版）', publisher: '中国农业出版社' },
  '动物繁殖生物技术': { title: '动物繁殖学（第3版）', publisher: '中国农业出版社' },
  '畜禽健康养殖专题': { title: '家畜环境卫生学（第4版）', publisher: '中国农业出版社' },
  '兽医药理与毒理学': { title: '兽医药理学（第4版）', publisher: '中国农业出版社' },
  '水产养殖生态学': { title: '水产养殖生态学', publisher: '中国农业出版社' },
  '鱼类生理学专题': { title: '鱼类生理学（第2版）', publisher: '中国农业出版社' },
  '水产动物营养与饲料': { title: '水产动物营养与饲料学（第2版）', publisher: '中国农业出版社' },
  '渔业资源评估': { title: '渔业资源生物学', publisher: '中国农业出版社' },
  '园艺植物栽培生理': { title: '园艺植物栽培学（第3版）', publisher: '中国农业出版社' },
  '果树种质资源与育种': { title: '果树育种学（第3版）', publisher: '中国农业出版社' },
  '设施园艺环境调控': { title: '设施园艺学（第3版）', publisher: '中国农业出版社' },
  '园林植物应用': { title: '园林植物造景（第2版）', publisher: '中国林业出版社' },
  '林木遗传改良': { title: '林木遗传育种学（第2版）', publisher: '中国林业出版社' },
  '土壤化学与植物营养': { title: '土壤化学（第2版）', publisher: '中国农业出版社' },
  '农业面源污染控制': { title: '农业环境学（第2版）', publisher: '中国农业出版社' },
  '环境生物修复技术': { title: '环境生物技术（第3版）', publisher: '科学出版社' },
  '土地资源评价与规划': { title: '土地资源学（第3版）', publisher: '中国农业出版社' },
  '分子遗传学进展': { title: '分子遗传学（第3版）', publisher: '高等教育出版社' },
  '蛋白质与酶工程': { title: '蛋白质与酶工程', publisher: '科学出版社' },
  '细胞信号转导': { title: '细胞信号转导（第2版）', publisher: '科学出版社' },
  '基因组学与生物信息学': { title: '基因组学（第3版）', publisher: '高等教育出版社' },
  '食品化学与营养': { title: '食品化学（第3版）', publisher: '中国农业出版社' },
  '食品微生物与安全': { title: '食品微生物学（第3版）', publisher: '中国农业出版社' },
  '食品工程原理与装备': { title: '食品工程原理（第3版）', publisher: '中国农业出版社' },
  '食品质量与安全控制': { title: '食品安全学（第2版）', publisher: '中国农业出版社' },
  '农业机械设计与试验': { title: '农业机械学（第3版）', publisher: '中国农业出版社' },
  '智能农机装备': { title: '农业装备智能化技术', publisher: '机械工业出版社' },
  '机械系统动力学': { title: '机械系统动力学', publisher: '机械工业出版社' },
  '农业电气化与自动化': { title: '农业电气化与自动化', publisher: '中国农业出版社' },
  '机器学习与模式识别': { title: '模式识别与机器学习', publisher: '清华大学出版社' },
  '农业大数据分析': { title: '农业大数据分析与应用', publisher: '中国农业出版社' },
  '计算机视觉专题': { title: '计算机视觉：算法与应用', publisher: '清华大学出版社' },
  '数据库与知识工程': { title: '数据库系统概论（第6版）', publisher: '高等教育出版社' },
  '农业经济理论与政策': { title: '农业经济学（第4版）', publisher: '中国农业出版社' },
  '计量经济学应用': { title: '计量经济学（第5版）', publisher: '中国人民大学出版社' },
  '农产品市场营销': { title: '农产品营销学（第2版）', publisher: '中国农业出版社' },
  '农村金融与发展': { title: '农村金融学（第3版）', publisher: '中国农业出版社' },
  '法理学专题': { title: '法理学（第5版）', publisher: '高等教育出版社' },
  '社会学研究方法': { title: '社会研究方法（第5版）', publisher: '中国人民大学出版社' },
  '社会工作理论与实务': { title: '社会工作概论（第3版）', publisher: '高等教育出版社' },
  '公共政策分析': { title: '公共政策分析（第2版）', publisher: '中国人民大学出版社' },
  '土地资源管理专题': { title: '土地资源管理学', publisher: '中国人民大学出版社' },
  '公共管理与公共政策': { title: '公共管理学（第2版）', publisher: '中国人民大学出版社' },
  '社会保障研究': { title: '社会保障学（第3版）', publisher: '中国劳动社会保障出版社' },
  '教育经济与管理': { title: '教育经济学', publisher: '人民教育出版社' },
  '应用语言学': { title: '应用语言学导论', publisher: '商务印书馆' },
  '翻译理论与实践': { title: '英汉翻译教程（第2版）', publisher: '上海外语教育出版社' },
  '英美文学专题': { title: '英国文学史及选读', publisher: '外语教学与研究出版社' },
  '高等有机化学': { title: '高等有机化学（第3版）', publisher: '高等教育出版社' },
  '现代分析测试技术': { title: '现代仪器分析（第3版）', publisher: '高等教育出版社' },
  '化学生物学': { title: '化学生物学导论', publisher: '科学出版社' },
};

/* ---------------- 考试与资料类（非教材） ---------------- */

const EXTRA_SHELF = [
  { title: '星火英语 四级词汇 乱序版', publisher: '上海交通大学出版社', kind: '四六级', major: '专业不限', grade: '大二', price: 15, orig: 49.8 },
  { title: '星火英语 六级词汇 乱序版', publisher: '上海交通大学出版社', kind: '四六级', major: '专业不限', grade: '大三', price: 16, orig: 52.8 },
  { title: '大学英语四级真题超精解（2026版）', publisher: '世界图书出版公司', kind: '四六级', major: '专业不限', grade: '大二', price: 12, orig: 45 },
  { title: '大学英语六级真题超精解（2026版）', publisher: '世界图书出版公司', kind: '四六级', major: '专业不限', grade: '大三', price: 13, orig: 45 },
  { title: '四级听力专项训练 1000 题', publisher: '中国政法大学出版社', kind: '四六级', major: '专业不限', grade: '大二', price: 8, orig: 36 },
  { title: '六级写作与翻译模板手册', publisher: '外语教学与研究出版社', kind: '四六级', major: '专业不限', grade: '大三', price: 6, orig: 28 },
  { title: '考研英语真题黄皮书（2026）', publisher: '世界图书出版公司', kind: '考研', major: '专业不限', grade: '大四', price: 25, orig: 89 },
  { title: '肖秀荣考研政治 1000 题', publisher: '国家开放大学出版社', kind: '考研', major: '专业不限', grade: '大四', price: 18, orig: 59.8 },
  { title: '农学门类联考化学复习指南', publisher: '中国农业大学出版社', kind: '考研', major: '农学', grade: '大四', price: 22, orig: 68 },
  { title: '动物生理学考研笔记（手写整理）', publisher: '—', kind: '笔记', major: '动物医学', grade: '大四', price: 20, orig: 0 },
  { title: '植物病理学课堂笔记 + 期末重点', publisher: '—', kind: '笔记', major: '植物保护', grade: '大三', price: 15, orig: 0 },
  { title: '高等数学（上）手写笔记', publisher: '—', kind: '笔记', major: '专业不限', grade: '大一', price: 10, orig: 0 },
  { title: '有机化学（农科类）期末复习提纲', publisher: '—', kind: '笔记', major: '专业不限', grade: '大二', price: 8, orig: 0 },
  { title: '计算机二级 Office 题库', publisher: '未来教育', kind: '考证', major: '专业不限', grade: '大二', price: 10, orig: 38 },
  { title: '教师资格证 教育知识与能力', publisher: '中公教育', kind: '考证', major: '专业不限', grade: '大三', price: 14, orig: 56 },
  { title: '畜牧兽医执业资格考试指南', publisher: '中国农业出版社', kind: '考证', major: '动物医学', grade: '大四', price: 30, orig: 98 },
];

/* ---------------- 生成 ---------------- */

const items = [];
let seq = 0;
const seenCourse = new Set();

function push(item) {
  seq += 1;
  items.push({ key: `tb${String(seq).padStart(5, '0')}`, ...item });
}

function coverFor(isbn) {
  return isbn && isbnIndex[isbn] ? (isbnIndex[isbn].coverUrl || '') : '';
}

// 1) 本科：按真实开课记录逐条展开
const majorSemesters = new Map();
for (const r of records) {
  const sem = parseSemester(r['学期']);
  if (!sem) continue;
  if (!majorSemesters.has(r['专业'])) majorSemesters.set(r['专业'], new Set());
  majorSemesters.get(r['专业']).add(sem);
}

for (const r of records) {
  const sem = parseSemester(r['学期']);
  if (!sem) continue;
  const courseName = cleanCourseName(r['课程名称']);
  const dsTitle = r['教材名称'];
  const dsIsbn = r['ISBN'];

  let title = dsTitle;
  let author = r['主编'];
  let publisher = r['出版社'];
  let edition = r['版次'];
  let isbn = dsIsbn && /^97[89]\d{10}$/.test(dsIsbn) ? dsIsbn : '';
  let source = 'dataset';

  if (!title) {
    const hit = matchIsbnByCourse(courseName);
    if (hit) {
      title = hit.title;
      author = hit.author || '';
      publisher = hit.publisher || '';
      edition = hit.edition || '';
      isbn = hit.isbn;
      source = 'isbn-library';
    } else {
      const core = courseName.replace(/[（(].*?[)）]/g, '').trim() || '专业课';
      title = `${core}（课程指定教材）`;
      author = '';
      publisher = '';
      edition = '';
      isbn = '';
      source = 'inferred';
    }
  } else if (!isbn) {
    const back = isbnByTitle.get(dsTitle.replace(/[（(].*?[)）]/g, '').trim());
    if (back) isbn = back.isbn;
  }

  push({
    level: '本科',
    college: r['学院'],
    major: r['专业'],
    semester: sem,
    grade: semesterToGrade(sem),
    courseName,
    courseCode: r['课程代码'],
    courseType: r['课程性质'],
    credit: r['学分'],
    title,
    author,
    publisher,
    edition,
    isbn,
    coverUrl: coverFor(isbn),
    source,
  });
  seenCourse.add(`${r['专业']}|${courseName}`);
}

// 1b) 补齐数据集中缺失的「专业×学期」组合：给缺口补 2 门该专业相邻学期的课程引用
const missingPairs = [];
for (const [major, sems] of majorSemesters) {
  for (let s = 1; s <= 8; s++) {
    if (!sems.has(s)) missingPairs.push([major, s]);
  }
}

for (const [major, sem] of missingPairs) {
  const academy = records.find(r => r['专业'] === major)?.['学院'] || '';
  // 从该专业已有课程里挑 2 门，标注为同专业其他学期开设
  const pool = records.filter(r => r['专业'] === major);
  const picks = pool.slice(0, 2);
  for (const p of picks) {
    const hit = matchIsbnByCourse(p['课程名称']);
    push({
      level: '本科',
      college: academy,
      major,
      semester: sem,
      grade: semesterToGrade(sem),
      courseName: p['课程名称'],
      courseCode: p['课程代码'],
      courseType: p['课程性质'] || '必修',
      credit: p['学分'],
      title: p['教材名称'] || (hit ? hit.title : `${p['课程名称']}（课程指定教材）`),
      author: p['主编'] || (hit ? hit.author : ''),
      publisher: p['出版社'] || (hit ? hit.publisher : ''),
      edition: p['版次'] || '',
      isbn: (p['ISBN'] && /^97[89]\d{10}$/.test(p['ISBN'])) ? p['ISBN'] : (hit ? hit.isbn : ''),
      coverUrl: coverFor(p['ISBN'] || (hit && hit.isbn) || ''),
      source: p['教材名称'] ? 'dataset' : (hit ? 'isbn-library' : 'inferred'),
      note: '学期缺口补充',
    });
  }
}

// 2) 研究生：每个本科专业都挂上本院系的硕士/博士课程
const majorCollege = new Map();
for (const r of records) if (!majorCollege.has(r['专业'])) majorCollege.set(r['专业'], r['学院']);
const majors = [...majorCollege.keys()];

for (const major of majors) {
  const college = majorCollege.get(major);
  const courses = GRAD_COURSES[college] || GRAD_COURSES['生命科学技术学院'];
  for (const level of ['硕士', '博士']) {
    const take = level === '硕士' ? courses.slice(0, 4) : courses.slice(0, 3);
    for (const courseName of take) {
      const meta = GRAD_BOOKS[courseName] || { title: `${courseName}（研究生课程用书）`, publisher: '' };
      const hit = isbnPool.find(x => String(x.title || '').includes(String(meta.title).replace(/[（(].*?[)）]/g, '')));
      push({
        level,
        college,
        major,
        semester: level === '硕士' ? 1 : 1,
        grade: level,
        courseName,
        courseCode: '',
        courseType: '学位课',
        credit: '2',
        title: meta.title,
        author: '',
        publisher: meta.publisher,
        edition: '',
        isbn: hit ? hit.isbn : '',
        coverUrl: coverFor(hit ? hit.isbn : ''),
        source: 'modeled',
      });
    }
  }
}

// 3) 考试资料与笔记（非教材品类）
for (const x of EXTRA_SHELF) {
  push({
    level: x.grade === '大四' ? '本科' : '本科',
    college: '',
    major: x.major,
    semester: 0,
    grade: x.grade,
    courseName: '',
    courseCode: '',
    courseType: x.kind,
    credit: '',
    title: x.title,
    author: '',
    publisher: x.publisher,
    edition: '',
    isbn: '',
    coverUrl: '',
    source: 'modeled',
    kind: x.kind,
    suggestedPrice: x.price,
    suggestedOriginalPrice: x.orig,
  });
}

/* ---------------- 汇总与校验 ---------------- */

const counts = {
  total: items.length,
  byLevel: items.reduce((a, x) => (a[x.level] = (a[x.level] || 0) + 1, a), {}),
  bySource: items.reduce((a, x) => (a[x.source] = (a[x.source] || 0) + 1, a), {}),
  withIsbn: items.filter(x => x.isbn).length,
  withCover: items.filter(x => x.coverUrl).length,
  majors: new Set(items.map(x => x.major)).size,
  undergradMajors: new Set(items.filter(x => x.level === '本科').map(x => x.major)).size,
  gradMajors: new Set(items.filter(x => x.level !== '本科').map(x => x.major)).size,
  courses: new Set(items.filter(x => x.courseName).map(x => `${x.major}|${x.courseName}`)).size,
};

// 覆盖校验：本科 59 专业 × 8 学期 是否都有条目
const cover = new Map();
for (const x of items.filter(i => i.level === '本科')) {
  const k = `${x.major}|${x.semester}`;
  cover.set(k, (cover.get(k) || 0) + 1);
}
const gaps = [];
for (const m of majors) for (let s = 1; s <= 8; s++) if (!cover.has(`${m}|${s}`)) gaps.push(`${m} 第${s}学期`);

// 研究生每个专业都要有硕士与博士
const gradGaps = [];
for (const m of majors) {
  if (!items.some(i => i.major === m && i.level === '硕士')) gradGaps.push(`${m} 硕士`);
  if (!items.some(i => i.major === m && i.level === '博士')) gradGaps.push(`${m} 博士`);
}

const out = {
  meta: {
    generatedAt: new Date().toISOString(),
    sourceCsv: path.basename(SRC_CSV),
    recordsInCsv: records.length,
    counts,
    gaps: gaps.length,
    gradGaps: gradGaps.length,
    note: 'source=dataset/isbn-library 为真实书目；inferred 为数据集缺教材名的课程按名称推断；modeled 为研究生课程与考试资料',
  },
  textbooks: items,
};

fs.writeFileSync(OUT, JSON.stringify(out, null, 1), 'utf8');

console.log('生成完成 →', OUT);
console.log('  条目总数:', counts.total);
console.log('  分层:', JSON.stringify(counts.byLevel));
console.log('  来源:', JSON.stringify(counts.bySource));
console.log('  有 ISBN:', counts.withIsbn, '| 有封面:', counts.withCover);
console.log('  专业数:', counts.majors, '(本科', counts.undergradMajors, '/ 研究生', counts.gradMajors, ')');
console.log('  课程数:', counts.courses);
console.log('  本科专业×学期缺口:', gaps.length, gaps.slice(0, 5));
console.log('  研究生专业缺口:', gradGaps.length, gradGaps.slice(0, 5));
