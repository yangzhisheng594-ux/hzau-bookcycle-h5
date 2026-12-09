// SQLite 持久化数据层 —— 原 db.js（JSON 单文件）的原地升级。
// ────────────────────────────────────────────────────────────────
// 对外接口与语义 100% 对齐旧 JSON 版，业务代码（index.js / auth.js / emailCode.js / mailer.js）零改动：
//   · get(name)      返回**活数组引用**——业务代码就地改对象后调 persist() 生效
//   · insert()       unshift（最新在前），读取按 ord 列还原数组顺序
//   · nextId()       只改内存计数，随下一次 persist() 捎带落盘
//   · persist()      单事务整体重写（本规模 <1MB，毫秒级；换来与 JSON 版完全一致的「全量快照」语义）
//   · 记录结构可随意加字段——每表只有 (ord, id, data)，data 是 JSON 文本，永远没有加列迁移
// 存储文件：与旧 db.json 同目录、同主名（db.json -> db.sqlite）。
// 首次启动若发现旧 db.json 会自动一次性导入（json 原样保留，随时可回滚）。
// 驱动用 Node 内置 node:sqlite（22.13+/24 免旗标直用）——零第三方依赖，
// 托管沙箱无编译环境，better-sqlite3 这类原生模块在装依赖阶段就会被拒。
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

const COLLECTIONS = [
  'users', 'books', 'orders', 'cartItems', 'requests', 'verifications', 'banners', 'adminLogs', 'categories',
  'sessions', 'emailTokens', 'resetTokens', 'securityLogs', 'loginAttempts', 'notifications',
  'emailCodes', 'emailCodeLogs',
  'chats', 'chatMessages', 'contactViewLogs', 'adminContactLogs'
];

const SQLITE_FILE = config.dataFile.replace(/\.json$/i, '') + '.sqlite';

// ── 修改前自动备份 ────────────────────────────────────────────────────────────
// 与 JSON 版同策略：任何结构升级前先复制一份；备份目录在运行期数据目录下，
// 部署护栏会把整个 server/data 移出项目，备份不会被打包上传。
const BACKUP_DIR = path.join(
  path.dirname(SQLITE_FILE),
  'auto-backups',
  path.basename(SQLITE_FILE, '.sqlite')
);
const MAX_BACKUPS = 20;

let sqlDb = null;
let db = null;
const stmt = { del: {}, ins: {}, sel: {}, minOrd: {}, delOne: {}, kvGet: null, kvPut: null };

function now() { return new Date().toISOString(); }

function openDatabase() {
  fs.mkdirSync(path.dirname(SQLITE_FILE), { recursive: true });
  sqlDb = new DatabaseSync(SQLITE_FILE);
  // WAL：崩溃安全 + 读写不互斥（测试进程/管理员工具可同时只读打开）
  sqlDb.exec('PRAGMA journal_mode = WAL');
  sqlDb.exec('PRAGMA synchronous = NORMAL');
  sqlDb.exec('PRAGMA busy_timeout = 5000');
  // 每集合一张表：ord=数组下标（保序），id=冗余便于人肉排查，data=完整 JSON
  for (const name of COLLECTIONS) {
    sqlDb.exec(`CREATE TABLE IF NOT EXISTS "${name}" (
      ord  INTEGER PRIMARY KEY,
      id   TEXT,
      data TEXT NOT NULL
    )`);
    stmt.del[name] = sqlDb.prepare(`DELETE FROM "${name}"`);
    stmt.ins[name] = sqlDb.prepare(`INSERT INTO "${name}" (ord, id, data) VALUES (?, ?, ?)`);
    stmt.sel[name] = sqlDb.prepare(`SELECT data FROM "${name}" ORDER BY ord`);
    stmt.minOrd[name] = sqlDb.prepare(`SELECT MIN(ord) AS m FROM "${name}"`);
    stmt.delOne[name] = sqlDb.prepare(`DELETE FROM "${name}" WHERE id = ?`);
  }
  // meta / seq / settings 三个键值对象
  sqlDb.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  stmt.kvGet = sqlDb.prepare('SELECT value FROM kv WHERE key = ?');
  stmt.kvPut = sqlDb.prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  process.on('exit', () => { try { sqlDb.close(); } catch (_) { /* ignore */ } });
}

