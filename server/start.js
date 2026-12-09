// 启动器：数据层用 Node 内置 node:sqlite。
// Node 22.13+ / 24 已免旗标直用；万一落在更老的 22.x（或任何把 node:sqlite 藏在
// --experimental-sqlite 旗标后面的运行时），就以旗标重启本进程——stdio 透传、退出码转发，
// 托管平台怎么拉起（npm start）都能活。其余启动错误原样抛出，不掩盖。
function sqliteAvailable() {
  try { require('node:sqlite'); return true; } catch (_) { return false; }
}

if (sqliteAvailable()) {
  require('./index.js');
} else {
  const { spawn } = require('child_process');
  const child = spawn(
    process.execPath,
    ['--experimental-sqlite', require('path').join(__dirname, 'index.js'), ...process.argv.slice(2)],
    { stdio: 'inherit', env: process.env }
  );
  child.on('exit', code => process.exit(code === null ? 0 : code));
  child.on('error', err => { console.error('[start] 以 --experimental-sqlite 重启失败：', err.message); process.exit(1); });
}
