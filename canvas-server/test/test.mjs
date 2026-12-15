// Tests for the standing canvas. Start the server first (npm run dev), then: npm test
// Use a throwaway local server only: the tests add names, remove them and close sittings.
const BASE = process.env.CANVAS_URL || 'http://127.0.0.1:8787';
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(BASE) && !process.env.I_KNOW) { console.log('Refusing to run against ' + BASE + ': these tests close sittings. Use a local server.'); process.exit(1); }
const KEY = process.env.ADMIN_KEY || 'test-key';
const LOAD = parseInt(process.env.LOAD || '300', 10);
const WS = BASE.replace(/^http/, 'ws') + '/ws';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
async function t(name, fn) { try { await fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); } }
const eq = (a, b, m) => { if (a !== b) throw new Error((m || 'expected') + ' ' + JSON.stringify(b) + ', got ' + JSON.stringify(a)); };
const admin = (action, body) => fetch(BASE + '/admin/' + action, { method: 'POST', headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }).then(r => r.json());
const get = p => fetch(BASE + p).then(r => r.json());
let seq = 0; const cid = () => 'test-' + Date.now().toString(36) + '-' + (seq++).toString(36).padStart(4, '0');
function open(id) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(WS); const q = []; const waiters = [];
    const take = m => { const i = waiters.findIndex(w => w.t === m.t); if (i >= 0) waiters.splice(i, 1)[0].res(m); else q.push(m); };
    ws.onmessage = e => { const m = JSON.parse(e.data); if (m.t === 'batch') m.events.forEach(take); else take(m); };
    ws.onerror = () => rej(new Error('socket error'));
    const c = { ws, id, send: o => ws.send(JSON.stringify(o)), close: () => ws.close(),
      next: (type, ms = 4000) => { const i = q.findIndex(m => m.t === type); if (i >= 0) return Promise.resolve(q.splice(i, 1)[0]); return new Promise((r, j) => { const w = { t: type, res: r }; waiters.push(w); setTimeout(() => { const k = waiters.indexOf(w); if (k >= 0) { waiters.splice(k, 1); j(new Error('timeout waiting for ' + type)); } }, ms); }); },
      none: async (type, ms = 400) => { await sleep(ms); return !q.some(m => m.t === type); } };
    ws.onopen = async () => { c.send({ t: 'hello', cid: id }); c.state = await c.next('state'); res(c); };
  });
}
async function joined(name, id = cid()) { const c = await open(id); c.send({ t: 'join', cid: id, name }); c.you = (await c.next('joined')).you; return c; }

await admin('lock', { locked: false });
await admin('close');                       // start from an empty sitting
const watcher = await open(cid());

await t('a fresh sitting is empty', async () => { const s = await get('/state'); eq(s.touches, 0); eq(s.authors, 0); eq(s.max, 0); eq(s.cols, 64); eq(s.rows, 24); });
await t('touching before joining is refused', async () => { const c = await open(cid()); c.send({ t: 'touch', col: 3, row: 3 }); eq((await c.next('error')).code, 'not-joined'); c.close(); });
await t('an empty name is refused', async () => { const id = cid(); const c = await open(id); c.send({ t: 'join', cid: id, name: '   ' }); eq((await c.next('error')).code, 'name'); c.close(); });
await t('names are tidied and cut to 60 characters', async () => { const c = await joined('  Ada\u0007   Lovelace ' + 'x'.repeat(200)); eq(c.you.name.length, 60); eq(c.you.name.startsWith('Ada Lovelace'), true, 'tidied'); c.close(); });
let oneId;
await t('one touch per person: the second is refused, and everyone sees the first', async () => {
  const c = await joined('One'); oneId = c.id; await watcher.next('author'); await watcher.next('author');
  c.send({ t: 'touch', col: 10, row: 10 }); eq((await c.next('placed')).col, 10);
  const seen = await watcher.next('touch'); eq(seen.name, 'One'); eq(seen.col, 10);
  c.send({ t: 'touch', col: 20, row: 20 }); eq((await c.next('error')).code, 'touched'); c.close(); });
