'use strict';
/*
 * App Store server — Node.js only, no npm packages needed.
 * Storage: local disk (default) or Supabase Storage (set SUPABASE_URL + SUPABASE_SERVICE_KEY).
 */
const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Readable, Transform, pipeline } = require('stream');
const { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
// Normally the website files live in ./public. If they were uploaded next to server.js
// (flat layout, easier on phones), serve only the three site files from the root.
const HAS_PUBLIC = fs.existsSync(path.join(__dirname, 'public', 'index.html'));
const PUBLIC_DIR = HAS_PUBLIC ? path.join(__dirname, 'public') : __dirname;
const FLAT_ALLOWED = new Set(['index.html', 'style.css', 'app.js']);
const MAX_APK_MB = Number(process.env.MAX_APK_MB) || 200;
const MAX_APK = MAX_APK_MB * 1024 * 1024;
const MAX_LOGO = 2 * 1024 * 1024;
const SESSION_MS = 30 * 24 * 3600 * 1000;
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_SERVICE_KEY || '';
const SB_BUCKET = process.env.SUPABASE_BUCKET || 'appstore';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* ------------------------------------------------------------------ storage */

function localAdapter() {
  const root = path.join(DATA_DIR, 'files');
  const full = (key) => {
    const p = path.join(root, key);
    if (!p.startsWith(root + path.sep)) throw new Error('bad key');
    return p;
  };
  const tmpName = (f) => f + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  return {
    name: 'local disk (' + root + ')',
    supportsRange: true,
    async init() { await fsp.mkdir(root, { recursive: true }); },
    async putBuffer(key, buf) {
      const f = full(key);
      await fsp.mkdir(path.dirname(f), { recursive: true });
      const tmp = tmpName(f);
      await fsp.writeFile(tmp, buf);
      await fsp.rename(tmp, f);
    },
    async putStream(key, stream) {
      const f = full(key);
      await fsp.mkdir(path.dirname(f), { recursive: true });
      const tmp = tmpName(f);
      try {
        await new Promise((resolve, reject) =>
          pipeline(stream, fs.createWriteStream(tmp), (err) => (err ? reject(err) : resolve())));
      } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
      await fsp.rename(tmp, f);
    },
    async getBuffer(key) {
      try { return await fsp.readFile(full(key)); }
      catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    },
    async getStream(key, range) {
      const f = full(key);
      let st;
      try { st = await fsp.stat(f); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
      let start = 0, end = st.size - 1, partial = false;
      const m = range && /^bytes=(\d*)-(\d*)$/.exec(range);
      if (m && (m[1] || m[2])) {
        if (m[1] === '') start = Math.max(0, st.size - Number(m[2]));
        else { start = Number(m[1]); if (m[2] !== '') end = Math.min(end, Number(m[2])); }
        if (start > end || start >= st.size) return { unsatisfiable: true, size: st.size };
        partial = true;
      }
      return { stream: fs.createReadStream(f, { start, end }), size: st.size, start, end, partial };
    },
    async remove(key) { await fsp.rm(full(key), { force: true }); },
  };
}

function supabaseAdapter() {
  // new-style keys (sb_secret_...) go in the apikey header only; old JWT service_role keys also work as Bearer
  const auth = SB_KEY.startsWith('sb_') ? { apikey: SB_KEY } : { Authorization: 'Bearer ' + SB_KEY, apikey: SB_KEY };
  const enc = (key) => key.split('/').map(encodeURIComponent).join('/');
  const putUrl = (key) => `${SB_URL}/storage/v1/object/${SB_BUCKET}/${enc(key)}`;
  const getUrl = (key) => `${SB_URL}/storage/v1/object/authenticated/${SB_BUCKET}/${enc(key)}`;
  const fail = async (what, r) => { throw new Error(`Supabase ${what} failed: ${r.status} ${await r.text()}`); };
  const isMissing = async (r) => r.status === 404 || (r.status === 400 && /not.?found/i.test(await r.clone().text()));
  return {
    name: 'Supabase Storage (bucket "' + SB_BUCKET + '")',
    supportsRange: false,
    async init() {
      const r = await fetch(`${SB_URL}/storage/v1/bucket`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: SB_BUCKET, name: SB_BUCKET, public: false }),
      });
      if (!r.ok) {
        const t = await r.text();
        if (!/already exists|duplicate/i.test(t)) throw new Error(`Supabase bucket error: ${r.status} ${t}`);
      }
    },
    async putBuffer(key, buf, type) {
      const r = await fetch(putUrl(key), {
        method: 'POST',
        headers: { ...auth, 'Content-Type': type || 'application/octet-stream', 'x-upsert': 'true' },
        body: buf,
      });
      if (!r.ok) await fail('upload', r);
    },
    async putStream(key, stream, size, type) {
      const r = await fetch(putUrl(key), {
        method: 'POST',
        headers: {
          ...auth, 'Content-Type': type || 'application/octet-stream',
          'x-upsert': 'true', 'Content-Length': String(size),
        },
        body: Readable.toWeb(stream),
        duplex: 'half',
      });
      if (!r.ok) await fail('upload', r);
    },
    async getBuffer(key) {
      const r = await fetch(getUrl(key), { headers: auth });
      if (!r.ok) { if (await isMissing(r)) return null; await fail('download', r); }
      return Buffer.from(await r.arrayBuffer());
    },
    async getStream(key) {
      const r = await fetch(getUrl(key), { headers: auth });
      if (!r.ok) { if (await isMissing(r)) return null; await fail('download', r); }
      const size = Number(r.headers.get('content-length')) || 0;
      return { stream: Readable.fromWeb(r.body), size, start: 0, end: size - 1, partial: false };
    },
    async remove(key) {
      await fetch(`${SB_URL}/storage/v1/object/${SB_BUCKET}/${enc(key)}`, { method: 'DELETE', headers: auth });
    },
  };
}

