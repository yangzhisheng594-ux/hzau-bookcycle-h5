#!/usr/bin/env node
/**
 * 创建测试账号：1 个老板账号 + 12 个普通用户。
 *
 *   node scripts/create-test-accounts.mjs            # 创建
 *   node scripts/create-test-accounts.mjs --dry       # 只看清单
 *
 * 直接写数据层：注册接口有 10 次/10 分钟的频率限制，批量建号会 429。
 * ⚠️ 执行前必须停掉后端进程——浏览量合并落盘会全量重写 users，把这里写的账号覆盖掉。
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const db = require(path.join(ROOT, 'server/db-sqlite.js'));
const security = require(path.join(ROOT, 'server/security.js'));

const DRY = process.argv.includes('--dry');
const now = () => new Date().toISOString();

const COMMON_PASSWORD = 'Hzau2026test';
const BOSS_PASSWORD = 'Boss2026test';

const ACCOUNTS = [
  { role: '老板', email: 'boss@hzau.test', nickName: '老板', password: BOSS_PASSWORD, grade: '大四', major: '农林经济管理' },
  { role: '普通用户', email: 'student01@hzau.test', nickName: '同学01', grade: '大一', major: '农学' },
  { role: '普通用户', email: 'student02@hzau.test', nickName: '同学02', grade: '大一', major: '植物保护' },
  { role: '普通用户', email: 'student03@hzau.test', nickName: '同学03', grade: '大二', major: '动物医学' },
  { role: '普通用户', email: 'student04@hzau.test', nickName: '同学04', grade: '大二', major: '动物科学' },
  { role: '普通用户', email: 'student05@hzau.test', nickName: '同学05', grade: '大三', major: '食品科学与工程' },
  { role: '普通用户', email: 'student06@hzau.test', nickName: '同学06', grade: '大三', major: '园艺' },
  { role: '普通用户', email: 'student07@hzau.test', nickName: '同学07', grade: '大四', major: '计算机科学与技术' },
  { role: '普通用户', email: 'student08@hzau.test', nickName: '同学08', grade: '大四', major: '经济学' },
  { role: '普通用户', email: 'student09@hzau.test', nickName: '同学09', grade: '硕士', major: '作物遗传育种' },
  { role: '普通用户', email: 'student10@hzau.test', nickName: '同学10', grade: '硕士', major: '植物病理学' },
  { role: '普通用户', email: 'student11@hzau.test', nickName: '同学11', grade: '博士', major: '农业资源与环境' },
  { role: '普通用户', email: 'student12@hzau.test', nickName: '同学12', grade: '大五', major: '动物医学' },
];

const users = db.get('users');
const created = [];
const updated = [];

for (const acc of ACCOUNTS) {
  const email = security.normalizeEmail(acc.email);
  const plain = acc.password || COMMON_PASSWORD;
  const existing = users.find(u => u.email === email);

  if (existing) {
    existing.passwordHash = security.hashPassword(plain);
    existing.nickName = acc.nickName;
    existing.grade = acc.grade;
    existing.major = acc.major;
    existing.verifyStatus = 'approved';
    existing.emailVerified = true;
    existing.failedLogins = 0;
    existing.lockedUntil = null;
    existing.updatedAt = now();
    updated.push(acc.email);
    continue;
  }

  users.unshift({
    id: db.nextId('user'),
    openid: `email-${email}`,
    email,
    emailVerified: true,
    passwordHash: security.hashPassword(plain),
    nickName: acc.nickName,
    avatarUrl: '/images/demo-avatar.png',
    major: acc.major,
    grade: acc.grade,
    verifyStatus: 'approved',
    rejectReason: '',
    proofImage: '',
    failedLogins: 0,
    lockedUntil: null,
    frozen: false,
    frozenReason: '',
    frozenAt: null,
    restrictPublishUntil: null,
    restrictBuyUntil: null,
    blacklisted: false,
    blacklistReason: '',
    creditScore: 100,
    violationCount: 0,
    registerIp: '127.0.0.1',
    lastLoginIp: '',
    loginCount: 0,
    lastFailedLoginAt: null,
    createdAt: now(),
    updatedAt: now(),
  });
  created.push(acc.email);
}

if (!DRY) db.persist(['users']);

console.log(DRY ? '（dry run，未写库）' : '已写入');
console.log(`  新建 ${created.length} 个，更新 ${updated.length} 个`);
console.log('');
console.log('邮箱'.padEnd(26) + '昵称'.padEnd(10) + '年级'.padEnd(6) + '密码');
for (const a of ACCOUNTS) {
  console.log(
    a.email.padEnd(26) +
    a.nickName.padEnd(8) +
    a.grade.padEnd(6) +
    (a.password || COMMON_PASSWORD)
  );
}
