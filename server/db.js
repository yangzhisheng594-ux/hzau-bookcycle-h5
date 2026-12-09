// 数据层已迁移到 SQLite，实现见 db-sqlite.js（接口与语义和旧 JSON 版完全一致）。
// 本文件只是转发壳：4 个消费方（index.js / auth.js / emailCode.js / mailer.js）的 require('./db') 无需改动。
// 旧 JSON 实现已并入 git 历史；回滚方式：恢复本文件旧版即可——数据会经 db.json 自动重新导入（见 db-sqlite.js 头部）。
module.exports = require('./db-sqlite');
