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
// A claim code is made in the browser; the server is only ever sent its fingerprint.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => ALPHABET[b & 31]).join('').replace(/(.{4})(?=.)/g, '$1-');
const proofOf = async code => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode('dim-canvas:' + code.replace(/-/g, '')))), b => b.toString(16).padStart(2, '0')).join('');
const mail = name => name.toLowerCase().replace(/[^a-z0-9]+/g, '.').slice(0, 30) + '@example.org';
async function joined(name, id = cid(), email = mail(name)) {
  const c = await open(id); c.code = newCode();
  c.send({ t: 'join', cid: id, name, email, proof: await proofOf(c.code), terms: 2 }); c.you = (await c.next('joined')).you; return c;
}
const steward = p => fetch(BASE + '/admin/' + p, { headers: { Authorization: 'Bearer ' + KEY } }).then(r => r.json());

await admin('lock', { locked: false });
await admin('close');                       // start from an empty sitting
const watcher = await open(cid());

await t('a fresh sitting is empty', async () => { const s = await get('/state'); eq(s.touches, 0); eq(s.authors, 0); eq(s.max, 0); eq(s.cols, 64); eq(s.rows, 24); });
await t('touching before joining is refused', async () => { const c = await open(cid()); c.send({ t: 'touch', col: 3, row: 3 }); eq((await c.next('error')).code, 'not-joined'); c.close(); });
await t('an empty name is refused', async () => { const id = cid(); const c = await open(id); c.send({ t: 'join', cid: id, name: '   ' }); eq((await c.next('error')).code, 'name'); c.close(); });
await t('the server says that joining needs an email and the terms', async () => { eq((await get('/state')).v, 3); });
await t('the work has a name and number, and the terms name it and the steward', async () => {
  const s = await get('/state'); eq(s.work, 'Standing Canvas No. ' + s.sitting); eq(s.terms.v, 2);
  for (const part of ['co-authors of ' + s.work, 'non-commercially', 'the steward, Samuel Vance-Law or a successor he names', 'Any money* it brings is divided equally']) eq(s.terms.text.includes(part), true, 'terms mention: ' + part); });
await t('the terms say what money means: a footnote for the join card, and the full part for the manual', async () => {
  const s = await get('/state'); eq(s.terms.note.includes('the manual') && s.terms.note.includes('part of what you agree to'), true, 'footnote'); eq(s.terms.more.length, 5);
  const all = s.terms.more.join(' '); for (const part of ['actually received for commercial use of ' + s.work, 'after the direct costs', 'The steward takes no fee', 'responsible for any tax on their own share', 'worth more than it costs to send', 'within two years']) eq(all.includes(part), true, 'full terms mention: ' + part); });
await t('nobody joins without the terms the page showed: a page from before there were terms is told to reload', async () => {
  const id = cid(); const c = await open(id); const proof = await proofOf(newCode());
  for (const terms of [undefined, 0, 1, 3, '2', null]) { c.send({ t: 'join', cid: id, name: 'No Terms', email: 'nt@example.org', proof, terms }); eq((await c.next('error')).code, 'old-page'); }
  eq((await get('/state')).authors, 0); c.close(); });
await t('a page from before emails were asked for is told to reload, and nobody is added', async () => { const id = cid(); const c = await open(id); c.send({ t: 'join', cid: id, name: 'Old Page' }); eq((await c.next('error')).code, 'old-page'); eq((await get('/state')).authors, 0); c.close(); });
await t('a missing or malformed email is refused', async () => {
  const id = cid(); const c = await open(id); const proof = await proofOf(newCode());
  for (const email of ['', '   ', 'nobody', 'a@b', 'a b@c.de', '@c.de', 'a@c.d', 'x'.repeat(250) + '@c.de', 42]) { c.send({ t: 'join', cid: id, name: 'No Mail', email, proof, terms: 2 }); eq((await c.next('error')).code, 'email', JSON.stringify(email)); }
  eq((await get('/state')).authors, 0); c.close(); });