const storage = SB_URL && SB_KEY ? supabaseAdapter() : localAdapter();

/* ----------------------------------------------------------------- database */

let db = { users: [], apps: [], sessions: [] };
let saveChain = Promise.resolve();
// Every call snapshots the data now and writes snapshots strictly in order.
function saveDb() {
  const snapshot = Buffer.from(JSON.stringify(db));
  saveChain = saveChain.catch(() => {}).then(() => storage.putBuffer('db.json', snapshot, 'application/json'));
  return saveChain;
}
let lazyTimer = null;
function lazySave() {
  if (lazyTimer) return;
  lazyTimer = setTimeout(() => { lazyTimer = null; saveDb().catch((e) => console.error('save failed', e.message)); }, 15000);
}
async function loadDb() {
  const buf = await storage.getBuffer('db.json');
  if (buf) db = JSON.parse(buf.toString('utf8'));
  db.users = db.users || []; db.apps = db.apps || []; db.sessions = db.sessions || [];
}

/* ------------------------------------------------------------------ helpers */

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const newId = () => crypto.randomBytes(8).toString('hex');
const now = () => new Date().toISOString();
const nameKeyOf = (n) => n.normalize('NFC').toLowerCase();

function send(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store' });
  res.end(body);
}

function readJson(req, limit = 3 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, 'ডাটা অনেক বড়')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new HttpError(400, 'ভুল ডাটা')); }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function clientIp(req) {
  if (TRUST_PROXY && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

const attempts = new Map();
function rateLimit(req, limit = 12, windowMs = 10 * 60 * 1000) {
  const ip = clientIp(req), t = Date.now();
  const list = (attempts.get(ip) || []).filter((x) => t - x < windowMs);
  if (list.length >= limit) throw new HttpError(429, 'অনেকবার চেষ্টা করেছেন, কিছুক্ষণ পর আবার চেষ্টা করুন');
  list.push(t); attempts.set(ip, list);
}
setInterval(() => { const t = Date.now(); for (const [k, v] of attempts) if (!v.some((x) => t - x < 600000)) attempts.delete(k); }, 600000).unref();

async function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  const key = await scrypt(pw, salt, 64);
  return salt + ':' + key.toString('hex');
}
async function checkPassword(pw, stored) {
  const [salt, hex] = stored.split(':');
  const key = await scrypt(pw, salt, 64);
  const a = Buffer.from(hex, 'hex');
  return a.length === key.length && crypto.timingSafeEqual(a, key);
}

function currentUser(req) {
  const tok = parseCookies(req).sid;
  if (!tok) return null;
  const h = sha(tok), t = Date.now();
  const s = db.sessions.find((x) => x.h === h && x.exp > t);
  return s ? db.users.find((u) => u.id === s.userId) || null : null;
}
function requireUser(req) {
  const u = currentUser(req);
  if (!u) throw new HttpError(401, 'আগে লগইন করুন');
  return u;
}
const userPub = (u) => ({ id: u.id, name: u.name, email: u.email, admin: !!u.admin });

function setSessionCookie(req, res, token, maxAgeSec) {
  const secure = (req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted) ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${secure}`);
}

async function startSession(req, res, user) {
  const token = crypto.randomBytes(32).toString('hex');
  db.sessions.push({ h: sha(token), userId: user.id, exp: Date.now() + SESSION_MS });
  await saveDb();
  setSessionCookie(req, res, token, SESSION_MS / 1000);
}

const appPub = (a) => ({
  id: a.id, name: a.name, description: a.description, category: a.category,
  developer: a.ownerName, ownerId: a.ownerId, version: a.version, build: a.build,
  whatsNew: a.whatsNew, size: a.apkSize, downloads: a.downloads,
  createdAt: a.createdAt, updatedAt: a.updatedAt, published: a.published, history: a.history,
});

function cleanText(v, min, max, label) {
  if (typeof v !== 'string') throw new HttpError(400, label + ' দিন');
  const s = v.replace(/\s+/g, ' ').trim();
  if (s.length < min) throw new HttpError(400, `${label} কমপক্ষে ${min} অক্ষর হতে হবে`);
  if (s.length > max) throw new HttpError(400, `${label} সর্বোচ্চ ${max} অক্ষর হতে পারবে`);
  return s;
}
function cleanLong(v, max, label) {
  if (v == null || v === '') return '';
  if (typeof v !== 'string') throw new HttpError(400, label + ' ঠিক নেই');
  const s = v.replace(/\r\n/g, '\n').trim();
  if (s.length > max) throw new HttpError(400, `${label} সর্বোচ্চ ${max} অক্ষর হতে পারবে`);
  return s;
}
function cleanVersion(v) {
  const s = cleanText(v, 1, 20, 'ভার্সন');
  if (!/^[0-9A-Za-z._+\- ]+$/.test(s)) throw new HttpError(400, 'ভার্সনে শুধু ইংরেজি অক্ষর, সংখ্যা আর . - _ + ব্যবহার করুন');
  return s;
}
function cleanCategory(v) {
  if (v !== 'app' && v !== 'game') throw new HttpError(400, 'ক্যাটাগরি বেছে নিন (অ্যাপ / গেম)');
  return v;
}

function decodeLogo(dataUrl) {
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl || '');
  if (!m) throw new HttpError(400, 'লোগো PNG/JPG/WEBP ছবি হতে হবে');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > MAX_LOGO) throw new HttpError(400, 'লোগো ২MB এর বেশি হতে পারবে না');
  const isPng = buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47;
  const isJpg = buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isWebp = buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
  const type = isPng ? 'image/png' : isJpg ? 'image/jpeg' : isWebp ? 'image/webp' : null;
  if (!type) throw new HttpError(400, 'লোগো ফাইলটা সঠিক ছবি না');
  return { buf, type };
}

function assertNameFree(nameKey, exceptId) {
  const clash = db.apps.find((a) => a.nameKey === nameKey && a.id !== exceptId);
  if (clash) throw new HttpError(409, 'এই নামে আগে থেকেই একটা অ্যাপ/গেম আছে, অন্য নাম দিন');
}

function canManage(user, app) { return user.admin || app.ownerId === user.id; }
function findApp(id) {
  const a = db.apps.find((x) => x.id === id);
  if (!a) throw new HttpError(404, 'অ্যাপটা পাওয়া যায়নি');
  return a;
}

async function removeAppFiles(app) {
  await Promise.all([app.apkKey && storage.remove(app.apkKey), app.logoKey && storage.remove(app.logoKey)]
    .filter(Boolean).map((p) => p.catch(() => {})));
}

/* ------------------------------------------------------------------- routes */

const uploading = new Set();

async function handleApkUpload(req, res, app, query) {
  if (uploading.has(app.id)) throw new HttpError(409, 'এই অ্যাপের আপলোড চলছে, একটু অপেক্ষা করুন');
  const len = Number(req.headers['content-length']);
  if (!len || len < 1024) throw new HttpError(400, 'APK ফাইল খালি বা সাইজ জানা যায়নি');
  if (len > MAX_APK) throw new HttpError(413, `APK সর্বোচ্চ ${MAX_APK_MB}MB হতে পারবে`);
  const version = cleanVersion(query.get('version'));
  const whatsNew = cleanLong(query.get('whatsNew'), 400, 'নতুন কী আছে');

  uploading.add(app.id);
  try {
    const build = app.build + 1;
    const key = `apks/${app.id}/${build}.apk`;
    let total = 0, head = Buffer.alloc(0), checked = false;
    const guard = new Transform({
      transform(chunk, enc, cb) {
        if (!checked) {
          head = Buffer.concat([head, chunk]);
          if (head.length >= 4) {
            if (head.readUInt32BE(0) !== 0x504b0304) return cb(new HttpError(400, 'এটা বৈধ APK ফাইল না'));
            checked = true;
          }
        }
        total += chunk.length;
        if (total > MAX_APK) return cb(new HttpError(413, `APK সর্বোচ্চ ${MAX_APK_MB}MB হতে পারবে`));
        cb(null, chunk);
      },
    });
    // manual pipe (not stream.pipeline) so a rejected upload does not destroy the socket
    // before we can send the error message back
    guard.on('error', () => {}); // the real consumer (putStream) reports it; this stops an early error from crashing the process
    req.pipe(guard);
    req.on('error', (e) => guard.destroy(e));
    req.on('close', () => { if (!req.complete) guard.destroy(new Error('client aborted')); });
    try {
      await storage.putStream(key, guard, len, 'application/vnd.android.package-archive');
    } catch (e) {
      await storage.remove(key).catch(() => {});
      if (e instanceof HttpError) throw e;
      if (e && e.cause instanceof HttpError) throw e.cause;
      console.error('apk upload failed:', e && e.message);
      throw new HttpError(500, 'আপলোড সম্পূর্ণ হয়নি, আবার চেষ্টা করুন');
    }
    if (!checked || total < 1024) { await storage.remove(key).catch(() => {}); throw new HttpError(400, 'এটা বৈধ APK ফাইল না'); }

    const oldKey = app.apkKey;
    const t = now();
    app.apkKey = key; app.apkSize = total; app.version = version; app.build = build;
    app.whatsNew = whatsNew; app.updatedAt = t; app.published = true;
    app.history.unshift({ version, build, size: total, date: t, whatsNew });
    app.history = app.history.slice(0, 30);
    await saveDb();
    if (oldKey && oldKey !== key) storage.remove(oldKey).catch(() => {});
    return app;
  } finally { uploading.delete(app.id); }
}

async function api(req, res, url) {
  const method = req.method;
  const p = url.pathname;
  if (method !== 'GET' && method !== 'HEAD' && req.headers['x-requested-with'] !== 'appstore') {
    throw new HttpError(403, 'অনুরোধ বাতিল করা হয়েছে');
  }
  let m;

  if (p === '/api/me' && method === 'GET') {
    const u = currentUser(req);
    return send(res, 200, { user: u ? userPub(u) : null, maxApkMB: MAX_APK_MB });
  }

  if (p === '/api/signup' && method === 'POST') {
    rateLimit(req);
    const b = await readJson(req, 10000);
    const name = cleanText(b.name, 2, 30, 'নাম');
    const email = cleanText(b.email, 5, 120, 'ইমেইল').toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'ইমেইল ঠিক নেই');
    if (typeof b.password !== 'string' || b.password.length < 6) throw new HttpError(400, 'পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে');
    if (b.password.length > 200) throw new HttpError(400, 'পাসওয়ার্ড অনেক বড়');
    if (db.users.some((u) => u.email === email)) throw new HttpError(409, 'এই ইমেইলে আগেই একাউন্ট খোলা আছে, লগইন করুন');
    const user = {
      id: newId(), name, email, pass: await hashPassword(b.password),
      admin: db.users.length === 0, createdAt: now(),
    };
    db.users.push(user);
    await startSession(req, res, user);
    return send(res, 201, { user: userPub(user) });
  }

  if (p === '/api/login' && method === 'POST') {
    rateLimit(req);
    const b = await readJson(req, 10000);
    const email = String(b.email || '').trim().toLowerCase();
    const user = db.users.find((u) => u.email === email);
    const ok = user && typeof b.password === 'string' && (await checkPassword(b.password, user.pass));
    if (!ok) throw new HttpError(401, 'ইমেইল বা পাসওয়ার্ড ভুল');
    await startSession(req, res, user);
    return send(res, 200, { user: userPub(user) });
  }

  if (p === '/api/logout' && method === 'POST') {
    const tok = parseCookies(req).sid;
    if (tok) { const h = sha(tok); db.sessions = db.sessions.filter((s) => s.h !== h); await saveDb(); }
    setSessionCookie(req, res, '', 0);
    return send(res, 200, { ok: true });
  }

  if (p === '/api/apps' && method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const cat = url.searchParams.get('category');
    const sort = url.searchParams.get('sort') || 'new';
    const mine = url.searchParams.get('owner') === 'me';
    const limit = Math.min(Number(url.searchParams.get('limit')) || 40, 100);
    const offset = Math.max(Number(url.searchParams.get('offset')) || 0, 0);
    let list;
    if (mine) { const u = requireUser(req); list = db.apps.filter((a) => a.ownerId === u.id); }
    else list = db.apps.filter((a) => a.published);
    if (cat === 'app' || cat === 'game') list = list.filter((a) => a.category === cat);
    let rank = null;
    if (q) {
      rank = new Map();
      list = list.filter((a) => {
        const n = a.name.toLowerCase();
        if (n.startsWith(q)) { rank.set(a.id, 0); return true; }
        if (n.includes(q)) { rank.set(a.id, 1); return true; }
        if (a.ownerName.toLowerCase().includes(q) || a.description.toLowerCase().includes(q)) { rank.set(a.id, 2); return true; }
        return false;
      });
    }
    const cmp = {
      new: (a, b) => b.updatedAt.localeCompare(a.updatedAt),
      popular: (a, b) => b.downloads - a.downloads || b.updatedAt.localeCompare(a.updatedAt),
      name: (a, b) => a.name.localeCompare(b.name),
    }[sort] || ((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    list.sort((a, b) => (rank ? rank.get(a.id) - rank.get(b.id) : 0) || cmp(a, b));
    return send(res, 200, { total: list.length, apps: list.slice(offset, offset + limit).map(appPub) });
  }

  if (p === '/api/apps' && method === 'POST') {
    const user = requireUser(req);
    const b = await readJson(req);
    const name = cleanText(b.name, 2, 40, 'অ্যাপের নাম');
    const nameKey = nameKeyOf(name);
    const category = cleanCategory(b.category);
    const description = cleanLong(b.description, 2000, 'বিবরণ');
    if (description.length < 10) throw new HttpError(400, 'বিবরণ কমপক্ষে ১০ অক্ষর লিখুন');
    const logo = decodeLogo(b.logo);
    // the user's own unfinished draft with the same name can be replaced
    const draft = db.apps.find((a) => a.nameKey === nameKey && !a.published && a.ownerId === user.id);
    if (draft) { await removeAppFiles(draft); db.apps = db.apps.filter((a) => a !== draft); }
    assertNameFree(nameKey);
    const id = newId();
    const logoKey = `logos/${id}/${Date.now()}`;
    await storage.putBuffer(logoKey, logo.buf, logo.type);
    const app = {
      id, name, nameKey, description, category, ownerId: user.id, ownerName: user.name,
      createdAt: now(), updatedAt: now(), published: false,
      version: '', build: 0, whatsNew: '', apkKey: '', apkSize: 0,
      logoKey, logoType: logo.type, downloads: 0, history: [],
    };
    db.apps.push(app);
    await saveDb();
    return send(res, 201, { app: appPub(app) });
  }

  if ((m = /^\/api\/apps\/([a-f0-9]+)$/.exec(p))) {
    const app = findApp(m[1]);
    if (method === 'GET') {
      if (!app.published) { const u = currentUser(req); if (!u || !canManage(u, app)) throw new HttpError(404, 'অ্যাপটা পাওয়া যায়নি'); }
      return send(res, 200, { app: appPub(app) });
    }
    if (method === 'PUT') {
      const user = requireUser(req);
      if (!canManage(user, app)) throw new HttpError(403, 'এই অ্যাপ এডিট করার অনুমতি নেই');
      const b = await readJson(req);
      const next = {};
      if (b.name !== undefined) { next.name = cleanText(b.name, 2, 40, 'অ্যাপের নাম'); next.nameKey = nameKeyOf(next.name); assertNameFree(next.nameKey, app.id); }
      if (b.category !== undefined) next.category = cleanCategory(b.category);
      if (b.description !== undefined) {
        next.description = cleanLong(b.description, 2000, 'বিবরণ');
        if (next.description.length < 10) throw new HttpError(400, 'বিবরণ কমপক্ষে ১০ অক্ষর লিখুন');
      }
      let newLogo = null;
      if (b.logo) newLogo = decodeLogo(b.logo);
      if (newLogo) {
        const oldKey = app.logoKey;
        const key = `logos/${app.id}/${Date.now()}`;
        await storage.putBuffer(key, newLogo.buf, newLogo.type);
        next.logoKey = key; next.logoType = newLogo.type;
        if (oldKey) storage.remove(oldKey).catch(() => {});
      }
      Object.assign(app, next);
      await saveDb();
      return send(res, 200, { app: appPub(app) });
    }
    if (method === 'DELETE') {
      const user = requireUser(req);
      if (!canManage(user, app)) throw new HttpError(403, 'এই অ্যাপ ডিলিট করার অনুমতি নেই');
      db.apps = db.apps.filter((a) => a !== app);
      await saveDb();
      removeAppFiles(app);
      return send(res, 200, { ok: true });
    }
  }

  if ((m = /^\/api\/apps\/([a-f0-9]+)\/apk$/.exec(p)) && method === 'POST') {
    const user = requireUser(req);
    const app = findApp(m[1]);
    if (!canManage(user, app)) throw new HttpError(403, 'এই অ্যাপে আপডেট দেওয়ার অনুমতি নেই');
    await handleApkUpload(req, res, app, url.searchParams);
    return send(res, 200, { app: appPub(app) });
  }

  if ((m = /^\/api\/apps\/([a-f0-9]+)\/logo$/.exec(p)) && (method === 'GET' || method === 'HEAD')) {
    const app = findApp(m[1]);
    const f = await storage.getStream(app.logoKey);
    if (!f) throw new HttpError(404, 'লোগো নেই');
    res.writeHead(200, { 'Content-Type': app.logoType, 'Content-Length': f.size, 'Cache-Control': 'public, max-age=86400' });
    if (method === 'HEAD') { f.stream.destroy(); return res.end(); }
    return pipeline(f.stream, res, () => {});
  }

  if ((m = /^\/api\/apps\/([a-f0-9]+)\/download$/.exec(p)) && (method === 'GET' || method === 'HEAD')) {
    const app = findApp(m[1]);
    if (!app.published || !app.apkKey) throw new HttpError(404, 'APK পাওয়া যায়নি');
    const f = await storage.getStream(app.apkKey, req.headers.range);
    if (!f) throw new HttpError(404, 'APK পাওয়া যায়নি');
    if (f.unsatisfiable) { res.writeHead(416, { 'Content-Range': `bytes */${f.size}` }); return res.end(); }
    const safe = (app.name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '') || 'app') + '-v' + app.version.replace(/[^A-Za-z0-9._-]+/g, '_') + '.apk';
    const utf = encodeURIComponent(app.name + '-v' + app.version + '.apk');
    const headers = {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': `attachment; filename="${safe}"; filename*=UTF-8''${utf}`,
      'Content-Length': f.end - f.start + 1,
      'Cache-Control': 'no-store',
    };
    if (storage.supportsRange) headers['Accept-Ranges'] = 'bytes';
    if (f.partial) headers['Content-Range'] = `bytes ${f.start}-${f.end}/${f.size}`;
    res.writeHead(f.partial ? 206 : 200, headers);
    if (method === 'HEAD') { f.stream.destroy(); return res.end(); }
    if (f.start === 0) { app.downloads += 1; lazySave(); }
    return pipeline(f.stream, res, () => {});
  }

  throw new HttpError(404, 'পাওয়া যায়নি');
}

/* ------------------------------------------------------------------- static */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
};

async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || !path.extname(rel)) rel = '/index.html';
  const file = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(403, 'নিষেধ');
  if (!HAS_PUBLIC && (path.dirname(file) !== PUBLIC_DIR || !FLAT_ALLOWED.has(path.basename(file)))) throw new HttpError(404, 'পাওয়া যায়নি');
  let st;
  try { st = await fsp.stat(file); } catch { throw new HttpError(404, 'পাওয়া যায়নি'); }
  if (!st.isFile()) throw new HttpError(404, 'পাওয়া যায়নি');
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Content-Length': st.size,
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  pipeline(fs.createReadStream(file), res, () => {});
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; frame-ancestors 'none'");
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else if (req.method === 'GET' || req.method === 'HEAD') await serveStatic(req, res, url);
    else throw new HttpError(405, 'এই মেথড চলবে না');
  } catch (e) {
    if (res.headersSent) { res.destroy(); return; }
    if (e instanceof HttpError) { if (!req.complete) res.setHeader('Connection', 'close'); return send(res, e.status, { error: e.message }); }
    console.error(e);
    send(res, 500, { error: 'সার্ভারে সমস্যা হয়েছে' });
  }
});
server.requestTimeout = 0;      // big APK uploads on slow mobile networks
server.headersTimeout = 30000;

/* ------------------------------------------------------------------ startup */

async function purgeJunk() {
  const t = Date.now();
  const drafts = db.apps.filter((a) => !a.published && t - Date.parse(a.createdAt) > 3600 * 1000 && !uploading.has(a.id));
  const oldSessions = db.sessions.filter((s) => s.exp <= t);
  if (!drafts.length && !oldSessions.length) return;
  for (const d of drafts) await removeAppFiles(d);
  db.apps = db.apps.filter((a) => !drafts.includes(a));
  db.sessions = db.sessions.filter((s) => s.exp > t);
  await saveDb();
}

async function shutdown() {
  try { if (lazyTimer) clearTimeout(lazyTimer); await saveDb(); } catch {}
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

(async () => {
  await storage.init();
  await loadDb();
  await purgeJunk();
  setInterval(() => purgeJunk().catch((e) => console.error(e.message)), 3600 * 1000).unref();
  server.listen(PORT, () => {
    console.log(`App store চালু: http://localhost:${PORT}`);
    console.log('Storage:', storage.name);
    console.log(`Users: ${db.users.length}, Apps: ${db.apps.length}`);
  });
})().catch((e) => { console.error('Startup failed:', e.message); process.exit(1); });
