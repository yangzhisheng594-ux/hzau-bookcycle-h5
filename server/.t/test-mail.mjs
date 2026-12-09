/* 邮件模块验收：配置读写 / 凭据不泄露 / 未配置降级 / 测试发信错误回传 / 门槛条件生效
 *
 * 覆盖的「坑」：
 *  1) nodemailer 未安装 → require 抛错 → 永久静默降级（已在 dependencies 中，本测试确保可加载）
 *  2) 只认环境变量 → 托管沙箱无法注入 → 永远配不上（本测试验证后台配置可立即生效）
 *  3) 邮件不可用时邮箱验证仍硬卡 → 全员锁死（本测试验证门槛只在邮件可用时生效）
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = 8798;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_FILE = path.join(__dirname, '..', 'data', 'test-mail.json');
const wipeDataFiles = () => { for (const f of [DATA_FILE, DATA_FILE.replace(/\.json$/, '.sqlite'), DATA_FILE.replace(/\.json$/, '.sqlite-wal'), DATA_FILE.replace(/\.json$/, '.sqlite-shm')]) fs.rmSync(f, { force: true }); };
// 邮件配置有「部署包文件」层，测试必须指向临时文件，否则会污染 server/mail-config.json
const MAIL_CONFIG_FILE = path.join(__dirname, '..', 'data', 'test-mail-config.json');
const ADMIN_PASSWORD = 'mail-test-pw';
let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log('  [PASS] ' + name); }
  else { fail++; console.log('  [FAIL] ' + name + (extra ? ' -> ' + extra : '')); }
};

async function req(method, url, { body, token } = {}) {
  const sep = url.includes('?') ? '&' : '?';
  const res = await fetch(BASE + url + (token ? sep + 'token=' + encodeURIComponent(token) : ''), {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* ignore */ }
  return { status: res.status, data };
}

async function waitServer() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(BASE + '/api/banners'); if (r.status === 200) return true; } catch (e) { /* retry */ }
    await new Promise(r => setTimeout(r, 250));
  }
  return false;
}

