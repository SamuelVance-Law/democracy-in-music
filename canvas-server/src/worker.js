// Standing Miro canvas: Democracy in Music.
//
// One Durable Object ("Canvas") holds a single shared canvas. Anyone may join
// with a name and an email and place one touch. The canvas stays open for as
// long as its keeper likes; closing it archives the sitting (terrain, title,
// co-authors) and opens a fresh one.
//
// The name is public. The email is private: it is only ever sent to the keeper.
// Each co-author also holds a claim code that their browser made up. The server
// is given only its SHA-256 fingerprint, so it can check a code but not show one.
//
// Public:   GET /state  /registry  /sittings  /sitting/N  /export/manifest
//           /export/credits  /healthz      WebSocket: /ws
// Keeper:   POST /admin/{title,lock,remove,close,verify}   GET /admin/{check,contacts}
//           (header "Authorization: Bearer <ADMIN_KEY>"; set ADMIN_KEY as a
//           secret on the Worker. Without it the keeper routes are closed.)

import { DurableObject } from 'cloudflare:workers';

const COLS = 64, ROWS = 24;            // same grid as the single-player Miro
const TOUCH_RADIUS = 3, TOUCH_INTENSITY = 1.0;
const NAME_MAX = 60, EMAIL_MAX = 254;
const JOIN_VERSION = 2;                // 2: joining needs an email and a claim-code fingerprint
const JOINS_PER_HOUR_PER_ADDRESS = 40; // a classroom shares one address; a troll gets tired
const MSGS_PER_10S = 40;               // per connection

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400'
};
const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...CORS, ...extra } });

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    if (url.pathname === '/healthz') return new Response('ok', { headers: CORS });
    if (url.pathname === '/') return json({ name: 'miro-canvas', about: 'Standing Miro canvas for democracyinmusic.com' });
    const stub = env.CANVAS.get(env.CANVAS.idFromName('standing'));
    return stub.fetch(request);
  }
};

function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u2028-\u202F\u2066-\u2069]/g, ' ')
            .replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}
function cleanEmail(raw) {
  if (typeof raw !== 'string') return '';
  const e = raw.trim();
  return e.length <= EMAIL_MAX && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;.]{2,}$/.test(e) && !/[\u0000-\u001F\u007F]/.test(e) ? e : '';
}
// A claim code as a person might type it back: any case, with or without the
// dashes, and the look-alike letters read as the digits they resemble.
function normalCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}
async function fingerprint(code) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('dim-canvas:' + normalCode(code)));
  return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('');
}
function randomId(bytes = 6) {
  const a = new Uint8Array(bytes); crypto.getRandomValues(a);
  return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}