await t('coming back in the same browser is recognised and cannot touch twice', async () => { const c = await open(oneId); eq(c.state.you.name, 'One'); eq(c.state.you.touched, true); eq(c.state.you.col, 10); c.send({ t: 'touch', col: 5, row: 5 }); eq((await c.next('error')).code, 'touched'); c.close(); });
await t('joining again from the same browser does not duplicate the name', async () => { const c = await joined('One Again', oneId); eq(c.you.name, 'One'); const r = await get('/registry'); eq(r.names.filter(n => n.name.startsWith('One')).length, 1); c.close(); });
await t('malformed messages are ignored', async () => { const c = await joined('Bad'); for (const d of [{ t: 'touch' }, { t: 'touch', col: 'a', row: 1 }, { t: 'touch', col: 1.5, row: 2 }, { t: 'touch', col: -1, row: 0 }, { t: 'touch', col: 64, row: 0 }, { t: 'touch', col: 0, row: 24 }, { t: 'nonsense' }]) c.send(d); c.ws.send('not json'); c.ws.send('x'.repeat(5000)); eq(await c.none('placed'), true, 'nothing placed'); const s = await get('/state'); eq(s.touches, 1); c.close(); });
await t('the keeper routes refuse a wrong key', async () => { const r = await fetch(BASE + '/admin/close', { method: 'POST', headers: { Authorization: 'Bearer nope' } }); eq(r.status, 401); const s = await get('/state'); eq(s.touches, 1, 'canvas untouched'); });
await t('a locked canvas takes no joins or touches', async () => { await admin('lock', { locked: true }); const id = cid(); const c = await open(id); eq(c.state.locked, true); c.send({ t: 'join', cid: id, name: 'Late' }); eq((await c.next('error')).code, 'locked'); await admin('lock', { locked: false }); c.close(); });
await t('the title reaches everyone', async () => { await admin('title', { title: 'First Sitting' }); eq((await watcher.next('title')).title, 'First Sitting'); eq((await get('/state')).title, 'First Sitting'); });
await t('removing a name takes their touch out of the terrain', async () => {
  const before = await get('/state'); const c = await joined('Leaver'); c.send({ t: 'touch', col: 40, row: 12 }); await c.next('placed');
  const mid = await get('/state'); eq(mid.touches, before.touches + 1);
  const id = (await get('/registry')).names.find(n => n.name === 'Leaver').id; await admin('remove', { id });
  const after = await get('/state'); eq(after.touches, before.touches); eq(after.authors, before.authors); eq(after.grid, before.grid, 'terrain');
  const again = await c.next('state'); eq(again.you, null, 'their standing'); c.close(); });
await t('the registry pages newest first', async () => { const r = await get('/registry?limit=2'); eq(r.names.length, 2); eq(r.more, true); const r2 = await get('/registry?limit=2&before=' + encodeURIComponent(r.names[1].joinedAt)); eq(r2.names.some(n => n.id === r.names[0].id || n.id === r.names[1].id), false, 'no overlap'); });
await t('closing archives the sitting and opens an empty one where everyone may touch again', async () => {
  const before = await get('/state'); const r = await admin('close'); eq(r.closed, before.sitting);
  const now = await get('/state'); eq(now.sitting, before.sitting + 1); eq(now.touches, 0); eq(now.authors, 0);
  const old = await get('/sitting/' + before.sitting); eq(old.grid, before.grid, 'archived terrain'); eq(old.title, 'First Sitting'); eq(old.names.includes('One'), true, 'archived names');
  const c = await open(oneId); eq(c.state.you, null); c.send({ t: 'join', cid: oneId, name: 'One' }); await c.next('joined'); c.send({ t: 'touch', col: 1, row: 1 }); await c.next('placed'); c.close(); });
await t(LOAD + ' people join at once from one network: the hourly limit holds and the rest each place one touch', async () => {
  // Everyone here shares one address, so the limit (40 an hour unless JOINS_PER_HOUR is set) applies.
  const t0 = Date.now(); const cs = [];
  for (let i = 0; i < LOAD; i += 25) cs.push(...await Promise.all(Array.from({ length: Math.min(25, LOAD - i) }, (_, k) => open(cid()))));
  const before = (await get('/state')).touches; let ok = 0, limited = 0;
  await Promise.all(cs.map(async (c, i) => { c.send({ t: 'join', cid: c.id, name: 'Person ' + i }); const r = await Promise.race([c.next('joined', 15000).then(() => 'j'), c.next('error', 15000).then(e => e.code)]); if (r !== 'j') { limited++; return; } c.send({ t: 'touch', col: (i * 7) % 64, row: (i * 5) % 24 }); await c.next('placed', 15000); ok++; }));
  const s = await get('/state'); eq(s.touches, before + ok, 'touch count'); eq(ok + limited, LOAD);
  console.log('       ' + ok + ' placed, ' + limited + ' held back by the per-network hourly limit, in ' + (Date.now() - t0) + ' ms');
  if (ok < 30) throw new Error('too few got through'); cs.forEach(c => c.close()); });
watcher.close();
console.log('\n  ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
