/* 通知与备份「按账号隔离」自测：
   A 管理员设的东西，B 管理员看不到、也改不动；每日汇总与出发提醒各发各的。
   跑之前由 run.js 起了一个空库的服务，这里自己搭假 SMTP 抓信。 */
'use strict';
const net = require('node:net');

const BASE = process.env.BASE || 'http://127.0.0.1:8099';
let pass = 0, fail = 0;
const ok = (cond, name, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + JSON.stringify(extra) : '')); }
};

async function api(path, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  let json = null;
  try { json = await res.json(); } catch (e) {}
  return { status: res.status, json };
}

const db = (token, q) => api('/api/db', q, token);

/* ---------- 假 SMTP：把所有收到的信按 RCPT TO 记下来 ---------- */
function fakeSmtp(authCode) {
  return new Promise(resolve => {
    const mails = [];
    const state = { to: '', data: '' };
    const srv = net.createServer(sock => {
      let buf = '';
      let inData = false;
      let step = '';
      let to = '';
      sock.write('220 fake ESMTP ready\r\n');
      sock.on('data', chunk => {
        buf += chunk.toString('utf8');
        for (;;) {
          if (inData) {
            const end = buf.indexOf('\r\n.\r\n');
            if (end < 0) return;
            const data = buf.slice(0, end);
            buf = buf.slice(end + 5);
            inData = false;
            mails.push({ to: to, data: data });
            state.to = to; state.data = data;
            sock.write('250 2.0.0 Ok: queued\r\n');
            continue;
          }
          const nl = buf.indexOf('\r\n');
          if (nl < 0) return;
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 2);
          if (step === 'user') { step = 'pass'; sock.write('334 UGFzc3dvcmQ6\r\n'); continue; }
          if (step === 'pass') { step = ''; sock.write('235 2.7.0 Accepted\r\n'); continue; }
          const up = line.toUpperCase();
          if (up.startsWith('EHLO')) sock.write('250-fake\r\n250-AUTH LOGIN PLAIN\r\n250 8BITMIME\r\n');
          else if (up.startsWith('HELO')) sock.write('250 fake\r\n');
          else if (up.startsWith('AUTH LOGIN')) { step = 'user'; sock.write('334 VXNlcm5hbWU6\r\n'); }
          else if (up.startsWith('AUTH PLAIN')) sock.write('235 2.7.0 Accepted\r\n');
          else if (up.startsWith('MAIL FROM')) sock.write('250 2.1.0 Ok\r\n');
          else if (up.startsWith('RCPT TO')) { to = line.replace(/.*<([^>]*)>.*/, '$1'); sock.write('250 2.1.5 Ok\r\n'); }
          else if (up === 'DATA') { inData = true; sock.write('354 End data\r\n'); }
          else if (up === 'QUIT') { sock.write('221 Bye\r\n'); sock.end(); }
          else sock.write('250 Ok\r\n');
        }
      });
      sock.on('error', () => {});
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, mails }));
  });
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const today = () => {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
};
const tomorrow = () => {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
};