function kvRead(key, fallback) {
  const row = stmt.kvGet.get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch (_) { return fallback; }
}

function seed() {
  return {
    meta: { version: 3, createdAt: now(), engine: 'sqlite' },
    seq: {
      user: 1, book: 1, order: 1, cartItem: 1, request: 1, verification: 1, banner: 3, adminLog: 1, category: 5,
      session: 1, emailToken: 1, resetToken: 1, securityLog: 1, loginAttempt: 1, notification: 1, emailCode: 1,
      emailCodeLog: 1
    },
    users: [],
    books: [],
    orders: [],
    cartItems: [],
    requests: [],
    verifications: [],
    sessions: [],
    emailTokens: [],
    resetTokens: [],
    emailCodes: [],
    // 会话与隐私审计（v2 新增）
    chats: [],
    chatMessages: [],
    contactViewLogs: [],
    adminContactLogs: [],
    // 验证码接口审计：IP / UA / 邮箱 / 时间 / 结果 / 异常标记。
    // 同时充当「单日额度」的账本 —— 内存计数器一重启就清零，这里不会。
    emailCodeLogs: [],
    securityLogs: [],
    loginAttempts: [],
    notifications: [],
    banners: [
      {
        id: 1, title: '勤读力耕，立己达人', subtitle: '狮子山下 · 校内流转 · 书友相遇',
        imageUrl: '', linkUrl: '', sort: 1, enabled: true, createdAt: now(), updatedAt: now()
      },
      {
        id: 2, title: '教材循环，让知识继续流动', subtitle: '华农二手书循环计划',
        imageUrl: '', linkUrl: '', sort: 2, enabled: true, createdAt: now(), updatedAt: now()
      }
    ],
    adminLogs: [],
    categories: [
      { id: 1, name: '计算机科学' },
      { id: 2, name: '经济管理' },
      { id: 3, name: '文学艺术' },
      { id: 4, name: '语言学习' }
    ],
    // 键值配置（如 mail）：托管沙箱无法注入环境变量，运行期可改的配置一律落这里
    settings: {}
  };
}

// 一次性迁移：数据目录从「部署包内」搬到「部署包外」后，线上第一次启动要把旧库搬过去。
// 只复制、不删除 —— 包内那份留着兜底。（沿自 JSON 版，逻辑不变；搬完再由 importLegacyJson 转 sqlite）
function migrateFromPackage() {
  if (!config.outsidePackage) return;
  if (fs.existsSync(config.dataFile)) return;
  const legacy = config.packageDataFile;
  if (!fs.existsSync(legacy)) return;
  try {
    fs.mkdirSync(path.dirname(config.dataFile), { recursive: true });
    fs.copyFileSync(legacy, config.dataFile);
    console.log(`[db] 已把历史数据迁移到部署包外：${legacy} -> ${config.dataFile}`);
  } catch (e) {
    console.error('[db] 数据迁移失败（继续使用包内文件）：', e.message);
  }
}

