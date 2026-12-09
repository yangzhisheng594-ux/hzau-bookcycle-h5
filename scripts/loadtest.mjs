#!/usr/bin/env node
/**
 * 并发压测：按真实用户访问分布打混合流量，输出吞吐与延迟分位。
 *
 *   node scripts/loadtest.mjs --base http://127.0.0.1:8358 --concurrency 50 --duration 15 --mix read
 *   node scripts/loadtest.mjs --base http://127.0.0.1:8358 --concurrency 50 --duration 15 --mix write --token <jwt>
 *
 * 不引入压测框架：单进程 async 协程，每个协程跑自己的闭环，避免额外依赖。
 */
const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf('--' + k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const BASE = arg('base', 'http://127.0.0.1:8358');
const CONCURRENCY = Number(arg('concurrency', 50));
const DURATION = Number(arg('duration', 15));
const MIX = arg('mix', 'read');
const TOKEN = arg('token', '');
const LABEL = arg('label', `${MIX}-${CONCURRENCY}`);
const ONLY = arg('only', '');

const CONFIGS = {
  read: [
    { w: 10, name: '首页聚合', method: 'GET', path: () => '/api/books/homepage' },
    { w: 25, name: '列表分页', method: 'GET', path: () => `/api/books?page=${1 + Math.floor(Math.random() * 50)}&pageSize=20` },
    { w: 20, name: '关键词搜索', method: 'GET', path: () => `/api/books?searchKeyword=${encodeURIComponent(['微生物学', '高等数学', '动物', '英语', '植物', '化学', '经济', '计算机'][Math.floor(Math.random() * 8)])}&page=1&pageSize=20` },
    { w: 15, name: '专业年级筛', method: 'GET', path: () => `/api/books?major=${encodeURIComponent(['农学', '动物医学', '英语', '计算机科学与技术', '食品科学与工程'][Math.floor(Math.random() * 5)])}&grade=${encodeURIComponent(['大一', '大二', '大三', '硕士'][Math.floor(Math.random() * 4)])}&page=1&pageSize=20` },
    { w: 25, name: '书籍详情', method: 'GET', path: () => `/api/books/${1 + Math.floor(Math.random() * 3000)}` },
    { w: 5, name: 'ISBN 查书', method: 'GET', path: () => '/api/books/lookup?isbn=9787040184617' },
  ],
  write: [
    { w: 40, name: '列表分页', method: 'GET', path: () => `/api/books?page=${1 + Math.floor(Math.random() * 50)}&pageSize=20` },
    { w: 20, name: '书籍详情', method: 'GET', path: () => `/api/books/${1 + Math.floor(Math.random() * 3000)}` },
    { w: 15, name: '关键词搜索', method: 'GET', path: () => `/api/books?searchKeyword=${encodeURIComponent(['微生物学', '高等数学', '动物', '英语'][Math.floor(Math.random() * 4)])}&page=1&pageSize=20` },
    { w: 15, name: '加入购物车', method: 'POST', path: () => '/api/cart', body: () => ({ bookId: 1 + Math.floor(Math.random() * 3000) }), auth: true },
    { w: 10, name: '发布书籍', method: 'POST', path: () => '/api/books', body: () => ({
      title: `压测教材 ${Date.now() % 100000}`,
      condition: '八成新', price: 20, major: '农学', grade: '大二',
      imageUrls: ['/uploads/public/loadtest.jpg'],
    }), auth: true },
  ],
};

function pickWeighted(list) {
  const total = list.reduce((s, x) => s + x.w, 0);
  let r = Math.random() * total;
  for (const item of list) {
    r -= item.w;
    if (r <= 0) return item;
  }
  return list[list.length - 1];
}

const stats = { ok: 0, fail: 0, byStatus: {}, byEndpoint: {}, latencies: [], errors: {} };

async function once(cfg) {
  const item = pickWeighted(cfg);
  const url = BASE + item.path();
  const headers = { 'Content-Type': 'application/json' };
  if (item.auth && TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  const t0 = process.hrtime.bigint();
  let status = 0;
  try {
    const res = await fetch(url, {
      method: item.method,
      headers,
      body: item.body ? JSON.stringify(item.body()) : undefined,
    });
    status = res.status;
    await res.arrayBuffer(); // 读完响应体，避免只测到首字节
  } catch (e) {
    status = -1;
    stats.errors[e.message] = (stats.errors[e.message] || 0) + 1;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  stats.latencies.push(ms);
  stats.byStatus[status] = (stats.byStatus[status] || 0) + 1;
  const bucket = stats.byEndpoint[item.name] || (stats.byEndpoint[item.name] = { n: 0, sum: 0, max: 0, fail: 0 });
  bucket.n += 1;
  bucket.sum += ms;
  bucket.max = Math.max(bucket.max, ms);
  if (status >= 400 || status < 0) { stats.fail += 1; bucket.fail += 1; }
  else stats.ok += 1;
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
  return sorted[idx];
}

async function main() {
  let cfg = CONFIGS[MIX] || CONFIGS.read;
  if (ONLY) cfg = cfg.filter(x => ONLY.split(',').some(o => x.name.includes(o)));
  if (!cfg.length) throw new Error('--only 没有匹配到任何端点');
  const end = Date.now() + DURATION * 1000;
  let inflight = 0;

  const worker = async () => {
    while (Date.now() < end) {
      inflight += 1;
      await once(cfg);
      inflight -= 1;
    }
  };

  const started = Date.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const elapsed = (Date.now() - started) / 1000;

  const lat = stats.latencies.slice().sort((a, b) => a - b);
  const total = stats.ok + stats.fail;
  const rps = total / elapsed;
  const summary = {
    label: LABEL,
    mix: MIX,
    concurrency: CONCURRENCY,
    durationSec: Number(elapsed.toFixed(1)),
    totalRequests: total,
    ok: stats.ok,
    fail: stats.fail,
    errorRate: Number(((stats.fail / Math.max(1, total)) * 100).toFixed(2)),
    rps: Number(rps.toFixed(1)),
    latencyMs: {
      p50: Number(percentile(lat, 0.5).toFixed(1)),
      p90: Number(percentile(lat, 0.9).toFixed(1)),
      p95: Number(percentile(lat, 0.95).toFixed(1)),
      p99: Number(percentile(lat, 0.99).toFixed(1)),
      max: Number((lat[lat.length - 1] || 0).toFixed(1)),
    },
    byStatus: stats.byStatus,
    byEndpoint: Object.fromEntries(Object.entries(stats.byEndpoint).map(([k, v]) => [k, {
      n: v.n, avgMs: Number((v.sum / v.n).toFixed(1)), maxMs: Number(v.max.toFixed(1)), fail: v.fail,
    }])),
    errors: stats.errors,
  };

  console.log(JSON.stringify(summary, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
