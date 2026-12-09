// 线上 E2E 冒烟测试：直接打生产域名，验证「构建真的生效 + 接口真的可用」
// 用法: node server/.t/test-online.mjs
// 依赖: 生产域名（默认 hzau-bookcycle.app.workbuddy.host）；管理员密码走 ADMIN_PASSWORD
//
// ★ 坑位备忘（曾由此误判「部署没生效」整整数轮）：
//   Vite 是代码分割，页面代码在懒加载 chunk（如 Admin-*.js / UserDetail-*.js）里，
//   入口包 index-*.js 里没有页面串。必须走完整链：
//     index.html -> src="./assets/index-XXX.js" -> 入口包内 grep "Admin-XXXX.js"
//     （不带 assets/ 前缀）-> 拉 /assets/Admin-XXXX.js -> 再 grep。
//   只拉入口包 grep 页面串必然假阴性。

const BASE = process.env.ONLINE_BASE || 'https://hzau-bookcycle.app.workbuddy.host';
// ⚠️ 不要在这里写死管理员口令 —— 本脚本会进公开仓库。
// 口令只从环境变量读：ADMIN_PASSWORD=xxx node server/.t/test-online.mjs
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || '').trim();
if (!ADMIN_PASSWORD) {
  console.error('缺少 ADMIN_PASSWORD 环境变量：线上自检需要它来登录后台。');
  console.error('用法：ADMIN_PASSWORD=你的后台口令 node server/.t/test-online.mjs');
  process.exit(2);
}

let pass = 0; let fail = 0;
const results = [];
function check(name, cond, extra = '') {
  if (cond) { pass++; results.push(`  [PASS] ${name}`); }
  else { fail++; results.push(`  [FAIL] ${name}${extra ? ' -> ' + extra : ''}`); }
}

async function req(method, path, { body, token } = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const url = BASE + path + (token ? sep + 'token=' + encodeURIComponent(token) : '');
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null; try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, text, json };
}