// 旧 JSON 库 -> SQLite 的一次性导入。源文件原样保留：
// 想回滚 JSON 版，删掉 db.sqlite 重启即可重新导入。
function importLegacyJson() {
  try {
    if (!fs.existsSync(config.dataFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(config.dataFile, 'utf8'));
    if (parsed && Array.isArray(parsed.users)) return parsed;
  } catch (e) {
    console.error('[db] 旧 JSON 库无法解析，跳过导入：', e.message);
  }
  return null;
}

// 向前进化：老数据缺少新集合/字段时补齐，保证升级不丢数据（与 JSON 版逐条一致）
function migrate() {
  let dirty = false;
  for (const name of COLLECTIONS) {
    if (!Array.isArray(db[name])) { db[name] = []; dirty = true; }
  }
  db.seq = db.seq || {};
  for (const key of ['user', 'book', 'order', 'cartItem', 'request', 'verification', 'banner', 'adminLog', 'category', 'session', 'emailToken', 'resetToken', 'securityLog', 'loginAttempt', 'notification', 'emailCode', 'emailCodeLog']) {
    if (typeof db.seq[key] !== 'number') { db.seq[key] = 1; dirty = true; }
  }
  // settings 是键值对象（非数组集合），不能进 COLLECTIONS，否则会被强行改成数组
  if (!db.settings || typeof db.settings !== 'object' || Array.isArray(db.settings)) { db.settings = {}; dirty = true; }
  if (!db.meta || typeof db.meta !== 'object') { db.meta = { version: 3, createdAt: now() }; dirty = true; }
  // 风控/审计字段（新增字段一律可空/默认值，保证存量用户兼容）
  for (const user of db.users) {
    if (user.frozen === undefined) { user.frozen = false; dirty = true; }
    if (user.loginCount === undefined) { user.loginCount = 0; dirty = true; }
    if (user.lastLoginIp === undefined) { user.lastLoginIp = ''; dirty = true; }
    if (user.registerIp === undefined) { user.registerIp = ''; dirty = true; }
    if (user.restrictPublishUntil === undefined) { user.restrictPublishUntil = null; dirty = true; }
    if (user.restrictBuyUntil === undefined) { user.restrictBuyUntil = null; dirty = true; }
    if (user.blacklisted === undefined) { user.blacklisted = false; dirty = true; }
  }
  for (const user of db.users) {
    if (user.passwordHash === undefined) { user.passwordHash = ''; dirty = true; }
    if (user.email === undefined) { user.email = ''; dirty = true; }
    if (user.emailVerified === undefined) { user.emailVerified = false; dirty = true; }
    if (user.failedLogins === undefined) { user.failedLogins = 0; dirty = true; }
    if (user.lockedUntil === undefined) { user.lockedUntil = null; dirty = true; }
  }
  if (dirty) persist();
}

const persistTxn = (names) => {
  for (const name of names) {
    stmt.del[name].run();
    const arr = db[name];
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      stmt.ins[name].run(i, item && item.id !== undefined && item.id !== null ? String(item.id) : null, JSON.stringify(item));
    }
  }
  stmt.kvPut.run('meta', JSON.stringify(db.meta || {}));
  stmt.kvPut.run('seq', JSON.stringify(db.seq || {}));
  stmt.kvPut.run('settings', JSON.stringify(db.settings || {}));
};

