// Tests for the email confirmation. No real email is sent: this file stands in
// for the sending service on port 8799 and reads what the server hands it.
// Start the server with `npm run dev:mail` (it points at that port), then: npm run test:mail
// Use a throwaway local server only: the tests add names and close sittings.
import http from 'node:http';
const BASE = process.env.CANVAS_URL || 'http://127.0.0.1:8788';
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(BASE)) { console.log('Refusing to run against ' + BASE + ': use a local server.'); process.exit(1); }
const KEY = process.env.ADMIN_KEY || 'test-key';
const WS = BASE.replace(/^http/, 'ws') + '/ws';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
async function t(name, fn) { try { await fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); } }
const eq = (a, b, m) => { if (a !== b) throw new Error((m || 'expected') + ' ' + JSON.stringify(b) + ', got ' + JSON.stringify(a)); };
const admin = (action, body) => fetch(BASE + '/admin/' + action, { method: 'POST', headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then(r => r.json());
const steward = p => fetch(BASE + '/admin/' + p, { headers: { Authorization: 'Bearer ' + KEY } }).then(r => r.json());
const get = p => fetch(BASE + p).then(r => r.json());
const confirm = token => fetch(BASE + '/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) }).then(async r => ({ status: r.status, ...(await r.json()) }));

// The stand-in for the sending service. It refuses any address that contains "refuse".
const outbox = [];
const sink = http.createServer((req, res) => {
  let body = ''; req.on('data', d => body += d); req.on('end', () => {
    let m = {}; try { m = JSON.parse(body); } catch (_) {}
    m.auth = req.headers.authorization; 
    if (JSON.stringify(m.to || '').includes('refuse')) { res.writeHead(422, { 'Content-Type': 'application/json' }); return res.end('{"name":"validation_error"}'); }
    outbox.push(m); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{"id":"test"}');
  });
});
await new Promise(r => sink.listen(8799, '127.0.0.1', r));
const mailsTo = address => outbox.filter(m => m.to[0] === address);
const tokenIn = m => (m.text.match(/[?&]confirm=([0-9a-f]{40})/) || [])[1];

let seq = 0; const cid = () => 'mail-' + Date.now().toString(36) + '-' + (seq++).toString(36).padStart(4, '0');
function open(id) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(WS); const q = []; const waiters = [];
    const take = m => { const i = waiters.findIndex(w => w.t === m.t); if (i >= 0) waiters.splice(i, 1)[0].res(m); else q.push(m); };
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.t === 'batch') m.events.forEach(take); else take(m); };
    ws.onerror = () => rej(new Error('socket error'));
    const c = { ws, id, send: o => ws.send(JSON.stringify(o)), close: () => ws.close(),
      next: (type, ms = 4000) => { const i = q.findIndex(m => m.t === type); if (i >= 0) return Promise.resolve(q.splice(i, 1)[0]); return new Promise((r, j) => { const w = { t: type, res: r }; waiters.push(w); setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); j(new Error('timeout waiting for ' + type)); } }, ms); }); } };
    ws.onopen = async () => { c.send({ t: 'hello', cid: id }); c.state = await c.next('state'); res(c); };
  });
}
const proof = async () => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', crypto.getRandomValues(new Uint8Array(16)))), b => b.toString(16).padStart(2, '0')).join('');
// Join, and wait for word of what became of the confirmation email (none is sent to someone already known).
async function joined(name, email, id = cid(), expectMail = true) {
  const c = await open(id);
  c.send({ t: 'join', cid: id, name, email, proof: await proof(), terms: 2 });
  c.you = (await c.next('joined')).you;
  if (expectMail && !c.you.verified) c.mail = await c.next('mail');
  return c;
}

const first = await get('/state');
if (!first.confirm) { console.log('This server is not asking for confirmation. Start it with `npm run dev:mail`.'); process.exit(1); }
await admin('lock', { locked: false });
await admin('close');