(async () => {
  console.log(`线上 E2E: ${BASE}\n`);

  // ===== 1. 前端产物穿透链 =====
  console.log('== 1. 前端产物穿透验证 ==');
  const idx = await req('GET', '/');
  check('首页可访问 (200)', idx.status === 200, `status=${idx.status}`);
  const entry = (idx.text.match(/src="\.\/(assets\/index-[A-Za-z0-9_\-]+\.js)"/) || [])[1];
  check('拿到入口包路径', Boolean(entry), String(entry));

  if (entry) {
    const ejs = await req('GET', '/' + entry);
    check('入口包可拉取 (200)', ejs.status === 200, `status=${ejs.status}`);
    const adminChunk = (ejs.text.match(/(Admin-[A-Za-z0-9_\-]+\.js)/) || [])[1];
    const udChunk = (ejs.text.match(/(UserDetail-[A-Za-z0-9_\-]+\.js)/) || [])[1];
    check('入口引用 Admin 分包', Boolean(adminChunk), String(adminChunk));
    check('入口引用 UserDetail 分包', Boolean(udChunk), String(udChunk));

    if (adminChunk) {
      const a = await req('GET', '/assets/' + adminChunk);
      check('Admin 分包可拉取 (200)', a.status === 200, `status=${a.status}`);
      for (const n of ['adminGetLoginRecords', 'adminSetUserStatus', '登录记录', '从未登录', 'adminGetMailSettings', '待人工代发', '邮件服务']) {
        check(`Admin 含「${n}」`, a.text.includes(n));
      }
    }
    if (udChunk) {
      const u = await req('GET', '/assets/' + udChunk);
      check('UserDetail 分包可拉取 (200)', u.status === 200, `status=${u.status}`);
      for (const n of ['adminGetUserDetail', 'revealContacts', '冻结', '拉黑', '登录记录']) {
        check(`UserDetail 含「${n}」`, u.text.includes(n));
      }
    }
  }

  // ===== 2. 登录安全（P0-1 / P0-2）=====
  console.log('\n== 2. 登录安全 ==');
  const chal = await req('GET', '/api/auth/login-challenge');
  check('登录验证码挑战接口可用', chal.status === 200 && chal.json && chal.json.success);
  check('挑战含算术题干', Boolean(chal.json && chal.json.challenge && chal.json.challenge.question));

  const miss = await req('POST', '/api/auth/login', { body: { account: '__no_such_user__@example.com', password: 'x' } });
  const wrong = await req('POST', '/api/auth/login', { body: { account: 'definitely_not_a_user', password: 'wrongpass' } });
  check('不存在账号返回 401', miss.status === 401, `status=${miss.status}`);
  check('统一失败文案（关闭枚举信道）',
    Boolean(miss.json) && miss.json.message === wrong.json.message && miss.json.code === 'LOGIN_FAILED',
    `${miss.json && miss.json.message} / ${wrong.json && wrong.json.message}`);

  // ===== 3. 管理接口（P0-4 / P0-5 + 登录审计）=====
  console.log('\n== 3. 管理接口 ==');
  const al = await req('POST', '/api/auth/admin/login', { body: { password: ADMIN_PASSWORD } });
  check('管理员登录成功', al.status === 200 && al.json && al.json.success, `status=${al.status}`);
  const token = al.json && (al.json.token || (al.json.data && al.json.data.token));
  check('取到 admin token', Boolean(token));
  if (!token) { finish(); return; }

  const users = await req('GET', '/api/admin/users', { token });
  const uarr = users.json && Array.isArray(users.json.data) ? users.json.data : null;
  check('用户列表可访问', users.status === 200 && Array.isArray(uarr), `status=${users.status}`);
  if (uarr && uarr[0]) {
    const u = uarr[0];
    for (const k of ['user_id', 'nick_name', 'lastLoginAt', 'lastLoginIp', 'loginCount', 'frozen', 'blacklisted']) {
      check(`用户列表字段含 ${k}`, k in u);
    }
  } else {
    results.push('  [SKIP] 用户列表为空，跳过字段校验');
  }

  const lr = await req('GET', '/api/admin/login-records', { token });
  check('登录记录接口可访问', lr.status === 200 && lr.json && Array.isArray(lr.json.data), `status=${lr.status}`);
  const lrHasNew = lr.json && Array.isArray(lr.json.data) && lr.json.data.length > 0;
  check('登录记录已捕获本次失败尝试', lrHasNew);
  if (lrHasNew) {
    check('登录记录带失败原因文案 (reasonText)', 'reasonText' in lr.json.data[0]);
    check('登录记录带 IP', Boolean(lr.json.data[0].ip));
  }

  const st = await req('GET', '/api/admin/stats', { token });
  const d = st.json && st.json.data;
  check('概览接口可访问', st.status === 200 && Boolean(d), `status=${st.status}`);
  check('概览含登录指标 (login.failTotal)', Boolean(d && d.login && 'failTotal' in d.login));
  check('概览含用户风控指标 (users.neverLoggedIn)', Boolean(d && d.users && 'neverLoggedIn' in d.users));
  check('概览含在线数 (users.onlineNow)', Boolean(d && d.users && 'onlineNow' in d.users));

  if (uarr && uarr[0]) {
    const id = uarr[0].user_id;
    const ud = await req('GET', `/api/admin/users/${id}`, { token });
    check('用户详情接口可访问', ud.status === 200 && ud.json && ud.json.success, `status=${ud.status}`);
    const b = ud.json && ud.json.data && ud.json.data.basic;
    check('详情含 lastLoginIp', Boolean(b && 'lastLoginIp' in b));
    check('详情含 loginCount', Boolean(b && 'loginCount' in b));
    check('详情含 deviceCount', Boolean(b && 'deviceCount' in b));
  }

  // ===== 4. 邮件模块 =====
  console.log('\n== 4. 邮件模块 ==');
  const ms = await req('GET', '/api/admin/mail-settings', { token });
  check('邮件设置接口可访问', ms.status === 200 && Boolean(ms.json && ms.json.success), `status=${ms.status}`);
  if (ms.json && ms.json.data) {
    const m = ms.json.data;
    check('线上已安装 nodemailer（不再静默降级）', m.nodemailerInstalled === true, String(m.nodemailerError));
    check('状态含 ready/mode/configSource', 'ready' in m && 'mode' in m && 'configSource' in m);
    check('不回显 SMTP 授权码', !('pass' in m));
    if (!m.ready) check('未就绪时明确标记 mode=dev', m.mode === 'dev');
  }
  const mo = await req('GET', '/api/admin/mail-outbox', { token });
  check('待发邮件队列可访问', mo.status === 200 && Array.isArray(mo.json && mo.json.data));
  const fp = await req('POST', '/api/auth/forgot-password', { body: { email: '__nobody__@example.com' } });
  check('找回密码不泄露重置链接（防账号接管）',
    fp.status === 200 && !(fp.json && fp.json.devResetLink) && !JSON.stringify(fp.json || {}).includes('/resetPassword'));
  check('找回密码回传邮件通道状态', Boolean(fp.json && fp.json.mailMode));
  const st2 = await req('GET', '/api/admin/stats', { token });
  check('概览含邮件状态', Boolean(st2.json && st2.json.data && st2.json.data.mail));

  finish();

  function finish() {
    results.push('');
    results.push(`结果: ${pass} 通过 / ${fail} 失败`);
    console.log(results.join('\n'));
    process.exit(fail === 0 ? 0 : 1);
  }
})().catch(err => { console.error('线上 E2E 异常:', err); process.exit(1); });