// 手写事务包装（node:sqlite 没有 better-sqlite3 的 .transaction 语法糖）：
// 任何一步失败整体回滚，语义与旧 JSON 版「原子替换」一致。
// only 可限定只重写哪些集合：单条增删只动自己那张表，避免每次加购都重写全部 8000+ 条书籍。
function persist(only) {
  const names = Array.isArray(only) && only.length
    ? only.filter(name => COLLECTIONS.includes(name))
    : COLLECTIONS;
  if (!names.length) return;
  sqlDb.exec('BEGIN');
  try {
    persistTxn(names);
    sqlDb.exec('COMMIT');
  } catch (e) {
    try { sqlDb.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  }
}

function loadFromSqlite() {
  const out = {
    meta: kvRead('meta', null),
    seq: kvRead('seq', {}),
    settings: kvRead('settings', {})
  };
  for (const name of COLLECTIONS) {
    out[name] = stmt.sel[name].all().map(row => JSON.parse(row.data));
  }
  return out;
}

function autoBackup(reason = 'startup') {
  try {
    if (!fs.existsSync(SQLITE_FILE)) return null;
    sqlDb.exec('PRAGMA wal_checkpoint(TRUNCATE)'); // 先把 WAL 合并进主文件，保证拷走的是完整库
    const bytes = fs.statSync(SQLITE_FILE).size;
    if (!bytes) return null;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = path.join(BACKUP_DIR, `db-${stamp}-${reason}.sqlite`);
    fs.copyFileSync(SQLITE_FILE, target);
    pruneBackups();
    console.log(`[db] 已自动备份：${path.basename(target)}（${bytes} 字节）`);
    return target;
  } catch (e) {
    console.error('[db] 自动备份失败（不阻塞启动）：', e.message);
    return null;
  }
}

function pruneBackups() {
  try {
    const files = fs.readdirSync(BACKUP_DIR)
      .filter(f => f.startsWith('db-') && f.endsWith('.sqlite'))
      .sort();
    // 按名字排序即时间序（文件名是 ISO 时间戳），删掉最老的
    while (files.length > MAX_BACKUPS) {
      fs.unlinkSync(path.join(BACKUP_DIR, files.shift()));
    }
  } catch (_) { /* 清理失败不影响主流程 */ }
}

function load() {
  migrateFromPackage();
  try {
    openDatabase();
  } catch (e) {
    // 库文件损坏：留底后重建（随后走旧 JSON 导入或重新 seed），对齐 JSON 版「备份后重建」行为
    console.error('[db] SQLite 文件损坏，留底后重建：', e.message);
    const stamp = Date.now();
    for (const suffix of ['', '-wal', '-shm']) {
      const f = SQLITE_FILE + suffix;
      try { if (fs.existsSync(f)) fs.copyFileSync(f, f + '.broken-' + stamp); } catch (_) { /* ignore */ }
      try { fs.rmSync(f, { force: true }); } catch (_) { /* ignore */ }
    }
    openDatabase();
  }
  if (kvRead('meta', null) !== null) {
    // 已有 SQLite 库：先备份再 migrate（任何结构升级都不允许在没有退路的状态下改写数据）
    autoBackup('before-migrate');
    db = loadFromSqlite();
    migrate();
    return;
  }
  const legacy = importLegacyJson();
  if (legacy) {
    db = legacy;
    migrate();
    persist();
    console.log(`[db] 已从旧 JSON 库一次性导入 SQLite：${config.dataFile} -> ${SQLITE_FILE}（json 原样保留，可回滚）`);
    return;
  }
  db = seed();
  persist();
}

load();

module.exports = {
  get: name => db[name],
  collections: COLLECTIONS,
  now,
  persist,
  // 全量深拷贝快照：后台一键备份用。结构与旧 JSON 库完全一致（含 seq/settings/meta），
  // 还原方式：停服后把快照写为 db.json、删掉同目录 db.sqlite，再启动即自动导入。
  dump() { return JSON.parse(JSON.stringify(db)); },
  nextId(name) {
    const key = name.replace(/s$/, '');
    db.seq[key] = (db.seq[key] || 1);
    return db.seq[key]++;
  },
  findById(name, id) {
    return db[name].find(item => String(item.id) === String(id));
  },
  // 注意：只落盘自身集合。若同一次操作里还改动了别的集合（例如下单要改 books.status），
  // 调用方必须再显式 persist(['books'])，否则那部分改动只在内存里。
  //
  // 单条增删走行级写入。数组语义是「新元素在下标 0」，实现上给新行一个比现有最小 ord 更小的负数，
  // 这样既满足 ORDER BY ord 的顺序，又不用移动任何既有行 —— 发布一本书从重写 8000 行降到 1 行。
  // 下一次全量 persist 会按数组顺序重排成 0..n，两种 ord 并存不影响读取。
  insert(name, item) {
    db[name].unshift(item);
    const id = item && item.id !== undefined && item.id !== null ? String(item.id) : null;
    try {
      const row = stmt.minOrd[name].get();
      const nextOrd = row && row.m !== null && row.m !== undefined ? Number(row.m) - 1 : 0;
      stmt.ins[name].run(nextOrd, id, JSON.stringify(item));
      stmt.kvPut.run('seq', JSON.stringify(db.seq || {}));
    } catch (e) {
      persist([name]);
    }
    return item;
  },
  remove(name, id) {
    const arr = db[name];
    const index = arr.findIndex(item => String(item.id) === String(id));
    if (index < 0) return false;
    arr.splice(index, 1);
    try {
      stmt.delOne[name].run(String(id));
      stmt.kvPut.run('seq', JSON.stringify(db.seq || {}));
    } catch (e) {
      persist([name]);
    }
    return true;
  },
  // 键值配置读写（settings 集合）
  getSetting(key, fallback = null) {
    const value = db.settings ? db.settings[key] : undefined;
    return value === undefined ? fallback : value;
  },
  setSetting(key, value) {
    if (!db.settings) db.settings = {};
    db.settings[key] = value;
    persist();
    return value;
  },
  // 手动触发一次备份（后台「立即备份」按钮 / 危险操作前调用）
  autoBackup,
  listBackups() {
    try {
      return fs.readdirSync(BACKUP_DIR)
        .filter(f => f.startsWith('db-') && f.endsWith('.sqlite'))
        .sort().reverse()
        .map(f => {
          const stat = fs.statSync(path.join(BACKUP_DIR, f));
          return { name: f, bytes: stat.size, at: stat.mtime.toISOString() };
        });
    } catch (_) { return []; }
  },
  backupDir: BACKUP_DIR,
  // 真实落盘位置（管理后台「存储」页展示用；线上在部署包外）
  sqliteFile: SQLITE_FILE
};
