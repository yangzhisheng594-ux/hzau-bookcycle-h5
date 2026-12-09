/* 数据不丢失：运行期数据必须落在「部署包之外」，且部署包被覆盖后数据仍在 */
/* 存储已迁 SQLite：断言对象从 db.json 换成 db.sqlite（旧 db.json 仍作为一次性导入源保留） */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, '..', 'index.js');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? ' -> ' + extra : '')); }
};

const PORT = 8791;
const BASE = `http://127.0.0.1:${PORT}`;

function waitServer() {
  return new Promise(resolve => {
    let n = 0;
    const tick = async () => {
      try { const r = await fetch(BASE + '/api/banners'); if (r.status === 200) return resolve(true); } catch (_) { /* retry */ }
      if (++n > 60) return resolve(false);
      setTimeout(tick, 250);
    };
    tick();
  });
}

function startServer(env) {
  // 本套只验证「数据落在包外」，注册走旧路径即可（关掉验证码防护，避免人机校验挡路）
  return spawn(process.execPath, [SERVER], {
    env: { ...process.env, EMAIL_GUARD_DISABLED: '1', READ_RATE_PER_MIN: '1000000', SEARCH_RATE_PER_MIN: '1000000', ...env },
    stdio: 'ignore'
  });
}

// WAL 允许与服务进程并发读
function sqliteHasUser(file, email) {
  const sq = new DatabaseSync(file);
  const hit = sq.prepare('SELECT data FROM users').all().some(r => String(r.data).includes(email));
  sq.close();
  return hit;
}
function sqliteUserCount(file) {
  const sq = new DatabaseSync(file);
  const n = sq.prepare('SELECT COUNT(*) n FROM users').get().n;
  sq.close();
  return n;
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bookcycle-datadir-'));
  const dataDir = path.join(tmp, 'outside-data');   // 模拟「部署包之外」的目录
  const packageFile = path.join(__dirname, '..', 'data', 'db.json');

  console.log('== 1. 包外数据目录 ==');
  let child = startServer({ PORT: String(PORT), DATA_DIR: dataDir, SKIP_MAIL_VERIFY: '1', SKIP_AUTO_CLEANUP: '1' });
  ok('服务启动', await waitServer());

  const outsideFile = path.join(dataDir, 'db.sqlite');
  ok('数据文件落在包外目录', fs.existsSync(outsideFile), outsideFile);

  // 造一条数据：注册一个账号
  const suffix = String(Date.now()).slice(-6);
  const email = `dir${suffix}@hzau.edu.cn`;
  const reg = await fetch(BASE + '/api/auth/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'hzau2026ab', confirmPassword: 'hzau2026ab', nickName: '包外' + suffix })
  });
  const regJson = await reg.json();
  ok('注册成功', reg.status === 200 && regJson.success, JSON.stringify(regJson).slice(0, 200));

  ok('上传目录也在包外', fs.existsSync(path.join(dataDir, 'uploads')), path.join(dataDir, 'uploads'));
  ok('包外库里已有该账号', sqliteHasUser(outsideFile, email));

  child.kill();
  await new Promise(r => setTimeout(r, 400));

  console.log('== 2. 重新部署（包内库被换掉）后数据仍在 ==');
  // 模拟部署：把包内 data 目录整个换成一份"全新空库"，就像每次部署会用本地目录覆盖线上一样
  const pkgDir = path.join(__dirname, '..', 'data');
  const backup = path.join(tmp, 'package-data-backup');
  fs.cpSync(pkgDir, backup, { recursive: true });
  fs.rmSync(path.join(pkgDir, 'db.json'), { force: true });
  try { fs.writeFileSync(path.join(pkgDir, 'db.json'), JSON.stringify({ meta: { version: 0 }, seq: {}, users: [] })); } catch (_) { /* ignore */ }

  child = startServer({ PORT: String(PORT), DATA_DIR: dataDir, SKIP_MAIL_VERIFY: '1', SKIP_AUTO_CLEANUP: '1' });
  ok('服务再次启动', await waitServer());
  ok('重新部署后账号仍在（数据没被冲掉）', sqliteHasUser(outsideFile, email));
  ok('没有被包内的空库覆盖', sqliteUserCount(outsideFile) >= 1, String(sqliteUserCount(outsideFile)));

  child.kill();
  await new Promise(r => setTimeout(r, 300));

  console.log('== 3. 首次上线的一次性迁移（旧 JSON -> 包外 -> SQLite 导入） ==');
  const dataDir2 = path.join(tmp, 'outside-data-2');
  // 包内先放一份"历史库"，模拟线上还没搬过家的情况
  fs.writeFileSync(path.join(pkgDir, 'db.json'), JSON.stringify({
    meta: { version: 2 }, seq: { user: 9 }, users: [{ id: 9, email: 'legacy@hzau.edu.cn', nickName: '老用户' }]
  }));
  child = startServer({ PORT: String(PORT), DATA_DIR: dataDir2, SKIP_MAIL_VERIFY: '1', SKIP_AUTO_CLEANUP: '1' });
  ok('服务启动（迁移场景）', await waitServer());
  const migrated = path.join(dataDir2, 'db.sqlite');
  ok('历史库已被迁移到包外', fs.existsSync(migrated), migrated);
  ok('迁移后老用户还在', fs.existsSync(migrated) && sqliteHasUser(migrated, 'legacy@hzau.edu.cn'));
  child.kill();
  await new Promise(r => setTimeout(r, 300));

  // 还原现场
  try { fs.cpSync(backup, pkgDir, { recursive: true }); } catch (_) { /* ignore */ }
  if (fs.existsSync(packageFile)) fs.accessSync(packageFile);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* ignore */ }

  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('crash:', e); process.exit(1); });
