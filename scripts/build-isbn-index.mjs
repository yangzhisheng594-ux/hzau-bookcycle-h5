// 从 _hzau-dataset 生成 ISBN 索引 + 复制封面
// 用法: node scripts/build-isbn-index.mjs --source ../../_hzau-dataset --out ./assets
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const getArg = (k, d) => {
  const i = args.indexOf(k);
  return i >= 0 && args[i + 1] ? args[i + 1] : d;
};

const SOURCE = path.resolve(getArg('--source', '../../_hzau-dataset'));
const OUT = path.resolve(getArg('--out', './assets'));
const COVER_OUT = path.join(OUT, 'isbn-covers');

fs.mkdirSync(COVER_OUT, { recursive: true });

// ---- 读取课程表里的作者/出版社 ----
function parseCsv(file) {
  const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/).filter(Boolean);
  if (!lines.length) return [];
  const header = lines[0].split(',');
  return lines.slice(1).map(line => {
    // 简单 CSV 解析（字段里没有换行；有引号包裹的逗号做兼容）
    const cells = [];
    let cur = '', inQuote = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '"') { inQuote = !inQuote; continue; }
      if (c === ',' && !inQuote) { cells.push(cur); cur = ''; continue; }
      cur += c;
    }
    cells.push(cur);
    const row = {};
    header.forEach((h, i) => { row[h.trim()] = (cells[i] || '').trim(); });
    return row;
  });
}

const metaByTitle = new Map();
for (const file of ['课程教材总表.csv', 'metadata.csv']) {
  const p = path.join(SOURCE, file);
  if (!fs.existsSync(p)) continue;
  for (const r of parseCsv(p)) {
    const title = (r['教材名称'] || '').trim();
    if (!title) continue;
    if (!metaByTitle.has(title)) {
      metaByTitle.set(title, {
        author: (r['主编'] || '').trim(),
        publisher: (r['出版社'] || '').trim(),
        edition: (r['版次'] || '').trim()
      });
    }
  }
}

function norm(s) {
  return String(s || '')
    .replace(/\s+/g, '')
    .replace(/[（(]/g, '(').replace(/[）)]/g, ')')
    .replace(/：/g, ':')
    .toLowerCase();
}
function stripEdition(s) {
  return s.replace(/\(第[0-9一二三四五六七八九十]+版\)/g, '').replace(/\(20\d{2}年版?\)/g, '');
}

// 标题 → 元信息
const normMeta = new Map();
for (const [title, meta] of metaByTitle) {
  normMeta.set(norm(title), meta);
  normMeta.set(stripEdition(norm(title)), meta);
}

function findMeta(title) {
  const n = norm(title);
  if (normMeta.has(n)) return normMeta.get(n);
  const s = stripEdition(n);
  if (normMeta.has(s)) return normMeta.get(s);
  // 前缀匹配（至少 4 字）
  for (const [k, v] of normMeta) {
    if (k.length >= 4 && (k.startsWith(s) || s.startsWith(k))) return v;
  }
  // 包含匹配（至少 4 字）
  for (const [k, v] of normMeta) {
    if (k.length >= 5 && (k.includes(s) || s.includes(k))) return v;
  }
  return null;
}

// ---- 遍历封面 ----
const files = fs.readdirSync(path.join(SOURCE, 'covers'));
const index = {};
let matched = 0, copied = 0;

for (const f of files) {
  const m = f.match(/^(\d{13})_(.+)\.(jpg|jpeg|png|webp)$/i);
  if (!m) continue;
  const isbn = m[1];
  const title = m[2];
  const ext = m[3].toLowerCase() === 'jpeg' ? 'jpg' : m[3].toLowerCase();

  const meta = findMeta(title);
  if (meta) matched++;

  // 复制封面，统一命名 {isbn}.{ext}
  const destName = `${isbn}.${ext}`;
  const srcPath = path.join(SOURCE, 'covers', f);
  const destPath = path.join(COVER_OUT, destName);
  fs.copyFileSync(srcPath, destPath);
  copied++;

  index[isbn] = {
    isbn,
    title,
    author: meta ? meta.author : '',
    publisher: meta ? meta.publisher : '',
    edition: meta ? meta.edition : '',
    coverUrl: `/assets/isbn-covers/${destName}`,
    source: 'hzau-dataset'
  };
}

fs.writeFileSync(path.join(OUT, 'isbn-index.json'), JSON.stringify(index, null, 2), 'utf8');

console.log('封面文件:', files.length);
console.log('ISBN 条目:', Object.keys(index).length);
console.log('匹配到作者/出版社:', matched);
console.log('复制封面:', copied);
console.log('输出:', path.join(OUT, 'isbn-index.json'), '+', COVER_OUT);
