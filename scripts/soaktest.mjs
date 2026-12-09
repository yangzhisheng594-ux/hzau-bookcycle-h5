#!/usr/bin/env node
/**
 * 长稳压测：按设定 QPS 持续打混合流量，每分钟采样一次写 CSV。
 *
 *   node scripts/soaktest.mjs --base http://127.0.0.1:8358 --qps 50 --hours 24 --token <JWT>
 *
 * 关注的是「跑久了会不会坏」，不是峰值：
 *   · 内存是否单调上涨（泄漏）
 *   · P95 是否随运行时间漂移（数据增长导致的退化）
 *   · SQLite 文件是否异常膨胀
 *   · 错误率是否持续出现
 *
 * 输出：_perf/soak/soak-<开始时间>.csv，每分钟一行；控制台同步打印一行。
 * 中途被杀可直接重跑，新文件从头计时。
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const BASE = arg('base', 'http://127.0.0.1:8358');
const QPS = Number(arg('qps', 50));
const HOURS = Number(arg('hours', 24));
const TOKEN = arg('token', '');
const OUT_DIR = arg('out', 'C:/Users/yzs/WorkBuddy/2026-09-05-03-17-14/_perf/soak');
const DB_FILE = arg('dbfile', 'C:/Users/yzs/WorkBuddy/2026-09-05-03-17-14/_perf/db.sqlite');

const DURATION_MS = HOURS * 3600 * 1000;
const startedAt = new Date();
const stamp = startedAt.toISOString().replace(/[:.]/g, '-').slice(0, 19);
fs.mkdirSync(OUT_DIR, { recursive: true });
const CSV = path.join(OUT_DIR, `soak-${stamp}.csv`);
const CTRL = path.join(OUT_DIR, 'control.json');

const READ_PATHS = [
  () => '/api/books/homepage',
  () => '/api/books/homepage',
  () => `/api/books?page=${1 + Math.floor(Math.random() * 60)}&pageSize=20`,
  () => `/api/books?page=${1 + Math.floor(Math.random() * 60)}&pageSize=20`,
  () => `/api/books?searchKeyword=${encodeURIComponent(['微生物学', '高等数学', '动物', '英语', '植物', '化学', '经济', '计算机', '土壤', '园艺'][Math.floor(Math.random() * 10)])}&page=1&pageSize=20`,
  () => `/api/books?major=${encodeURIComponent(['农学', '动物医学', '英语', '计算机科学与技术', '食品科学与工程', '园艺'][Math.floor(Math.random() * 6)])}&grade=${encodeURIComponent(['大一', '大二', '大三', '硕士', '博士'][Math.floor(Math.random() * 5)])}&page=1&pageSize=20`,
  () => `/api/books/${1 + Math.floor(Math.random() * 8000)}`,
  () => `/api/books/${1 + Math.floor(Math.random() * 8000)}`,
  () => '/api/books/lookup?isbn=9787040184617',
  () => '/api/books/lookup?isbn=9787030244499',
];

const stats = {
  requests: 0, errors: 0, statuses: {},
  latency: [],                 // 当前分钟窗口
  byMinute: [],
  errorSamples: {},
};

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

async function probeHealth() {
  try {
    const res = await fetch(BASE + '/api/health');
    const j = await res.json();
    return j.data || {};
  } catch { return {}; }
}

async function oneRequest(seq) {
  const t0 = process.hrtime.bigint();
  let status = 0;
  let stage = '';
  try {
    // 每 200 个请求里有 1 个走写链路：加购后立刻删除，净增为 0，但覆盖了写锁路径
    if (TOKEN && seq % 200 === 0) {
      stage = 'cart-add';
      const bookId = 1 + Math.floor(Math.random() * 8000);
      const add = await fetch(BASE + '/api/cart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ bookId }),
      });
      status = add.status;
      await add.arrayBuffer();

      // 加购不返回 id，得先读购物车再清空；否则 24 小时下来购物车会堆到几十万条
      stage = 'cart-list';
      const list = await fetch(BASE + '/api/cart', { headers: { Authorization: `Bearer ${TOKEN}` } });
      const items = await list.json().catch(() => ({}));
      const ids = (items?.data || []).map(x => x.cartItemId).filter(Boolean);
      if (ids.length) {
        stage = 'cart-del';
        const del = await fetch(BASE + '/api/cart/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ cartItemIds: ids }),
        });
        status = del.status;
        await del.arrayBuffer();
      }
    } else {
      const url = BASE + READ_PATHS[Math.floor(Math.random() * READ_PATHS.length)]();
      const res = await fetch(url);
      status = res.status;
      await res.arrayBuffer();
    }
  } catch (e) {
    status = -1;
    const key = stage ? `${stage}: ${e.message}` : e.message;
    stats.errorSamples[key] = (stats.errorSamples[key] || 0) + 1;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  stats.requests += 1;
  stats.statuses[status] = (stats.statuses[status] || 0) + 1;
  stats.latency.push(ms);
  if (status >= 400 || status < 0) stats.errors += 1;
}

function dbSizeMb() {
  try { return Number((fs.statSync(DB_FILE).size / 1048576).toFixed(2)); } catch { return 0; }
}

async function sampleMinute(minuteIndex) {
  const health = await probeHealth();
  const lat = stats.latency;
  const row = {
    minute: minuteIndex,
    at: new Date().toISOString(),
    requests: lat.length,
    rps: Number((lat.length / 60).toFixed(1)),
    p50: Number(pct(lat, 0.5).toFixed(1)),
    p95: Number(pct(lat, 0.95).toFixed(1)),
    p99: Number(pct(lat, 0.99).toFixed(1)),
    max: Number((lat.length ? Math.max(...lat) : 0).toFixed(1)),
    errors: stats.errors,
    rssMb: health.rssMb ?? '',
    heapMb: health.heapUsedMb ?? '',
    uptimeSec: health.uptimeSec ?? '',
    books: health.counts?.books ?? '',
    cart: health.counts?.cartItems ?? '',
    dbMb: dbSizeMb(),
  };
  stats.latency = [];
  stats.byMinute.push(row);

  const header = 'minute,at,requests,rps,p50,p95,p99,max,errors,rssMb,heapMb,uptimeSec,books,cart,dbMb';
  const line = [row.minute, row.at, row.requests, row.rps, row.p50, row.p95, row.p99, row.max, row.errors,
    row.rssMb, row.heapMb, row.uptimeSec, row.books, row.cart, row.dbMb].join(',');
  if (!fs.existsSync(CSV)) fs.writeFileSync(CSV, header + '\n', 'utf8');
  fs.appendFileSync(CSV, line + '\n', 'utf8');

  console.log(`[${row.at.slice(11, 19)}] 第 ${row.minute} 分钟  RPS ${row.rps}  P50 ${row.p50}  P95 ${row.p95}  P99 ${row.p99}  ` +
    `错误 ${row.errors}  RSS ${row.rssMb}MB  heap ${row.heapMb}MB  书 ${row.books}  库 ${row.dbMb}MB`);
}

async function main() {
  console.log(`长稳压测开始  ${startedAt.toLocaleString('zh-CN')}`);
  console.log(`  目标 ${QPS} QPS × ${HOURS} 小时；输出 ${CSV}`);
  console.log('');

  const stopAt = Date.now() + DURATION_MS;
  let seq = 0;
  let minuteIndex = 0;

  // 令牌桶：把每秒额度拆成 10ms 粒度均匀发放，避免瞬间突发
  const tick = 10;
  const tokensPerTick = (QPS * tick) / 1000;
  let tokens = 0;
  let lastTick = Date.now();

  const sampler = setInterval(() => {
    sampleMinute(minuteIndex++).catch(e => console.error('采样失败:', e.message));
  }, 60000);

  const workers = Array.from({ length: Math.max(4, Math.ceil(QPS / 10)) }, async () => {
    while (Date.now() < stopAt) {
      const now = Date.now();
      tokens += ((now - lastTick) / tick) * tokensPerTick;
      lastTick = now;
      if (tokens > QPS) tokens = QPS; // 上限，防止暂停后一次性爆发
      if (tokens < 1) {
        await new Promise(r => setTimeout(r, tick));
        continue;
      }
      tokens -= 1;
      seq += 1;
      await oneRequest(seq);
    }
  });

  const guard = setInterval(() => {
    fs.writeFileSync(CTRL, JSON.stringify({
      startedAt: startedAt.toISOString(),
      stopAt: new Date(stopAt).toISOString(),
      minutesDone: minuteIndex,
      requests: stats.requests,
      errors: stats.errors,
      csv: CSV,
    }), 'utf8');
  }, 30000);

  await Promise.all(workers);
  clearInterval(sampler);
  clearInterval(guard);
  await sampleMinute(minuteIndex);

  const rows = stats.byMinute;
  const first = rows[0] || {};
  const last = rows[rows.length - 1] || {};
  const avg = k => Number((rows.reduce((s, r) => s + Number(r[k] || 0), 0) / Math.max(1, rows.length)).toFixed(1));

  const summary = {
    start: startedAt.toISOString(),
    end: new Date().toISOString(),
    hours: HOURS,
    targetQps: QPS,
    totalRequests: stats.requests,
    totalErrors: stats.errors,
    errorRatePct: Number(((stats.errors / Math.max(1, stats.requests)) * 100).toFixed(3)),
    statuses: stats.statuses,
    errorSamples: stats.errorSamples,
    avgRps: avg('rps'),
    avgP50: avg('p50'),
    avgP95: avg('p95'),
    avgP99: avg('p99'),
    rss: { first: first.rssMb, last: last.rssMb, growthMb: Number(((last.rssMb || 0) - (first.rssMb || 0)).toFixed(1)) },
    dbMb: { first: first.dbMb, last: last.dbMb },
    books: { first: first.books, last: last.books },
    csv: CSV,
  };

  const sumFile = path.join(OUT_DIR, `summary-${stamp}.json`);
  fs.writeFileSync(sumFile, JSON.stringify(summary, null, 2), 'utf8');
  console.log('\n=== 汇总 ===');
  console.log(JSON.stringify(summary, null, 2));
}

main().catch(e => { console.error('压测异常退出:', e); process.exit(1); });