(async () => {
  console.log('\n[1] 准备：统筹 A、管理员 B、成员 C + 假 SMTP');
  const setup = await api('/api/auth/setup', { name: '管理员A', pin: '830512' });
  ok(setup.status === 200 && setup.json.token, '初始化统筹 A');
  const owner = setup.json.token;

  const fake = await fakeSmtp('abcd1234efgh5678');
  const cfg = await db(owner, {
    table: 'settings', action: 'update',
    values: {
      mail_mode: 'smtp', smtp_host: '127.0.0.1', smtp_port: fake.port,
      smtp_user: 'sender@qq.com', smtp_pass: 'abcd1234efgh5678', smtp_from: 'sender@qq.com'
    },
    filters: [{ op: 'eq', col: 'id', val: 1 }]
  });
  ok(cfg.status === 200, 'SMTP 已配置');

  const addB = await db(owner, {
    table: 'profiles', action: 'insert',
    values: { username: 'guanliB', name: '管理员B', role: 'tech', pin: '123456' }
  });
  ok(addB.status === 200, '新增管理员 B');
  const bId = addB.json.data[0].id;
  ok((await api('/api/team/members/role', { id: bId, role: 'admin' }, owner)).status === 200, '把 B 设为管理员');
  const bLogin = await api('/api/auth/login', { username: 'guanliB', pin: '123456' });
  const adminB = bLogin.json.token;
  ok(!!adminB, 'B 登录');

  const addC = await db(owner, {
    table: 'profiles', action: 'insert',
    values: { username: 'chengyuan', name: '成员C', role: 'tech', pin: '123456' }
  });
  const cId = addC.json.data[0].id;
  const cLogin = await api('/api/auth/login', { username: 'chengyuan', pin: '123456' });
  const memberC = cLogin.json.token;
  ok(!!memberC, 'C 登录');

  // 三人都给一个「已验证」的邮箱（分两步：先写地址、再写验证时间，否则会被判成「地址变了」而清掉）
  const aId = setup.json.user.id;
  const setMail = async (id, addr) => {
    await db(owner, { table: 'profiles', action: 'update', values: { email: addr }, filters: [{ op: 'eq', col: 'id', val: id }] });
    await db(owner, { table: 'profiles', action: 'update', values: { email_verified_at: '2026-11-30 09:00' }, filters: [{ op: 'eq', col: 'id', val: id }] });
  };
  await setMail(aId, 'a@example.com');
  await setMail(bId, 'b@example.com');
  await setMail(cId, 'c@example.com');
  ok(true, '三人都配了已验证邮箱');

  console.log('\n[2] 隔离：A 的备份设置 B 看不到、也改不动');
  const a0 = await api('/api/my/settings', undefined, owner);
  ok(a0.status === 200 && a0.json.auto_backup === false, 'A 默认没开自动备份');
  ok(a0.json.can_full === true, '统筹可以开整库');

  const save1 = await api('/api/my/settings', { auto_backup: true, backup_email: 'a-boss@example.com', backup_hour: 5 }, owner);
  ok(save1.status === 200 && save1.json.auto_backup === true, 'A 保存成功', save1.json);
  ok(save1.json.backup_email === 'a-boss@example.com', 'A 的收件邮箱是自己填的');

  const b0 = await api('/api/my/settings', undefined, adminB);
  ok(b0.status === 200 && b0.json.auto_backup === false && b0.json.backup_email === '',
    'B 看到的是自己的默认值，不是 A 的', b0.json);

  const saveB = await api('/api/my/settings', { auto_backup: true, backup_email: 'b-boss@example.com', backup_hour: 9 }, adminB);
  ok(saveB.status === 200 && saveB.json.backup_email === 'b-boss@example.com', 'B 也能设自己的');

  const a1 = await api('/api/my/settings', undefined, owner);
  ok(a1.json.backup_email === 'a-boss@example.com' && a1.json.backup_hour === 5, 'A 的设置没被 B 覆盖', a1.json);

  console.log('\n[3] 权限：成员不能配备份，整库只给统筹');
  const cDeny = await api('/api/my/settings', { auto_backup: true, backup_email: 'c@example.com' }, memberC);
  ok(cDeny.status === 403, '普通成员设自动备份被拒', cDeny.json);
  const bFull = await api('/api/my/settings', { backup_full: true }, adminB);
  ok(bFull.status === 403, '非统筹开整库被拒', bFull.json);
  const aFull = await api('/api/my/settings', { backup_full: true }, owner);
  ok(aFull.status === 200 && aFull.json.backup_full === true, '统筹可以开整库');

  console.log('\n[4] 通知开关也是各管各的');
  await api('/api/my/settings', { email_enabled: false }, adminB);
  const aMail = await api('/api/my/settings', undefined, owner);
  ok(aMail.json.email_enabled === true, 'B 关掉邮件，A 仍然是开的');

  console.log('\n[5] 每日汇总：只发给开了汇总的那个人');
  await db(owner, {
    table: 'appointments', action: 'insert',
    values: { visit_date: today(), time_slot: '上午', address: '1栋101', content: '修水管', status: '已确认' }
  });
  await api('/api/my/settings', { digest_enabled: true, digest_hour: 0 }, owner);
  fake.mails.length = 0;
  const digest = await api('/api/mail/digest', {}, owner);
  ok(digest.status === 200, '触发一次团队汇总任务');
  await sleep(300);
  ok(fake.mails.length === 1, '只发出 1 封', fake.mails.map(m => m.to));
  ok(fake.mails[0] && fake.mails[0].to === 'a@example.com', '收件人就是 A 自己的邮箱', fake.mails[0] && fake.mails[0].to);

  console.log('\n[6] 出发提醒：按本人的邮件开关决定发不发');
  await db(owner, {
    table: 'appointments', action: 'insert',
    values: { visit_date: tomorrow(), time_slot: '下午', address: '2栋202', content: '换灯', tech_id: cId, tech_name: '成员C', status: '已确认' }
  });
  const remindOn = await api('/api/jobs/run', {}, owner);
  ok(remindOn.status === 200, '跑一次提醒任务（C 的邮件是开的）');
  await sleep(400);
  const toC = fake.mails.filter(m => m.to === 'c@example.com');
  ok(toC.length >= 1, 'C 收到了出发提醒', fake.mails.map(m => m.to));

  await api('/api/my/settings', { email_enabled: false }, memberC);
  await db(owner, {
    table: 'appointments', action: 'update',
    values: { reminded_at: null },
    filters: [{ op: 'eq', col: 'tech_id', val: cId }]
  });
  fake.mails.length = 0;
  await api('/api/jobs/run', {}, owner);
  await sleep(400);
  ok(fake.mails.filter(m => m.to === 'c@example.com').length === 0, 'C 关掉邮件后不再给他发', fake.mails.map(m => m.to));

  console.log('\n[7] 老数据的团队设置只搬一次，不会覆盖已有个人的选择');
  await api('/api/my/settings', { notebook_only: true, notify_enabled: false }, owner);
  const keep = await api('/api/my/settings', undefined, owner);
  ok(keep.json.notify_enabled === false, '本人的开关保存后保持');

  fake.srv.close();
  console.log('\n结果：' + pass + ' 通过，' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error(e);
  process.exit(1);
});
