// Standing Miro canvas: Democracy in Music.
//
// One Durable Object ("Canvas") holds a single shared canvas. Anyone may join
// with a name and an email and place one touch. The canvas stays open for as
// long as its steward likes; closing it archives the sitting (terrain, title,
// co-authors) and opens a fresh one.
//
// The name is public. The email is private: it is only ever sent to the steward.
// Each co-author also holds a claim code that their browser made up. The server
// is given only its SHA-256 fingerprint, so it can check a code but not show one.
//
// When a RESEND_API_KEY secret is set on the Worker, an email has to be confirmed
// before a touch can be locked in: joining sends a link, and one email address can
// place one touch in a sitting. Without the secret nothing is sent and nothing has
// to be confirmed, which is how the tests and a local copy run.
//
// Public:   GET /state  /registry  /sittings  /sitting/N  /export/manifest
//           /export/credits  /healthz   POST /confirm   WebSocket: /ws
// Steward:  POST /admin/{title,lock,remove,close,verify,confirm}   GET /admin/{check,people,contacts}
//           (header "Authorization: Bearer <ADMIN_KEY>"; set ADMIN_KEY as a
//           secret on the Worker. Without it the steward routes are closed.)

import { DurableObject } from 'cloudflare:workers';

const COLS = 64, ROWS = 24;            // same grid as the single-player Miro
const TOUCH_RADIUS = 3, TOUCH_INTENSITY = 1.0;
const NAME_MAX = 60, EMAIL_MAX = 254;
const JOIN_VERSION = 3;                // 2: joining needs an email and a claim-code fingerprint. 3: and the terms the page showed
// Each sitting makes one work, numbered in order. The terms are what a person agrees
// to by joining; the version they saw is kept with their name. Change the text only
// together with TERMS_VERSION, so that the record of who agreed to what stays true.
const WORK = n => 'Standing Canvas No. ' + n;
const TERMS_VERSION = 2;               // 2: says what "money" means and how it is shared
// Every version anyone could have agreed to stays here, word for word. "text" is what the
// join card shows; "note" is its footnote; "more" is the part the manual carries in full.
// (Version 1 calls the steward "the keeper". It was live, so it stays as it was written.)
const TERMS_BY_VERSION = {
  1: n => ({ text: `By joining, you become one of the co-authors of ${WORK(n)}. Anyone may share and reuse the finished work non-commercially, with credit to "the co-authors of ${WORK(n)}". Commercial use needs the agreement of the keeper, Samuel Vance-Law or a successor he names, given on behalf of all co-authors. Any money it brings is divided equally among the co-authors of that work.` }),
  2: n => ({
    text: `By joining, you agree to these terms. Once you lock in a touch, you are one of the co-authors of ${WORK(n)}. Anyone may share and reuse the finished work non-commercially, with credit to "the co-authors of ${WORK(n)}". Commercial use needs the agreement of the steward, Samuel Vance-Law or a successor he names, given on behalf of all co-authors. Any money* it brings is divided equally among the co-authors of that work.`,
    note: 'What counts as money, and how it is shared, is set out in the manual under "The terms". It is part of what you agree to.',
    more: [
      `Money means what is actually received for commercial use of ${WORK(n)}, after the direct costs of collecting it and paying it out: payment and transfer fees, and any tax the steward must pay on receiving it.`,
      'The steward takes no fee. A steward who is also a co-author gets one share, the same as everyone else.',
      'What is left is divided equally among the co-authors: the people who locked in a touch on that work. Each co-author is responsible for any tax on their own share.',
      'A share is paid once it is worth more than it costs to send. Until then the steward holds it for that co-author.',
      'The steward writes to each co-author at the email they joined with. A share not claimed within two years of that message is divided among the other co-authors.'
    ]
  })
};
const termsOf = (v, n) => { const f = TERMS_BY_VERSION[v]; if (!f) return null; const t = f(n); return { v, text: t.text, note: t.note || '', more: t.more || [] }; };
const TERMS = n => termsOf(TERMS_VERSION, n);
const MAIL_API = 'https://api.resend.com/emails';
const MAIL_FROM = 'Democracy in Music <canvas@democracyinmusic.com>';
const SITE_URL = 'https://democracyinmusic.com';
const MAILS_PER_DAY = 90;              // all confirmation emails in 24 hours (the free sending plan stops at 100)
const MAILS_PER_ADDRESS_PER_DAY = 3;   // to any one email address, whoever asks
const MAILS_PER_PERSON = 5;            // to one co-author in one sitting
const RESEND_WAIT_MS = 60000;          // between two emails to the same co-author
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
// One mailbox, one touch: the same address written another way counts as the same
// address. Case is ignored, a "+tag" is dropped, and Gmail's dots are dropped.
function emailKey(email) {
  const at = email.lastIndexOf('@');
  let local = email.slice(0, at).toLowerCase(), domain = email.slice(at + 1).toLowerCase();
  local = local.split('+')[0];
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return local + '@' + domain;
}
// Enough of the address for its owner to recognise it, and no more.
function emailHint(email) {
  const at = String(email || '').lastIndexOf('@');
  return at < 1 ? '' : email[0] + '\u2022\u2022\u2022' + email.slice(at);
}
async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join('');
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
    // ekey: the email as emailKey() reads it.  verified: 1 once the link was followed.
    // vhash: SHA-256 of the newest confirmation token.  vsent, vcount: when the last
    // email went to this co-author, and how many have.
    for (const col of ['email TEXT', 'proof TEXT', 'ekey TEXT', 'verified INTEGER', 'vhash TEXT', 'vsent INTEGER', 'vcount INTEGER', 'terms INTEGER']) { try { this.sql.exec(`ALTER TABLE contributors ADD COLUMN ${col}`); } catch (_) {} }
    this.sql.exec(`CREATE INDEX IF NOT EXISTS contributors_proof ON contributors (proof)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS contributors_ekey ON contributors (ekey)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS contributors_vhash ON contributors (vhash)`);
    // When each confirmation email went out, and to which address (kept as a hash), for the daily limits.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS mail_log (h TEXT NOT NULL, at INTEGER NOT NULL)`);
    this.sql.exec(`CREATE INDEX IF NOT EXISTS mail_log_h ON mail_log (h)`);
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
    // A co-author is someone with a touch locked in. Counted from the record, so a count kept by earlier code cannot linger.
    this.authors = this.sql.exec(`SELECT COUNT(*) AS n FROM contributors WHERE sitting = ? AND col IS NOT NULL`, this.sitting).one().n;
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
      v: JOIN_VERSION, confirm: this.mailOn(),
      work: WORK(this.sitting), terms: TERMS(this.sitting)
    };
  }
  mailOn() { return !!this.env.RESEND_API_KEY; }
  who(cid) {
    if (!cid) return null;
    const r = this.sql.exec(`SELECT pid, name, col, row, touched_at AS at, email, verified, terms FROM contributors WHERE sitting = ? AND cid = ?`, this.sitting, cid).toArray()[0];
    if (!r) return null;
    const you = { id: r.pid, name: r.name, touched: r.col !== null, col: r.col, row: r.row, at: r.at, terms: r.terms || null };
    if (r.terms && r.terms !== TERMS_VERSION) you.agreed = termsOf(r.terms, this.sitting);   // an earlier version: its own words, for their receipt
    if (this.mailOn()) { you.verified = r.verified === 1 || r.col !== null; you.emailHint = emailHint(r.email); }
    return you;
  }
  // Every open page of one co-author (they may have the canvas open twice).
  tell(cid, msg) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) { if ((ws.deserializeAttachment() || {}).cid === cid) { try { ws.send(s); } catch (_) {} } }
  }

  // Send the confirmation link to a co-author of the open sitting who has not
  // confirmed yet. The email carries nothing a stranger typed: no name, only the link.
  async sendConfirmation(cid) {
    const r = this.sql.exec(`SELECT email, ekey, verified, vsent, vcount, col FROM contributors WHERE sitting = ? AND cid = ?`, this.sitting, cid).toArray()[0];
    if (!r || !r.email || r.verified === 1 || r.col !== null) return { ok: false, code: 'nothing', msg: 'There is nothing to confirm.' };
    const now = Date.now(), day = now - 86400000;
    if (r.vsent && now - r.vsent < (parseInt(this.env.RESEND_WAIT_MS || '', 10) || RESEND_WAIT_MS)) return { ok: false, code: 'wait', msg: 'We sent it a moment ago. Give it a minute and check your spam folder.' };
    if ((r.vcount || 0) >= MAILS_PER_PERSON) return { ok: false, code: 'limit', msg: 'No more emails can go to this address. Check spam, or join with another address.' };
    const h = await sha256('dim-mail:' + (r.ekey || emailKey(r.email)));
    this.sql.exec(`DELETE FROM mail_log WHERE at < ?`, now - 2 * 86400000);
    if (this.sql.exec(`SELECT COUNT(*) AS n FROM mail_log WHERE h = ? AND at > ?`, h, day).one().n >= MAILS_PER_ADDRESS_PER_DAY) return { ok: false, code: 'limit', msg: 'No more emails can go to this address today. Check spam, or try tomorrow.' };
    const cap = parseInt(this.env.MAILS_PER_DAY || '', 10) || MAILS_PER_DAY;
    if (this.sql.exec(`SELECT COUNT(*) AS n FROM mail_log WHERE at > ?`, day).one().n >= cap) return { ok: false, code: 'quota', msg: 'No more confirmation emails can go out today. Come back tomorrow and press RESEND.' };
    const token = randomId(20);
    this.sql.exec(`UPDATE contributors SET vhash = ?, vsent = ?, vcount = ?, ekey = ? WHERE sitting = ? AND cid = ?`, await sha256('dim-confirm:' + token), now, (r.vcount || 0) + 1, r.ekey || emailKey(r.email), this.sitting, cid);
    this.sql.exec(`INSERT INTO mail_log (h, at) VALUES (?, ?)`, h, now);
    const link = (this.env.SITE_URL || SITE_URL).replace(/\/+$/, '') + '/canvas?confirm=' + token;
    const work = WORK(this.sitting);
    const text = `You joined ${work} at democracyinmusic.com, a single artwork made by everyone who adds a touch to it.\n\nFollow this link to confirm your email address. Your touch can then be locked in.\n\n${link}\n\nIf you did not join, ignore this message and nothing will happen.\n\nDemocracy in Music`;
    const html = `<div style="font-family:Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#15140F;max-width:480px"><p>You joined ${work} at democracyinmusic.com, a single artwork made by everyone who adds a touch to it.</p><p>Confirm your email address, and your touch can then be locked in.</p><p style="margin:22px 0"><a href="${link}" style="background:#15140F;color:#F3EEDF;padding:11px 18px;text-decoration:none;font-weight:bold;letter-spacing:1px">CONFIRM MY EMAIL</a></p><p style="color:#4A463E;font-size:13px">Or paste this into your browser:<br>${link}</p><p style="color:#4A463E;font-size:13px">If you did not join, ignore this message and nothing will happen.</p><p>Democracy in Music</p></div>`;
    const mail = { from: this.env.MAIL_FROM || MAIL_FROM, to: [r.email], subject: 'Confirm your email for ' + work, text, html };
    if (this.env.MAIL_REPLY_TO) mail.reply_to = this.env.MAIL_REPLY_TO;
    try {
      const res = await fetch(this.env.MAIL_API || MAIL_API, { method: 'POST', headers: { Authorization: 'Bearer ' + this.env.RESEND_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(mail) });
      if (!res.ok) { console.error('confirmation email refused, status ' + res.status); return { ok: false, code: 'send', msg: 'The confirmation email could not be sent. Check the address, or press RESEND in a minute.' }; }
    } catch (e) {
      console.error('confirmation email failed: ' + (e && e.name));
      return { ok: false, code: 'send', msg: 'The confirmation email could not be sent. Press RESEND in a minute.' };
    }
    return { ok: true, msg: 'Sent. Look in your inbox and your spam folder.' };
  }
  // The link in the email was followed.
  async confirm(request) {
    let body = {}; try { body = await request.json(); } catch (_) {}
    const token = typeof body.token === 'string' && /^[0-9a-f]{40}$/.test(body.token) ? body.token : '';
    const r = token && this.sql.exec(`SELECT sitting, cid, col FROM contributors WHERE vhash = ?`, await sha256('dim-confirm:' + token)).toArray()[0];
    if (!r) return json({ ok: false, error: 'That confirmation link is no longer valid. Press RESEND on the canvas for a new one.' }, 404, { 'Cache-Control': 'no-store' });
    this.sql.exec(`UPDATE contributors SET verified = 1 WHERE sitting = ? AND cid = ?`, r.sitting, r.cid);
    if (r.sitting === this.sitting) this.tell(r.cid, { t: 'verified', you: this.who(r.cid) });
    return json({ ok: true, sitting: r.sitting, open: r.sitting === this.sitting, touched: r.col !== null }, 200, { 'Cache-Control': 'no-store' });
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
    if (p === '/confirm' && request.method === 'POST') return this.confirm(request);
    if (p.startsWith('/admin/')) return this.admin(request, p.slice(7));
    return json({ error: 'not found' }, 404);
  }

  registry(url) {
    const limit = Math.max(1, Math.min(500, parseInt(url.searchParams.get('limit') || '200', 10) || 200));
    const before = url.searchParams.get('before');   // touched_at cursor, newest first. Only people with a touch locked in are listed.
    const rows = before
      ? this.sql.exec(`SELECT pid AS id, name, touched_at AS at, 1 AS touched FROM contributors WHERE sitting = ? AND col IS NOT NULL AND touched_at < ? ORDER BY touched_at DESC LIMIT ?`, this.sitting, before, limit).toArray()
      : this.sql.exec(`SELECT pid AS id, name, touched_at AS at, 1 AS touched FROM contributors WHERE sitting = ? AND col IS NOT NULL ORDER BY touched_at DESC LIMIT ?`, this.sitting, limit).toArray();
    return json({ sitting: this.sitting, authors: this.authors, names: rows, more: rows.length === limit }, 200, { 'Cache-Control': 'no-store' });
  }
  archived(no) {
    if (!Number.isInteger(no)) return json({ error: 'not found' }, 404);
    const s = this.sql.exec(`SELECT no, title, opened_at AS openedAt, closed_at AS closedAt, grid, touches, authors FROM sittings WHERE no = ?`, no).toArray()[0];
    if (!s) return json({ error: 'not found' }, 404);
    const g = new Float32Array(s.grid instanceof ArrayBuffer ? s.grid : new Uint8Array(s.grid).buffer);
    let max = 0; for (let i = 0; i < g.length; i++) if (g[i] > max) max = g[i];
    const names = this.sql.exec(`SELECT name FROM contributors WHERE sitting = ? AND col IS NOT NULL ORDER BY joined_at`, no).toArray().map(r => r.name);
    return json({ cols: COLS, rows: ROWS, grid: b64(g), max, touches: s.touches, authors: s.authors, sitting: s.no, work: WORK(s.no), title: s.title, openedAt: s.openedAt, closedAt: s.closedAt, names });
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
    const list = this.sql.exec(`SELECT name, joined_at AS joinedAt, col, row, touched_at AS touchedAt, proof, terms FROM contributors WHERE sitting = ? AND col IS NOT NULL ORDER BY touched_at`, s.no).toArray();   // co-authors only: the people with a touch locked in
    // Every version of the terms that someone on this work agreed to, and the current one while the work is open.
    const versions = [...new Set(list.map(c => c.terms).filter(Boolean).concat(s.closedAt ? [] : [TERMS_VERSION]))].sort((x, y) => x - y)
      .map(v => termsOf(v, s.no)).filter(Boolean).map(t => ({ version: t.v, text: t.text, footnote: t.note, more: t.more }));
    return json({
      session: { sitting: s.no, work: WORK(s.no), title: s.title || WORK(s.no), openedAt: s.openedAt, closedAt: s.closedAt, exportedAt: new Date().toISOString(), totalContributors: list.length, totalTouches: s.touches },
      contributors: list,
      statement: `${WORK(s.no)} was made by ${list.length} ${list.length === 1 ? 'person' : 'people'}. Each one listed locked in one touch on a shared canvas, and together they are the co-authors of this work. Anyone who joined without locking in a touch is not listed.`,
      terms: { versions, note: 'Each co-author\'s line carries the version of the terms they agreed to, or null if they joined before there were terms. "more" is the part of a version that the manual carries in full.' },
      proof: 'Each "proof" is the SHA-256 of the text "dim-canvas:" followed by that co-author\'s claim code, in capitals with the dashes taken out. Only the co-author holds the code.',
      grid: { cols: COLS, rows: ROWS, data: Array.from(s.grid) }
    }, 200, { 'Content-Disposition': `attachment; filename="miro-sitting-${s.no}.json"` });
  }
  credits(url) {
    const s = this.sittingRecord(url);
    if (!s) return json({ error: 'not found' }, 404);
    const names = this.sql.exec(`SELECT name FROM contributors WHERE sitting = ? AND col IS NOT NULL ORDER BY touched_at`, s.no).toArray();
    const lines = [WORK(s.no) + (s.title ? ': ' + s.title : ''), `Opened ${s.openedAt.slice(0, 10)}`, '', `${names.length} Co-Author${names.length === 1 ? '' : 's'}:`, '', ...names.map((c, i) => `${i + 1}. ${c.name}`), '', `Total touches: ${s.touches}`];
    return new Response(lines.join('\n'), { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename="miro-credits-sitting-${s.no}.txt"`, ...CORS } });
  }

  async admin(request, action) {
    const auth = request.headers.get('Authorization') || '';
    if (!this.env.ADMIN_KEY) return json({ error: 'The steward routes are closed: no ADMIN_KEY is set on the Worker.' }, 403);
    if (!sameKey(auth.replace(/^Bearer\s+/i, ''), this.env.ADMIN_KEY)) return json({ error: 'wrong key' }, 401);
    if (action === 'check' && request.method === 'GET') {
      const mail = this.mailOn() ? { sentToday: this.sql.exec(`SELECT COUNT(*) AS n FROM mail_log WHERE at > ?`, Date.now() - 86400000).one().n, dailyLimit: parseInt(this.env.MAILS_PER_DAY || '', 10) || MAILS_PER_DAY } : null;
      return json({ ok: true, ...this.publicState(), grid: undefined, mail });
    }
    if (action === 'people' && request.method === 'GET') {     // everyone who joined this sitting, co-author or not, without emails
      const q = new URL(request.url).searchParams;
      const limit = Math.max(1, Math.min(500, parseInt(q.get('limit') || '200', 10) || 200)), before = q.get('before');   // joined_at cursor, newest first
      const rows = before
        ? this.sql.exec(`SELECT pid AS id, name, joined_at AS joinedAt, col IS NOT NULL AS touched FROM contributors WHERE sitting = ? AND joined_at < ? ORDER BY joined_at DESC LIMIT ?`, this.sitting, before, limit).toArray()
        : this.sql.exec(`SELECT pid AS id, name, joined_at AS joinedAt, col IS NOT NULL AS touched FROM contributors WHERE sitting = ? ORDER BY joined_at DESC LIMIT ?`, this.sitting, limit).toArray();
      return json({ sitting: this.sitting, names: rows, more: rows.length === limit }, 200, { 'Cache-Control': 'no-store' });
    }
    if (action === 'contacts' && request.method === 'GET') {   // the private side of the registry: who to write to
      const asked = parseInt(new URL(request.url).searchParams.get('sitting') || '', 10);
      const no = Number.isInteger(asked) ? asked : this.sitting;
      const rows = this.sql.exec(`SELECT pid AS id, name, email, joined_at AS joinedAt, col, row, touched_at AS touchedAt, proof IS NOT NULL AS hasCode, verified IS 1 AS confirmed, terms FROM contributors WHERE sitting = ? ORDER BY joined_at`, no).toArray();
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
      if (r.col !== null) { this.applyTouch(r.col, r.row, -1); this.touches = Math.max(0, this.touches - 1); this.authors = Math.max(0, this.authors - 1); }
      this.sql.exec(`DELETE FROM contributors WHERE sitting = ? AND cid = ?`, this.sitting, r.cid);
      this.saveGrid();
      this.resync();
      return json({ ok: true, authors: this.authors, touches: this.touches });
    }
    if (action === 'confirm') {       // the steward vouches for an email whose link never arrived
      const r = this.sql.exec(`SELECT cid FROM contributors WHERE sitting = ? AND pid = ?`, this.sitting, String(body.id || '')).toArray()[0];
      if (!r) return json({ error: 'no such name' }, 404);
      this.sql.exec(`UPDATE contributors SET verified = 1 WHERE sitting = ? AND cid = ?`, this.sitting, r.cid);
      this.tell(r.cid, { t: 'verified', you: this.who(r.cid) });
      return json({ ok: true });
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
      // Someone who joined before emails were confirmed, and has not locked a touch in, is sent their link now.
      if (this.mailOn() && a.cid) {
        const r = this.sql.exec(`SELECT col, verified, vcount FROM contributors WHERE sitting = ? AND cid = ?`, this.sitting, a.cid).toArray()[0];
        if (r && r.col === null && r.verified !== 1 && !r.vcount && !this.locked) send({ t: 'mail', ...(await this.sendConfirmation(a.cid)) });
      }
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
      // A page loaded before email was asked for sends neither of these, and one loaded
      // before there were terms cannot have shown them: nobody joins without having seen them.
      if (m.email === undefined || m.proof === undefined || m.terms !== TERMS_VERSION) return send({ t: 'error', code: 'old-page', msg: 'This page is out of date. Reload it and try again.' });
      const email = cleanEmail(m.email);
      if (!email) return send({ t: 'error', code: 'email', msg: 'Please enter an email address we can reach you at.' });
      const proof = typeof m.proof === 'string' && /^[0-9a-f]{64}$/.test(m.proof) ? m.proof : '';
      if (!proof) return send({ t: 'error', code: 'proof', msg: 'Something went wrong. Reload the page and try again.' });
      // Fingerprints are public (they are in the manifest), so one copied from another
      // co-author's line must not be accepted: a code stands for exactly one mark.
      if (this.sql.exec(`SELECT 1 FROM contributors WHERE proof = ? AND NOT (sitting = ? AND cid = ?) LIMIT 1`, proof, this.sitting, a.cid).toArray().length) return send({ t: 'error', code: 'proof', msg: 'Something went wrong. Reload the page and try again.' });
      const ekey = emailKey(email);
      // Someone who confirmed this address from this browser in an earlier sitting is not asked again.
      const known = () => this.mailOn() && this.sql.exec(`SELECT 1 FROM contributors WHERE ekey = ? AND cid = ? AND verified = 1 LIMIT 1`, ekey, a.cid).toArray().length ? 1 : 0;
      if (existing) {                  // same browser again, before touching: keep their place, allow corrections
        const was = this.sql.exec(`SELECT ekey, verified FROM contributors WHERE sitting = ? AND cid = ?`, this.sitting, a.cid).one();
        const verified = was.ekey === ekey && was.verified === 1 ? 1 : known();
        this.sql.exec(`UPDATE contributors SET name = ?, email = ?, proof = ?, ekey = ?, verified = ?, terms = ? WHERE sitting = ? AND cid = ?`, name, email, proof, ekey, verified, TERMS_VERSION, this.sitting, a.cid);
        if (was.ekey !== ekey) this.sql.exec(`UPDATE contributors SET vhash = NULL, vsent = NULL WHERE sitting = ? AND cid = ?`, this.sitting, a.cid);   // a link sent to the old address no longer counts
        send({ t: 'joined', you: this.who(a.cid) });
        if (this.mailOn() && !verified) send({ t: 'mail', ...(await this.sendConfirmation(a.cid)) });
        return;
      }
      const recent = (this.joins.get(a.addr) || []).filter(t => now - t < 3600000);
      const limit = parseInt(this.env.JOINS_PER_HOUR || '', 10) || JOINS_PER_HOUR_PER_ADDRESS;   // override with a JOINS_PER_HOUR variable
      if (recent.length >= limit) return send({ t: 'error', code: 'busy', msg: 'A lot of people have joined from your network in the last hour. Try again later.' });
      recent.push(now); this.joins.set(a.addr, recent);
      const pid = randomId(), joinedAt = new Date().toISOString();
      const verified = known();
      this.sql.exec(`INSERT INTO contributors (sitting, cid, pid, name, joined_at, email, proof, ekey, verified, terms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, this.sitting, a.cid, pid, name, joinedAt, email, proof, ekey, verified, TERMS_VERSION);
      send({ t: 'joined', you: this.who(a.cid) });   // joined, but not yet a co-author: that comes with a locked-in touch
      if (this.mailOn() && !verified) send({ t: 'mail', ...(await this.sendConfirmation(a.cid)) });
      return;
    }
    if (m.t === 'agree') {             // someone who joined before these terms has now been shown them
      ws.serializeAttachment(a);
      const me = this.who(a.cid);
      if (!me || m.terms !== TERMS_VERSION) return;
      if (!me.touched && me.terms !== TERMS_VERSION) this.sql.exec(`UPDATE contributors SET terms = ? WHERE sitting = ? AND cid = ?`, TERMS_VERSION, this.sitting, a.cid);
      return send({ t: 'agreed', you: this.who(a.cid) });
    }
    if (m.t === 'resend') {            // the confirmation email, once more
      ws.serializeAttachment(a);
      if (!this.mailOn() || !a.cid) return;
      if (this.locked) return send({ t: 'error', code: 'locked', msg: 'The canvas is offline. Come back soon.' });
      return send({ t: 'mail', ...(await this.sendConfirmation(a.cid)) });
    }
    if (m.t === 'touch') {
      ws.serializeAttachment(a);
      if (!Number.isInteger(m.col) || !Number.isInteger(m.row) || m.col < 0 || m.col >= COLS || m.row < 0 || m.row >= ROWS) return;
      if (this.locked) return send({ t: 'error', code: 'locked', msg: 'The canvas is offline. Come back soon.' });
      const me = this.who(a.cid);
      if (!me) return send({ t: 'error', code: 'not-joined', msg: 'Join with your name first.' });
      if (me.touched) return send({ t: 'error', code: 'touched', msg: 'You have already placed your touch.' });
      if (me.terms !== TERMS_VERSION) return send({ t: 'error', code: 'terms', msg: 'Reload the page and read the terms before you lock in a touch.' });
      if (this.mailOn()) {
        if (!me.verified) return send({ t: 'error', code: 'unconfirmed', msg: 'Confirm your email first. We sent you a link.' });
        const mine = this.sql.exec(`SELECT ekey FROM contributors WHERE sitting = ? AND cid = ?`, this.sitting, a.cid).one().ekey;
        if (mine && this.sql.exec(`SELECT 1 FROM contributors WHERE ekey = ? AND sitting = ? AND col IS NOT NULL AND cid != ? LIMIT 1`, mine, this.sitting, a.cid).toArray().length) return send({ t: 'error', code: 'email-used', msg: 'This email address has already placed a touch in this sitting.' });
      }
      const at = new Date().toISOString();
      this.sql.exec(`UPDATE contributors SET col = ?, row = ?, touched_at = ? WHERE sitting = ? AND cid = ?`, m.col, m.row, at, this.sitting, a.cid);
      this.applyTouch(m.col, m.row, +1);
      this.touches += 1; this.authors += 1;
      this.saveGrid();
      send({ t: 'placed', col: m.col, row: m.row, at });
      this.queue({ t: 'touch', col: m.col, row: m.row, name: me.name, touches: this.touches, max: this.max });
      this.queue({ t: 'author', id: me.id, name: me.name, at, authors: this.authors });   // now a co-author, and on the public list
      return;
    }
    ws.serializeAttachment(a);
  }

  async webSocketClose(ws, code) {
    try { ws.close(code >= 1000 && code < 5000 && ![1004, 1005, 1006, 1015].includes(code) ? code : 1000); } catch (_) {}
  }
  async webSocketError(ws) { try { ws.close(1011); } catch (_) {} }
}