let ada, adaToken;
await t('joining sends one email with a link, and nothing a stranger typed', async () => {
  ada = await joined('Ada <b>Lovelace</b> http://spam.example', 'ada@example.org');
  eq(ada.you.verified, false); eq(ada.you.emailHint, 'a\u2022\u2022\u2022@example.org'); eq(ada.mail.ok, true);
  const m = mailsTo('ada@example.org'); eq(m.length, 1);
  eq(m[0].auth, 'Bearer not-a-real-key'); eq(m[0].from, 'Democracy in Music <canvas@democracyinmusic.com>'); eq(m[0].reply_to, 'samuelvancelaw@gmail.com');
  eq(m[0].subject, 'Confirm your email for Standing Canvas No. ' + (await get('/state')).sitting); eq(m[0].text.startsWith('You joined Standing Canvas No. '), true, 'the email names the work');
  adaToken = tokenIn(m[0]); eq(!!adaToken, true, 'a link in the text');
  eq(m[0].text.includes('http://localhost:8000/canvas?confirm=' + adaToken), true, 'text link'); eq(m[0].html.includes('/canvas?confirm=' + adaToken), true, 'html link');
  eq(/Lovelace|spam\.example/.test(m[0].text + m[0].html), false, 'the name must not be in the email');
});
await t('a touch cannot be locked in before the email is confirmed', async () => {
  ada.send({ t: 'touch', col: 5, row: 5 }); eq((await ada.next('error')).code, 'unconfirmed'); eq((await get('/state')).touches, 0); });
await t('a wrong or malformed token confirms nothing', async () => {
  for (const tok of ['', 'abc', 'f'.repeat(40), 'g'.repeat(40), 42]) { const r = await confirm(tok); eq(r.status, 404); eq(r.ok, false); }
  ada.send({ t: 'touch', col: 5, row: 5 }); eq((await ada.next('error')).code, 'unconfirmed'); });
await t('following the link confirms, the open page hears of it at once, and the touch goes through', async () => {
  const r = await confirm(adaToken); eq(r.ok, true); eq(r.open, true); eq(r.touched, false);
  const v = await ada.next('verified'); eq(v.you.verified, true);
  ada.send({ t: 'touch', col: 5, row: 5 }); eq((await ada.next('placed')).col, 5); eq((await get('/state')).touches, 1); });
await t('following the link a second time does no harm', async () => { const r = await confirm(adaToken); eq(r.ok, true); eq(r.touched, true); eq((await get('/state')).touches, 1); });
await t('coming back, a confirmed person is still confirmed', async () => { const c = await open(ada.id); eq(c.state.you.verified, true); eq(c.state.you.touched, true); c.close(); });

await t('one mailbox, one touch: the same address written another way is refused at lock-in', async () => {
  for (const [i, alias] of ['ADA@Example.org', 'ada+second@example.org'].entries()) {
    const c = await joined('Ada Again ' + i, alias); eq(c.mail.ok, true);
    eq((await confirm(tokenIn(mailsTo(alias)[0]))).ok, true); await c.next('verified');
    c.send({ t: 'touch', col: 9, row: 9 }); eq((await c.next('error')).code, 'email-used'); c.close();
  }
  eq((await get('/state')).touches, 1);
});
await t('Gmail dots and googlemail count as the same mailbox', async () => {
  const a = await joined('Dot One', 'grace.hopper@gmail.com'); await confirm(tokenIn(mailsTo('grace.hopper@gmail.com')[0])); await a.next('verified');
  a.send({ t: 'touch', col: 20, row: 4 }); await a.next('placed');
  const b = await joined('Dot Two', 'gracehopper+x@googlemail.com'); await confirm(tokenIn(mailsTo('gracehopper+x@googlemail.com')[0])); await b.next('verified');
  b.send({ t: 'touch', col: 21, row: 4 }); eq((await b.next('error')).code, 'email-used'); a.close(); b.close(); });

let bob;
await t('resend: not within the waiting time, then a new link that replaces the old one', async () => {
  bob = await joined('Bob', 'bob@example.org'); const old = tokenIn(mailsTo('bob@example.org')[0]);
  bob.send({ t: 'resend' }); const early = await bob.next('mail'); eq(early.ok, false); eq(early.code, 'wait'); eq(mailsTo('bob@example.org').length, 1);
  await sleep(1700);
  bob.send({ t: 'resend' }); eq((await bob.next('mail')).ok, true); eq(mailsTo('bob@example.org').length, 2);
  const fresh = tokenIn(mailsTo('bob@example.org')[1]); eq(fresh !== old, true, 'a new token');
  eq((await confirm(old)).ok, false, 'the old link'); eq((await confirm(fresh)).ok, true, 'the new link'); await bob.next('verified'); });
await t('resend does nothing for someone already confirmed', async () => { bob.send({ t: 'resend' }); eq((await bob.next('mail')).code, 'nothing'); eq(mailsTo('bob@example.org').length, 2); bob.close(); });

await t('correcting the email before confirming sends a link to the new address, and the old link dies', async () => {
  const c = await joined('Typo', 'carol@exmaple.org'); const old = tokenIn(mailsTo('carol@exmaple.org')[0]);
  await sleep(1700);
  c.send({ t: 'join', cid: c.id, name: 'Typo', email: 'carol@example.org', proof: await proof(), terms: 2 }); await c.next('joined'); eq((await c.next('mail')).ok, true);
  eq(mailsTo('carol@example.org').length, 1); eq((await confirm(old)).ok, false);
  eq((await confirm(tokenIn(mailsTo('carol@example.org')[0]))).ok, true); eq((await c.next('verified')).you.emailHint, 'c\u2022\u2022\u2022@example.org'); c.close(); });