async function main() {
  wipeDataFiles();
  if (fs.existsSync(MAIL_CONFIG_FILE)) fs.rmSync(MAIL_CONFIG_FILE); // 保证「未配置」基线干净
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: {
      ...process.env, PORT: String(PORT), DATA_FILE, MAIL_CONFIG_FILE, ADMIN_PASSWORD,
      LOGIN_IP_LIMIT: '10000', LOGIN_ACCOUNT_LIMIT: '10000', LOGIN_DIVERSITY_ACCOUNTS: '10000', EMAIL_GUARD_DISABLED: '1', READ_RATE_PER_MIN: '1000000', SEARCH_RATE_PER_MIN: '1000000'
    },
    stdio: 'ignore'
  });
  const up = await waitServer();
  if (!up) { console.log('server failed to start'); process.exit(1); }

  const suffix = String(Date.now()).slice(-6);
  const email = `mail${suffix}@hzau.edu.cn`;
  const pwd = 'hzau2026ab';

  const al = await req('POST', '/api/auth/admin/login', { body: { password: ADMIN_PASSWORD } });
  const admin = al.data && al.data.token;
  ok('管理员登录成功', Boolean(admin));

  console.log('== 1. 未配置时的默认状态 ==');
  const s0 = await req('GET', '/api/admin/mail-settings', { token: admin });
  ok('可读取邮件设置', s0.status === 200 && s0.data && s0.data.success, String(s0.status));
  const st0 = s0.data.data;
  ok('nodemailer 已安装（不再静默降级）', st0.nodemailerInstalled === true, JSON.stringify(st0.nodemailerError));
  ok('未配置时 ready=false', st0.ready === false);
  ok('未配置时 configured=false', st0.configured === false);
  ok('未配置时模式为 dev', st0.mode === 'dev');
  ok('未配置时 configSource=none', st0.configSource === 'none');
  ok('状态不含明文密码字段', !('pass' in st0) && st0.hasPassword === false);

  console.log('== 2. 未配置时邮箱验证不阻塞（否则全员锁死）==');
  const reg = await req('POST', '/api/auth/register', { body: { email, password: pwd, nickName: '邮' + suffix } });
  ok('注册成功', reg.status === 200 && reg.data.success, JSON.stringify(reg.data));
  // 改成验证码后：邮件没真发出去时回传的是 6 位数字（注册者自证，账号就是他刚建的）
  ok('dev 模式回传验证码（注册者自证）',
    /^\d{6}$/.test(String(reg.data.devEmailCode || '')), JSON.stringify(reg.data).slice(0, 200));
  const pub = await req('POST', '/api/books', { token: reg.data.token, body: { title: '未验证', price: 1, condition: '八成新', imageUrls: ['/x.jpg'] } });
  ok('邮件不可用时不被 EMAIL_NOT_VERIFIED 拦截',
    pub.status === 403 && pub.data.code === 'NOT_VERIFIED', JSON.stringify(pub.data));

  console.log('== 3. 配置校验 ==');
  const badPort = await req('POST', '/api/admin/mail-settings', { token: admin, body: { host: 'smtp.qq.com', port: 70000 } });
  ok('非法端口被拒', badPort.status === 400, String(badPort.status));
  const emptyHost = await req('POST', '/api/admin/mail-settings', { token: admin, body: { enabled: true, host: '' } });
  ok('开启但未填服务器被拒', emptyHost.status === 400 && /服务器地址/.test(emptyHost.data.message), JSON.stringify(emptyHost.data));

  console.log('== 4. 保存配置（后台改完立即生效）==');
  const save = await req('POST', '/api/admin/mail-settings', {
    token: admin,
    body: { enabled: true, host: '127.0.0.1', port: 1, secure: false, user: 'noreply@qq.com', pass: 'authcode123', from: '' }
  });
  ok('保存成功', save.status === 200 && save.data.success, JSON.stringify(save.data));
  const st1 = save.data.data;
  ok('保存后 ready=true', st1.ready === true);
  ok('保存后 mode=smtp', st1.mode === 'smtp');
  ok('保存后 configSource=backend', st1.configSource === 'backend');
  ok('已保存授权码：hasPassword=true', st1.hasPassword === true);
  ok('授权码不回显（响应体不含密码）', !JSON.stringify(save.data).includes('authcode123'));

  console.log('== 5. 留空密码不覆盖 ==');
  const saveNoPass = await req('POST', '/api/admin/mail-settings', { token: admin, body: { port: 2 } });
  ok('再次保存仍保留原授权码', saveNoPass.data.data.hasPassword === true);

  console.log('== 6. 邮件可用后门槛恢复生效 ==');
  const pubNow = await req('POST', '/api/books', { token: reg.data.token, body: { title: '未验证2', price: 1, condition: '八成新', imageUrls: ['/x.jpg'] } });
  ok('邮件可用时未验证邮箱被拦截（EMAIL_NOT_VERIFIED）',
    pubNow.status === 403 && pubNow.data.code === 'EMAIL_NOT_VERIFIED', JSON.stringify(pubNow.data));

  console.log('== 7. 测试发信（真实错误回传，便于定位）==');
  const badTo = await req('POST', '/api/admin/mail-settings/test', { token: admin, body: { to: 'not-an-email' } });
  ok('非法收件邮箱被拒', badTo.status === 400);
  const test = await req('POST', '/api/admin/mail-settings/test', { token: admin, body: { to: `t${suffix}@hzau.edu.cn` } });
  ok('连不通时返回失败而非假装成功', test.status === 400 && test.data.success === false, JSON.stringify(test.data).slice(0, 160));
  ok('失败原因回传（含错误码）', /ECONNREFUSED|ESOCKET|ETIMEDOUT|连接/.test(String(test.data.message)), String(test.data.message).slice(0, 120));
  const st2 = await req('GET', '/api/admin/mail-settings', { token: admin });
  ok('状态里记录了最近错误', Boolean(st2.data.data.meta.lastError), JSON.stringify(st2.data.data.meta));
  ok('状态里记录了测试失败结果', st2.data.data.meta.lastTestResult === 'fail');

  console.log('== 8. 发送失败降级不丢链接（可人工代发）==');
  const forgot = await req('POST', '/api/auth/forgot-password', { body: { email } });
  ok('找回密码返回通用文案', forgot.status === 200 && forgot.data.success);
  ok('响应体不含重置链接（防账号接管）', !forgot.data.devResetLink && !JSON.stringify(forgot.data).includes('/resetPassword'));
  ok('响应体告知邮件通道状态', forgot.data.mailMode === 'smtp' || forgot.data.mailMode === 'dev');
  const outbox = await req('GET', '/api/admin/mail-outbox', { token: admin });
  ok('待发队列可读', outbox.status === 200 && Array.isArray(outbox.data.data));
  const hit = (outbox.data.data || []).find(m => m.to === email);
  // 找回密码现在发的是 6 位验证码（不含链接），管理员要能从队列里直接拿到这串数字代发
  ok('SMTP 发送失败后验证码落到待发队列',
    Boolean(hit && /^\d{6}$/.test(String(hit.code || ''))), JSON.stringify(outbox.data.data).slice(0, 200));

  console.log('== 9. 关闭与服务状态 ==');
  const off = await req('POST', '/api/admin/mail-settings', { token: admin, body: { enabled: false } });
  ok('可关闭邮件服务', off.data.data.enabled === false && off.data.data.ready === false && off.data.data.mode === 'dev');
  const stats = await req('GET', '/api/admin/stats', { token: admin });
  ok('概览含邮件状态', Boolean(stats.data.data.mail) && 'ready' in stats.data.data.mail);
  const cleared = await req('POST', '/api/admin/mail-outbox/clear', { token: admin });
  ok('可清空待发队列', cleared.status === 200 && cleared.data.success);

  console.log('== 10. 权限 ==');
  const noAuth = await req('GET', '/api/admin/mail-settings');
  ok('匿名不可读邮件设置', noAuth.status === 401 || noAuth.status === 403, String(noAuth.status));
  const stu = await req('GET', '/api/admin/mail-settings', { token: reg.data.token });
  ok('普通用户不可读邮件设置', stu.status === 403, String(stu.status));

  console.log('== 11. 配置固化（重部署不丢）==');
  const exp = await req('GET', '/api/admin/mail-settings/export', { token: admin });
  ok('可导出完整配置（含授权码，供固化进部署包）', exp.status === 200 && exp.data.data.pass === 'authcode123', JSON.stringify(exp.data).slice(0, 140));
  ok('保存时已写入部署包配置文件', fs.existsSync(MAIL_CONFIG_FILE));
  const fileCfg = fs.existsSync(MAIL_CONFIG_FILE) ? JSON.parse(fs.readFileSync(MAIL_CONFIG_FILE, 'utf8')) : {};
  ok('文件里含账号与授权码（跨重启/重部署取回）', fileCfg.user === 'noreply@qq.com' && fileCfg.pass === 'authcode123', JSON.stringify(fileCfg).slice(0, 140));
  const expAnon = await req('GET', '/api/admin/mail-settings/export');
  ok('匿名不可导出配置', expAnon.status === 401 || expAnon.status === 403, String(expAnon.status));
  const expStu = await req('GET', '/api/admin/mail-settings/export', { token: reg.data.token });
  ok('普通用户不可导出配置', expStu.status === 403, String(expStu.status));

  child.kill();
  wipeDataFiles();
  if (fs.existsSync(MAIL_CONFIG_FILE)) fs.rmSync(MAIL_CONFIG_FILE);
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

main().catch(e => { console.error('crash:', e); process.exit(1); });