await t('a join without a proper claim-code fingerprint is refused', async () => {
  const id = cid(); const c = await open(id);
  for (const proof of ['', 'abc', 'Z'.repeat(64), 7]) { c.send({ t: 'join', cid: id, name: 'No Proof', email: 'np@example.org', proof, terms: 2 }); eq((await c.next('error')).code, 'proof'); }
  eq((await get('/state')).authors, 0); c.close(); });
await t('names are tidied and cut to 60 characters', async () => { const c = await joined('  Ada\u0007   Lovelace ' + 'x'.repeat(200)); eq(c.you.name.length, 60); eq(c.you.name.startsWith('Ada Lovelace'), true, 'tidied'); c.close(); });
let oneId;
await t('one touch per person: the second is refused, and everyone sees the first', async () => {
  const c = await joined('One'); oneId = c.id; eq(await watcher.none('author'), true, 'joining alone is not announced'); eq((await get('/state')).authors, 0, 'not yet a co-author'); eq((await get('/registry')).names.length, 0, 'not yet on the public list');
  c.send({ t: 'touch', col: 10, row: 10 }); eq((await c.next('placed')).col, 10);
  const seen = await watcher.next('touch'); eq(seen.name, 'One'); eq(seen.col, 10);
  const a = await watcher.next('author'); eq(a.name, 'One'); eq(a.authors, 1); eq(a.id, c.you.id, 'the public id'); eq((await get('/state')).authors, 1, 'a co-author once the touch is locked in'); eq((await get('/registry')).names[0].name, 'One');
  c.send({ t: 'touch', col: 20, row: 20 }); eq((await c.next('error')).code, 'touched'); c.close(); });
await t('coming back in the same browser is recognised and cannot touch twice', async () => { const c = await open(oneId); eq(c.state.you.name, 'One'); eq(c.state.you.touched, true); eq(c.state.you.col, 10); c.send({ t: 'touch', col: 5, row: 5 }); eq((await c.next('error')).code, 'touched'); c.close(); });
await t('joining again from the same browser does not duplicate the name', async () => { const c = await joined('One Again', oneId); eq(c.you.name, 'One'); const r = await get('/registry'); eq(r.names.filter(n => n.name.startsWith('One')).length, 1); c.close(); });
let oneCode;
await t('an email is private: it is in no public route and in nothing other people are sent', async () => {
  const c = await joined('Private Person', cid(), 'Secret.Address@Example.org'); oneCode = c.code;
  c.send({ t: 'touch', col: 30, row: 8 }); const placed = await c.next('placed'); const seenTouch = await watcher.next('touch'); const seenAuthor = await watcher.next('author');
  const pub = JSON.stringify([seenAuthor, seenTouch, placed, c.you, await get('/state'), await get('/registry'), await get('/export/manifest'), await get('/sittings'), await (await fetch(BASE + '/export/credits')).text()]);
  eq(/secret\.address/i.test(pub), false, 'email leaked'); eq(pub.includes(c.code.replace(/-/g, '')), false, 'code leaked');
  eq(typeof placed.at, 'string', 'touch time'); c.close(); });
await t('the steward, and only the steward, can read the emails', async () => {
  eq((await fetch(BASE + '/admin/contacts')).status, 401); eq((await fetch(BASE + '/admin/contacts', { headers: { Authorization: 'Bearer nope' } })).status, 401);
  const r = await steward('contacts'); const me = r.contacts.find(x => x.name === 'Private Person');
  eq(me.email, 'Secret.Address@Example.org'); eq(me.col, 30); eq(me.row, 8); eq(!!me.hasCode, true); eq(r.contacts.filter(x => x.col !== null).length, (await get('/state')).authors, 'co-authors are the people with a touch'); eq(r.contacts.length > (await get('/state')).authors, true, 'the steward also sees people who joined without a touch'); });