await t('no more than three emails a day go to one address, whoever asks', async () => {
  const codes = [];
  for (let i = 0; i < 4; i++) { const c = await joined('Flood ' + i, 'victim@example.org'); codes.push(c.mail.ok ? 'ok' : c.mail.code); c.close(); }
  eq(codes.join(','), 'ok,ok,ok,limit'); eq(mailsTo('victim@example.org').length, 3); });

let dee;
await t('an email the service refuses leaves the person joined, unconfirmed and told so', async () => {
  dee = await joined('Dee', 'please-refuse@example.org'); eq(dee.mail.ok, false); eq(dee.mail.code, 'send'); eq(dee.you.verified, false);
  dee.send({ t: 'touch', col: 3, row: 3 }); eq((await dee.next('error')).code, 'unconfirmed'); });
await t('the steward sees who has confirmed, and can confirm someone by hand', async () => {
  const before = (await steward('contacts')).contacts; const row = before.find(c => c.name === 'Dee'); eq(row.confirmed, 0); eq(before.find(c => c.name === 'Bob').confirmed, 1);
  eq((await admin('confirm', { id: row.id })).ok, true); eq((await dee.next('verified')).you.verified, true);
  dee.send({ t: 'touch', col: 3, row: 3 }); eq((await dee.next('placed')).col, 3);
  eq((await steward('contacts')).contacts.find(c => c.name === 'Dee').confirmed, 1);
  const check = await steward('check'); eq(check.mail.dailyLimit, 24); eq(check.mail.sentToday >= 9, true, 'emails counted'); dee.close(); });
await t('the steward routes for confirming need the key', async () => { const r = await fetch(BASE + '/admin/confirm', { method: 'POST', headers: { Authorization: 'Bearer nope', 'Content-Type': 'application/json' }, body: '{"id":"x"}' }); eq(r.status, 401); });

await t('no email address is in anything public, and the hint goes only to its owner', async () => {
  const pub = JSON.stringify([await get('/state'), await get('/registry'), await get('/export/manifest'), await get('/sittings')]);
  eq(/@example\.org|@gmail\.com|\u2022/.test(pub), false, 'an address or a hint leaked'); eq(/[0-9a-f]{40}/.test(JSON.stringify(await get('/registry'))), false); });

await t('in the next sitting the same browser and address are not asked again; a new browser is', async () => {
  const eve = await joined('Eve', 'eve@example.org'); eq((await confirm(tokenIn(mailsTo('eve@example.org')[0]))).ok, true); await eve.next('verified');
  eve.send({ t: 'touch', col: 40, row: 12 }); await eve.next('placed'); eve.close();
  const sent = outbox.length; await admin('close');
  const again = await joined('Eve', 'Eve@example.org', eve.id, false); eq(again.you.verified, true); await sleep(300); eq(outbox.length, sent, 'no email for a known person');
  again.send({ t: 'touch', col: 7, row: 7 }); eq((await again.next('placed')).col, 7);
  const other = await joined('Eve elsewhere', 'eve@example.org'); eq(other.you.verified, false); eq(other.mail.ok, true); eq(outbox.length, sent + 1);
  eq((await confirm(tokenIn(outbox[outbox.length - 1]))).ok, true); await other.next('verified');
  other.send({ t: 'touch', col: 8, row: 7 }); eq((await other.next('error')).code, 'email-used'); again.close(); other.close(); });
await t('a link from a closed sitting says so and changes nothing', async () => {
  const c = await joined('Late', 'late@example.org'); const tok = tokenIn(mailsTo('late@example.org')[0]); await admin('close');
  const r = await confirm(tok); eq(r.ok, true); eq(r.open, false); eq((await get('/state')).touches, 0); c.close(); });

await t('the daily limit on all emails holds, and people can still join', async () => {
  let quota = null, n = 0;
  while (!quota && n < 40) { const c = await joined('Crowd ' + n, 'crowd' + n + '@example.org'); if (!c.mail.ok) quota = c.mail; n++; c.close(); }
  eq(quota && quota.code, 'quota'); eq(outbox.length <= 24, true, 'no more than the limit were sent: ' + outbox.length);
  const late = await joined('After The Limit', 'after@example.org'); eq(late.you.name, 'After The Limit'); eq(late.mail.code, 'quota'); late.close(); });

ada.close(); sink.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