function b64(float32) {
  const u8 = new Uint8Array(float32.buffer, float32.byteOffset, float32.byteLength);
  let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
function sameKey(given, key) {
  if (typeof given !== 'string' || typeof key !== 'string' || !key) return false;
  if (given.length !== key.length) return false;
  let diff = 0; for (let i = 0; i < key.length; i++) diff |= given.charCodeAt(i) ^ key.charCodeAt(i);
  return diff === 0;
}

export class Canvas extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.env = env;
    this.sql = ctx.storage.sql;
    this.joins = new Map();   // address -> recent join times (memory only, never stored)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS contributors (
      sitting INTEGER NOT NULL, cid TEXT NOT NULL, pid TEXT NOT NULL, name TEXT NOT NULL,
      joined_at TEXT NOT NULL, col INTEGER, row INTEGER, touched_at TEXT,
      PRIMARY KEY (sitting, cid))`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS contributors_order ON contributors (sitting, joined_at)`);
    // Added after the first deploy; on a table that already has them these simply fail.
    for (const col of ['email TEXT', 'proof TEXT']) { try { this.sql.exec(`ALTER TABLE contributors ADD COLUMN ${col}`); } catch (_) {} }
    this.sql.exec(`CREATE INDEX IF NOT EXISTS contributors_proof ON contributors (proof)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS sittings (
      no INTEGER PRIMARY KEY, title TEXT, opened_at TEXT, closed_at TEXT,
      grid BLOB, touches INTEGER, authors INTEGER)`);
    // Everything needed to wake up is in a handful of meta rows, so waking
    // costs the same whether the canvas holds ten touches or ten thousand.
    const m = {};
    for (const r of this.sql.exec(`SELECT k, v FROM meta`)) m[r.k] = r.v;
    this.sitting = m.sitting || 1;
    this.title = m.title || '';
    this.openedAt = m.opened_at || new Date().toISOString();
    this.locked = !!m.locked;
    this.touches = m.touches || 0;
    this.authors = m.authors || 0;
    this.grid = new Float32Array(COLS * ROWS);
    if (m.grid) this.grid.set(new Float32Array(m.grid instanceof ArrayBuffer ? m.grid : new Uint8Array(m.grid).buffer));
    this.max = 0; for (let i = 0; i < this.grid.length; i++) if (this.grid[i] > this.max) this.max = this.grid[i];
    if (!m.sitting) { this.put('sitting', 1); this.put('opened_at', this.openedAt); }
  }

  put(k, v) { this.sql.exec(`INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v`, k, v); }
  saveGrid() {
    this.put('grid', this.grid.buffer.slice(0));
    this.put('touches', this.touches);
    this.put('authors', this.authors);
  }

  applyTouch(col, row, sign) {
    for (let dy = -TOUCH_RADIUS; dy <= TOUCH_RADIUS; dy++) {
      for (let dx = -TOUCH_RADIUS; dx <= TOUCH_RADIUS; dx++) {
        const c = col + dx, r = row + dy;
        if (c < 0 || c >= COLS || r < 0 || r >= ROWS) continue;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist > TOUCH_RADIUS) continue;
        const i = r * COLS + c;
        let v = this.grid[i] + sign * TOUCH_INTENSITY * Math.exp(-(dist * dist) / (TOUCH_RADIUS * 0.6));
        if (v < 1e-6) v = 0;
        this.grid[i] = v;
      }
    }
    this.max = 0; for (let i = 0; i < this.grid.length; i++) if (this.grid[i] > this.max) this.max = this.grid[i];
  }

  publicState() {
    return {
      cols: COLS, rows: ROWS, grid: b64(this.grid), max: this.max,
      touches: this.touches, authors: this.authors,
      sitting: this.sitting, title: this.title, openedAt: this.openedAt, locked: this.locked,
      v: JOIN_VERSION
    };
  }
  who(cid) {
    if (!cid) return null;
    const r = this.sql.exec(`SELECT name, col, row, touched_at AS at FROM contributors WHERE sitting = ? AND cid = ?`, this.sitting, cid).toArray()[0];
    return r ? { name: r.name, touched: r.col !== null, col: r.col, row: r.row, at: r.at } : null;
  }
  broadcast(msg, except) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) { if (ws !== except) { try { ws.send(s); } catch (_) {} } }
  }
  // New names and touches are gathered for a moment and sent together, so a
  // crowd arriving at once costs each phone a few messages a second, not one
  // message per neighbour.
  queue(event) {
    (this.outbox ||= []).push(event);
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      const events = this.outbox; this.outbox = [];
      if (events.length) this.broadcast({ t: 'batch', events });
    }, 120);
  }
  // After anything that rewrites the canvas wholesale, every connection gets
  // a fresh state, with its own standing worked out again.
  resync() {
    const base = this.publicState();
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() || {};
      try { ws.send(JSON.stringify({ t: 'state', ...base, you: this.who(a.cid) })); } catch (_) {}
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const p = url.pathname;

    if (p === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426, headers: CORS });
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ cid: null, addr: request.headers.get('CF-Connecting-IP') || 'local', n: 0, w: Date.now() });
      return new Response(null, { status: 101, webSocket: client });
    }
    if (request.method === 'GET') {
      if (p === '/state') return json(this.publicState(), 200, { 'Cache-Control': 'no-store' });
      if (p === '/registry') return this.registry(url);
      if (p === '/sittings') return json({ current: this.sitting, sittings: this.sql.exec(`SELECT no, title, opened_at AS openedAt, closed_at AS closedAt, touches, authors FROM sittings ORDER BY no DESC`).toArray() });
      if (p.startsWith('/sitting/')) return this.archived(parseInt(p.slice(9), 10));
      if (p === '/export/manifest') return this.manifest(url);
      if (p === '/export/credits') return this.credits(url);
    }
    if (p.startsWith('/admin/')) return this.admin(request, p.slice(7));
    return json({ error: 'not found' }, 404);
  }

  registry(url) {
    const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '200', 10) || 200));
    const before = url.searchParams.get('before');   // joined_at cursor, newest first
    const rows = before
      ? this.sql.exec(`SELECT pid AS id, name, joined_at AS joinedAt, col IS NOT NULL AS touched FROM contributors WHERE sitting = ? AND joined_at < ? ORDER BY joined_at DESC LIMIT ?`, this.sitting, before, limit).toArray()
      : this.sql.exec(`SELECT pid AS id, name, joined_at AS joinedAt, col IS NOT NULL AS touched FROM contributors WHERE sitting = ? ORDER BY joined_at DESC LIMIT ?`, this.sitting, limit).toArray();
    return json({ sitting: this.sitting, authors: this.authors, names: rows, more: rows.length === limit }, 200, { 'Cache-Control': 'no-store' });
  }
  archived(no) {
    if (!Number.isInteger(no)) return json({ error: 'not found' }, 404);
    const s = this.sql.exec(`SELECT no, title, opened_at AS openedAt, closed_at AS closedAt, grid, touches, authors FROM sittings WHERE no = ?`, no).toArray()[0];
    if (!s) return json({ error: 'not found' }, 404);
    const g = new Float32Array(s.grid instanceof ArrayBuffer ? s.grid : new Uint8Array(s.grid).buffer);
    let max = 0; for (let i = 0; i < g.length; i++) if (g[i] > max) max = g[i];
    const names = this.sql.exec(`SELECT name FROM contributors WHERE sitting = ? AND col IS NOT NULL ORDER BY joined_at`, no).toArray().map(r => r.name);
    return json({ cols: COLS, rows: ROWS, grid: b64(g), max, touches: s.touches, authors: s.authors, sitting: s.no, title: s.title, openedAt: s.openedAt, closedAt: s.closedAt, names });
  }
  // The open sitting, or a closed one with ?sitting=N.
  sittingRecord(url) {
    const asked = parseInt(url.searchParams.get('sitting') || '', 10);
    if (!Number.isInteger(asked) || asked === this.sitting) return { no: this.sitting, title: this.title, openedAt: this.openedAt, closedAt: null, touches: this.touches, grid: this.grid };
    const s = this.sql.exec(`SELECT no, title, opened_at AS openedAt, closed_at AS closedAt, grid, touches FROM sittings WHERE no = ?`, asked).toArray()[0];
    if (!s) return null;
    return { ...s, grid: new Float32Array(s.grid instanceof ArrayBuffer ? s.grid : new Uint8Array(s.grid).buffer) };
  }
  // The public record of a sitting. Each co-author's line carries the fingerprint
  // of their claim code, so a kept copy of this file can settle a claim by itself.
  // No email is ever in it.
  manifest(url) {
    const s = this.sittingRecord(url);
    if (!s) return json({ error: 'not found' }, 404);
    const list = this.sql.exec(`SELECT name, joined_at AS joinedAt, col, row, touched_at AS touchedAt, proof FROM contributors WHERE sitting = ? ORDER BY joined_at`, s.no).toArray();
    return json({
      session: { sitting: s.no, title: s.title || 'Untitled Composition', openedAt: s.openedAt, closedAt: s.closedAt, exportedAt: new Date().toISOString(), totalContributors: list.length, totalTouches: s.touches },
      contributors: list,
      statement: `This composition was collectively created by ${list.length} participants. Each contributor listed placed one touch on a shared canvas. All contributors are co-authors of this work.`,
      proof: 'Each "proof" is the SHA-256 of the text "dim-canvas:" followed by that co-author\'s claim code, in capitals with the dashes taken out. Only the co-author holds the code.',
      grid: { cols: COLS, rows: ROWS, data: Array.from(s.grid) }
    }, 200, { 'Content-Disposition': `attachment; filename="miro-sitting-${s.no}.json"` });
  }
  credits(url) {
    const s = this.sittingRecord(url);
    if (!s) return json({ error: 'not found' }, 404);
    const names = this.sql.exec(`SELECT name FROM contributors WHERE sitting = ? ORDER BY joined_at`, s.no).toArray();
    const lines = [s.title || 'Untitled Composition', `Sitting ${s.no}, opened ${s.openedAt.slice(0, 10)}`, '', `${names.length} Co-Authors:`, '', ...names.map((c, i) => `${i + 1}. ${c.name}`), '', `Total touches: ${s.touches}`];
    return new Response(lines.join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="miro-credits-sitting-${s.no}.txt"`, ...CORS } });
  }

  async admin(request, action) {
    const auth = request.headers.get('Authorization') || '';
    if (!this.env.ADMIN_KEY) return json({ error: 'The keeper routes are closed: no ADMIN_KEY is set on the Worker.' }, 403);
    if (!sameKey(auth.replace(/^Bearer\s+/i, ''), this.env.ADMIN_KEY)) return json({ error: 'wrong key' }, 401);
    if (action === 'check' && request.method === 'GET') return json({ ok: true, ...this.publicState(), grid: undefined });
    if (action === 'contacts' && request.method === 'GET') {   // the private side of the registry: who to write to
      const asked = parseInt(new URL(request.url).searchParams.get('sitting') || '', 10);
      const no = Number.isInteger(asked) ? asked : this.sitting;
      const rows = this.sql.exec(`SELECT pid AS id, name, email, joined_at AS joinedAt, col, row, touched_at AS touchedAt, proof IS NOT NULL AS hasCode FROM contributors WHERE sitting = ? ORDER BY joined_at`, no).toArray();
      return json({ sitting: no, contacts: rows }, 200, { 'Cache-Control': 'no-store' });
    }
    if (request.method !== 'POST') return json({ error: 'not found' }, 404);
    let body = {}; try { body = await request.json(); } catch (_) {}

    if (action === 'title') {
      this.title = cleanName(String(body.title || '')).slice(0, 120);
      this.put('title', this.title);
      this.broadcast({ t: 'title', title: this.title });
      return json({ ok: true, title: this.title });
    }
    if (action === 'lock') {          // pause: nobody can join or touch until unlocked
      this.locked = !!body.locked;
      this.put('locked', this.locked ? 1 : 0);
      this.broadcast({ t: 'locked', locked: this.locked });
      return json({ ok: true, locked: this.locked });
    }
    if (action === 'remove') {        // take a name off, and their touch with it
      const r = this.sql.exec(`SELECT cid, col, row FROM contributors WHERE sitting = ? AND pid = ?`, this.sitting, String(body.id || '')).toArray()[0];
      if (!r) return json({ error: 'no such name' }, 404);
      if (r.col !== null) { this.applyTouch(r.col, r.row, -1); this.touches = Math.max(0, this.touches - 1); }
      this.sql.exec(`DELETE FROM contributors WHERE sitting = ? AND cid = ?`, this.sitting, r.cid);
      this.authors = Math.max(0, this.authors - 1);
      this.saveGrid();
      this.resync();
      return json({ ok: true, authors: this.authors, touches: this.touches });
    }
    if (action === 'verify') {        // does this claim code belong to a co-author, in any sitting?
      const code = normalCode(body.code);
      if (code.length < 12) return json({ ok: true, match: null });
      const r = this.sql.exec(`SELECT sitting, name, email, joined_at AS joinedAt, col, row, touched_at AS touchedAt FROM contributors WHERE proof = ?`, await fingerprint(code)).toArray()[0];
      return json({ ok: true, match: r || null }, 200, { 'Cache-Control': 'no-store' });
    }
    if (action === 'close') {         // archive this sitting and open the next
      const closedAt = new Date().toISOString();
      this.sql.exec(`INSERT INTO sittings (no, title, opened_at, closed_at, grid, touches, authors) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        this.sitting, this.title, this.openedAt, closedAt, this.grid.buffer.slice(0), this.touches, this.authors);
      const closed = this.sitting;
      this.sitting += 1; this.title = cleanName(String(body.nextTitle || '')).slice(0, 120);
      this.openedAt = closedAt; this.touches = 0; this.authors = 0; this.max = 0; this.grid.fill(0);
      this.put('sitting', this.sitting); this.put('title', this.title); this.put('opened_at', this.openedAt);
      this.saveGrid();
      this.resync();
      return json({ ok: true, closed, sitting: this.sitting });
    }
    return json({ error: 'not found' }, 404);
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > 1200) return;
    const a = ws.deserializeAttachment() || {};
    const now = Date.now();
    if (now - a.w > 10000) { a.w = now; a.n = 0; }
    if (++a.n > MSGS_PER_10S) { ws.serializeAttachment(a); return; }
    let m; try { m = JSON.parse(raw); } catch (_) { ws.serializeAttachment(a); return; }
    if (!m || typeof m !== 'object') { ws.serializeAttachment(a); return; }
    const send = o => { try { ws.send(JSON.stringify(o)); } catch (_) {} };
    const validCid = typeof m.cid === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(m.cid);

    if (m.t === 'hello') {
      if (validCid) a.cid = m.cid;
      ws.serializeAttachment(a);
      send({ t: 'state', ...this.publicState(), you: this.who(a.cid) });
      return;
    }
    if (m.t === 'join') {
      if (!validCid) { ws.serializeAttachment(a); return send({ t: 'error', code: 'bad-id', msg: 'Something went wrong. Reload the page and try again.' }); }
      a.cid = m.cid; ws.serializeAttachment(a);
      const name = cleanName(m.name);
      if (!name) return send({ t: 'error', code: 'name', msg: 'Please enter a name.' });
      if (this.locked) return send({ t: 'error', code: 'locked', msg: 'The canvas is offline. Come back soon.' });
      const existing = this.who(a.cid);
      if (existing && existing.touched) return send({ t: 'joined', you: existing });   // their place is settled
      // A page loaded before email was asked for sends neither of these.
      if (m.email === undefined || m.proof === undefined) return send({ t: 'error', code: 'old-page', msg: 'This page is out of date. Reload it and try again.' });
      const email = cleanEmail(m.email);
      if (!email) return send({ t: 'error', code: 'email', msg: 'Please enter an email address we can reach you at.' });
      const proof = typeof m.proof === 'string' && /^[0-9a-f]{64}$/.test(m.proof) ? m.proof : '';
      if (!proof) return send({ t: 'error', code: 'proof', msg: 'Something went wrong. Reload the page and try again.' });
      // Fingerprints are public (they are in the manifest), so one copied from another
      // co-author's line must not be accepted: a code stands for exactly one mark.
      if (this.sql.exec(`SELECT 1 FROM contributors WHERE proof = ? AND NOT (sitting = ? AND cid = ?) LIMIT 1`, proof, this.sitting, a.cid).toArray().length) return send({ t: 'error', code: 'proof', msg: 'Something went wrong. Reload the page and try again.' });
      if (existing) {                  // same browser again, before touching: keep their place, allow corrections
        this.sql.exec(`UPDATE contributors SET name = ?, email = ?, proof = ? WHERE sitting = ? AND cid = ?`, name, email, proof, this.sitting, a.cid);
        return send({ t: 'joined', you: this.who(a.cid) });
      }
      const recent = (this.joins.get(a.addr) || []).filter(t => now - t < 3600000);
      const limit = parseInt(this.env.JOINS_PER_HOUR || '', 10) || JOINS_PER_HOUR_PER_ADDRESS;   // override with a JOINS_PER_HOUR variable
      if (recent.length >= limit) return send({ t: 'error', code: 'busy', msg: 'A lot of people have joined from your network in the last hour. Try again later.' });
      recent.push(now); this.joins.set(a.addr, recent);
      const pid = randomId(), joinedAt = new Date().toISOString();
      this.sql.exec(`INSERT INTO contributors (sitting, cid, pid, name, joined_at, email, proof) VALUES (?, ?, ?, ?, ?, ?, ?)`, this.sitting, a.cid, pid, name, joinedAt, email, proof);
      this.authors += 1; this.put('authors', this.authors);
      send({ t: 'joined', you: { name, touched: false, col: null, row: null, at: null } });
      this.queue({ t: 'author', id: pid, name, joinedAt, authors: this.authors });
      return;
    }
    if (m.t === 'touch') {
      ws.serializeAttachment(a);
      if (!Number.isInteger(m.col) || !Number.isInteger(m.row) || m.col < 0 || m.col >= COLS || m.row < 0 || m.row >= ROWS) return;
      if (this.locked) return send({ t: 'error', code: 'locked', msg: 'The canvas is offline. Come back soon.' });
      const me = this.who(a.cid);
      if (!me) return send({ t: 'error', code: 'not-joined', msg: 'Join with your name first.' });
      if (me.touched) return send({ t: 'error', code: 'touched', msg: 'You have already placed your touch.' });
      const at = new Date().toISOString();
      this.sql.exec(`UPDATE contributors SET col = ?, row = ?, touched_at = ? WHERE sitting = ? AND cid = ?`, m.col, m.row, at, this.sitting, a.cid);
      this.applyTouch(m.col, m.row, +1);
      this.touches += 1;
      this.saveGrid();
      send({ t: 'placed', col: m.col, row: m.row, at });
      this.queue({ t: 'touch', col: m.col, row: m.row, name: me.name, touches: this.touches, max: this.max });
      return;
    }
    ws.serializeAttachment(a);
  }

  async webSocketClose(ws, code) {
    try { ws.close(code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code) ? code : 1000); } catch (_) {}
  }
  async webSocketError(ws) { try { ws.close(1011); } catch (_) {} }
}