await t('a claim code proves a mark: the steward can check it, however it is typed, and a wrong one finds nothing', async () => {
  for (const typed of [oneCode, oneCode.toLowerCase(), oneCode.replace(/-/g, ' '), '  ' + oneCode.replace(/-/g, '') + '  ']) { const r = await admin('verify', { code: typed }); eq(r.match && r.match.name, 'Private Person', typed); eq(r.match.email, 'Secret.Address@Example.org'); eq(r.match.col, 30); }
  eq((await admin('verify', { code: newCode() })).match, null); eq((await admin('verify', { code: '' })).match, null); eq((await admin('verify', {})).match, null);
  eq((await fetch(BASE + '/admin/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: oneCode }) })).status, 401); });
await t('the public manifest carries each fingerprint, so a kept copy can settle a claim without the server', async () => {
  const m = await get('/export/manifest'); const me = m.contributors.find(x => x.name === 'Private Person');
  eq(me.proof, await proofOf(oneCode)); eq('email' in me, false, 'no email key'); });
await t('a fingerprint copied from the public manifest is refused, in this sitting or a later one', async () => {
  const stolen = (await get('/export/manifest')).contributors.find(x => x.name === 'Private Person').proof;
  const id = cid(); const c = await open(id); c.send({ t: 'join', cid: id, name: 'Copycat', email: 'copy@example.org', proof: stolen, terms: 2 }); eq((await c.next('error')).code, 'proof');
  eq((await get('/registry')).names.some(n => n.name === 'Copycat'), false, 'not added'); eq((await admin('verify', { code: oneCode })).match.name, 'Private Person', 'the code still means one person'); c.close(); });
await t('before touching, the same browser may correct its name and email; after touching they are settled', async () => {
  const id = cid(); const c = await joined('Typo Persn', id, 'typo@exmaple.org');
  const d = await joined('Typo Person', id, 'typo@example.org'); eq(d.you.name, 'Typo Person');
  let me = (await steward('contacts')).contacts.filter(x => x.name.startsWith('Typo')); eq(me.length, 1); eq(me[0].email, 'typo@example.org');
  eq((await admin('verify', { code: c.code })).match, null, 'first code replaced'); eq((await admin('verify', { code: d.code })).match.name, 'Typo Person');
  d.send({ t: 'touch', col: 50, row: 20 }); await d.next('placed');
  const e = await joined('Someone Else', id, 'other@example.org'); eq(e.you.name, 'Typo Person'); eq(e.you.touched, true);
  me = (await steward('contacts')).contacts.filter(x => x.name.startsWith('Typo')); eq(me[0].email, 'typo@example.org', 'email unchanged');
  eq((await admin('verify', { code: d.code })).match.name, 'Typo Person', 'code unchanged'); eq((await admin('verify', { code: e.code })).match, null);
  const id2 = (await get('/registry')).names.find(n => n.name === 'Typo Person').id; await admin('remove', { id: id2 }); c.close(); d.close(); e.close(); });
await t('malformed messages are ignored', async () => { const c = await joined('Bad'); for (const d of [{ t: 'touch' }, { t: 'touch', col: 'a', row: 1 }, { t: 'touch', col: 1.5, row: 2 }, { t: 'touch', col: -1, row: 0 }, { t: 'touch', col: 64, row: 0 }, { t: 'touch', col: 0, row: 24 }, { t: 'nonsense' }]) c.send(d); c.ws.send('not json'); c.ws.send('x'.repeat(5000)); eq(await c.none('placed'), true, 'nothing placed'); const s = await get('/state'); eq(s.touches, 2); c.close(); });
await t('the steward routes refuse a wrong key', async () => { const r = await fetch(BASE + '/admin/close', { method: 'POST', headers: { Authorization: 'Bearer nope' } }); eq(r.status, 401); const s = await get('/state'); eq(s.touches, 2, 'canvas untouched'); });
await t('a locked canvas takes no joins or touches', async () => { await admin('lock', { locked: true }); const id = cid(); const c = await open(id); eq(c.state.locked, true); c.send({ t: 'join', cid: id, name: 'Late', email: 'late@example.org', proof: await proofOf(newCode()) }); eq((await c.next('error')).code, 'locked'); await admin('lock', { locked: false }); c.close(); });
await t('the title reaches everyone', async () => { await admin('title', { title: 'First Sitting' }); eq((await watcher.next('title')).title, 'First Sitting'); eq((await get('/state')).title, 'First Sitting'); });
await t('removing a name takes their touch out of the terrain', async () => {
  const before = await get('/state'); const c = await joined('Leaver'); c.send({ t: 'touch', col: 40, row: 12 }); await c.next('placed');
  const mid = await get('/state'); eq(mid.touches, before.touches + 1);
  const id = (await get('/registry')).names.find(n => n.name === 'Leaver').id; await admin('remove', { id });
  const after = await get('/state'); eq(after.touches, before.touches); eq(after.authors, before.authors); eq(after.grid, before.grid, 'terrain');
  const again = await c.next('state'); eq(again.you, null, 'their standing');
  eq((await steward('contacts')).contacts.some(x => x.name === 'Leaver'), false, 'their email goes too'); eq((await admin('verify', { code: c.code })).match, null, 'and their code'); c.close(); });
await t('someone who joins and never locks in a touch is not a co-author: not counted, not listed, not in the record or the credits', async () => {
  const before = await get('/state'); const c = await joined('Only Looking'); eq(c.you.touched, false);
  const s = await get('/state'); eq(s.authors, before.authors, 'not counted'); eq(s.authors, s.touches, 'one co-author per touch');
  eq((await get('/registry')).names.some(n => n.name === 'Only Looking'), false, 'not on the public list');
  const m = await get('/export/manifest'); eq(m.contributors.some(x => x.name === 'Only Looking'), false, 'not in the manifest'); eq(m.contributors.every(x => x.col !== null), true, 'every line has a touch'); eq(m.session.totalContributors, s.authors);
  const credits = await (await fetch(BASE + '/export/credits')).text(); eq(credits.includes('Only Looking'), false, 'not in the credits'); eq(credits.includes(s.authors + ' Co-Author'), true, 'credits count');
  const mine = (await steward('contacts')).contacts.find(x => x.name === 'Only Looking'); eq(!!mine, true, 'the steward still sees them'); eq(mine.col, null);
  await admin('remove', { id: mine.id }); const after = await get('/state'); eq(after.authors, before.authors, 'removing them changes no count'); eq(after.touches, before.touches); c.close(); });
await t('the steward sees everyone who joined, with or without a touch, and that list needs the key and carries no emails', async () => {
  eq((await fetch(BASE + '/admin/people')).status, 401); const c = await joined('Not Yet Touched');
  const r = await steward('people'); const me = r.names.find(n => n.name === 'Not Yet Touched'); eq(!!me, true, 'listed'); eq(!!me.touched, false); eq(r.names.some(n => n.touched), true, 'co-authors are there too');
  eq(JSON.stringify(r).includes('@'), false, 'no emails'); eq(r.names[0].name, 'Not Yet Touched', 'newest first');
  const r2 = await steward('people?limit=1&before=' + encodeURIComponent(r.names[0].joinedAt)); eq(r2.names.length, 1); eq(r2.names[0].id !== me.id, true, 'pages');
  await admin('remove', { id: me.id }); c.close(); });
await t('the registry pages newest first', async () => { const r = await get('/registry?limit=2'); eq(r.names.length, 2); eq(r.more, true); const r2 = await get('/registry?limit=2&before=' + encodeURIComponent(r.names[1].at)); eq(r2.names.some(n => n.id === r.names[0].id || n.id === r.names[1].id), false, 'no overlap'); });
await t('agreeing again changes nothing for someone who has already agreed, and a wrong version is ignored', async () => {
  const c = await joined('Agrees'); c.send({ t: 'agree', terms: 7 }); c.send({ t: 'agree', terms: 1 }); c.send({ t: 'agree', terms: 2 }); const y = (await c.next('agreed')).you; eq(y.terms, 2); eq(y.agreed, undefined, 'no earlier version to show');
  c.send({ t: 'touch', col: 50, row: 20 }); eq((await c.next('placed')).col, 50); c.close(); });
await t('the manifest, the credits and the steward list carry the name of the work and the terms each person agreed to', async () => {
  const st = await get('/state'); const m = await get('/export/manifest'); const work = 'Standing Canvas No. ' + st.sitting;
  eq(m.session.work, work); eq(m.statement.startsWith(work + ' was made by ' + m.contributors.length + ' '), true, 'statement'); eq(m.statement.includes('locked in one touch'), true, 'statement says who counts'); eq(m.terms.versions.length, 1); eq(m.terms.versions[0].version, 2); eq(m.terms.versions[0].text, st.terms.text); eq(m.terms.versions[0].more.length, 5);
  eq(m.contributors.length > 0 && m.contributors.every(c => c.terms === 2), true, 'every line has the terms version');
  const credits = await (await fetch(BASE + '/export/credits')).text(); eq(credits.split('\n')[0].startsWith(work), true, 'credits: ' + credits.split('\n')[0]);
  eq((await steward('contacts')).contacts.every(c => c.terms === 2), true, 'steward list');
  const me = await open(oneId); eq(me.state.you.terms, 2); me.close(); });
await t('closing archives the sitting and opens an empty one where everyone may touch again', async () => {
  const before = await get('/state'); const r = await admin('close'); eq(r.closed, before.sitting);
  const now = await get('/state'); eq(now.sitting, before.sitting + 1); eq(now.touches, 0); eq(now.authors, 0);
  const old = await get('/sitting/' + before.sitting); eq(old.grid, before.grid, 'archived terrain'); eq(old.title, 'First Sitting'); eq(old.names.includes('One'), true, 'archived names');
  const kept = await get('/export/manifest?sitting=' + before.sitting); eq(kept.session.sitting, before.sitting); eq(kept.session.closedAt !== null, true); eq(kept.contributors.some(x => x.name === 'Private Person' && x.col === 30), true, 'closed manifest');
  eq((await steward('contacts?sitting=' + before.sitting)).contacts.some(x => x.email === 'Secret.Address@Example.org'), true, 'closed contacts'); eq((await admin('verify', { code: oneCode })).match.sitting, before.sitting, 'code still good after closing');
  const thief = cid(); const w = await open(thief); w.send({ t: 'join', cid: thief, name: 'Copycat', email: 'copy@example.org', proof: await proofOf(oneCode), terms: 2 }); eq((await w.next('error')).code, 'proof', 'copied into a later sitting'); w.close();
  const c = await joined('One', oneId); eq(c.you.touched, false); c.send({ t: 'touch', col: 1, row: 1 }); await c.next('placed'); c.close(); });
await t(LOAD + ' people join at once from one network: the hourly limit holds and the rest each place one touch', async () => {
  // Everyone here shares one address, so the limit (40 an hour unless JOINS_PER_HOUR is set) applies.
  const t0 = Date.now(); const cs = [];
  for (let i = 0; i < LOAD; i += 25) cs.push(...await Promise.all(Array.from({ length: Math.min(25, LOAD - i) }, (_, k) => open(cid()))));
  const before = (await get('/state')).touches; let ok = 0, limited = 0;
  await Promise.all(cs.map(async (c, i) => { c.send({ t: 'join', cid: c.id, name: 'Person ' + i, email: 'person' + i + '@example.org', proof: await proofOf(newCode()), terms: 2 }); const r = await Promise.race([c.next('joined', 15000).then(() => 'j'), c.next('error', 15000).then(e => e.code)]); if (r !== 'j') { limited++; return; } c.send({ t: 'touch', col: (i * 7) % 64, row: (i * 5) % 24 }); await c.next('placed', 15000); ok++; }));
  const s = await get('/state'); eq(s.touches, before + ok, 'touch count'); eq(ok + limited, LOAD);
  console.log('       ' + ok + ' placed, ' + limited + ' held back by the per-network hourly limit, in ' + (Date.now() - t0) + ' ms');
  if (ok < 30) throw new Error('too few got through'); cs.forEach(c => c.close()); });
watcher.close();
console.log('\n  ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
