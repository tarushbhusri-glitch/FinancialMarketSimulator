/* ============================================================
   SECURITY HELPERS
   Small, dependency-light building blocks used by server.js:
   password hashing (argon2id), rate limiting, client IP, safe lookups,
   constant-time comparison and CSV cell neutralising.
   Copyright (c) 2026 Tarush Bhusri. All rights reserved.
   ============================================================ */
const crypto = require('crypto');

/* ---------- argon2id ----------
   Uses the `argon2` npm package (argon2id, its defaults: m=64 MiB, t=3, p=4).
   If the package is missing on the host (e.g. the build step did not run
   `npm install`), the server still boots: a plaintext ADMIN_PASS is then kept
   only as a salted scrypt digest in memory and a loud warning is logged. */
let argon2 = null;
try{ argon2 = require('argon2'); }catch(e){ argon2 = null; }
const ARGON2_AVAILABLE = !!argon2;

async function hashPassword(plain){
  if(!argon2) throw new Error('argon2 package is not installed');
  return argon2.hash(String(plain), { type: argon2.argon2id });
}
function isArgon2idHash(h){ return typeof h === 'string' && /^\$argon2id\$v=\d+\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/.test(h.trim()); }

/* A verifier holds only a hash, never the plaintext. */
function scryptRecord(plain){
  const salt = crypto.randomBytes(16);
  return { kind:'scrypt', salt, dk: crypto.scryptSync(String(plain), salt, 32) };
}
async function makeVerifier({ hash, plain }){
  if(hash){
    if(!isArgon2idHash(hash)) throw new Error('ADMIN_PASS_HASH is not an argon2id hash');
    if(!argon2) throw new Error('ADMIN_PASS_HASH is set but the argon2 package is not installed');
    return { kind:'argon2id', hash: hash.trim() };
  }
  if(argon2) return { kind:'argon2id', hash: await hashPassword(plain) };
  return scryptRecord(plain);
}
async function verifyPassword(rec, candidate){
  if(!rec || typeof candidate !== 'string' || !candidate || candidate.length > 256) return false;
  if(rec.kind === 'argon2id'){
    try{ return await argon2.verify(rec.hash, candidate); }catch(e){ return false; }
  }
  if(rec.kind === 'scrypt'){
    const dk = await new Promise((ok,no)=>crypto.scrypt(candidate, rec.salt, 32, (e,k)=>e?no(e):ok(k)));
    return crypto.timingSafeEqual(dk, rec.dk);
  }
  return false;
}

/* ---------- constant-time string compare ---------- */
function safeEqual(a, b){
  if(typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}
const sha256 = s => crypto.createHash('sha256').update(String(s)).digest('hex');

/* ---------- own-property lookup ----------
   obj[userString] would happily return Object.prototype members for keys like
   "constructor" or "__proto__". Only ever return the object's own entries. */
function own(obj, key){
  if(!obj || (typeof key !== 'string' && typeof key !== 'number')) return undefined;
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

/* ---------- rate limiting (in-memory, single instance) ---------- */
function capMap(map, max, now){
  if(map.size < max) return;
  for(const [k,v] of map) if(!v || (v.reset||0) <= now && (v.until||0) <= now) map.delete(k);
  while(map.size >= max){ const k = map.keys().next().value; map.delete(k); }   // oldest first
}

/* Fixed-window counter: at most `limit` hits per `windowMs` per key. */
class RateLimiter{
  constructor({ limit, windowMs, maxKeys = 50000 }){
    this.limit = limit; this.windowMs = windowMs; this.maxKeys = maxKeys; this.map = new Map();
  }
  hit(key, now = Date.now()){
    let e = this.map.get(key);
    if(!e || e.reset <= now){
      capMap(this.map, this.maxKeys, now);
      e = { n:0, reset: now + this.windowMs };
      this.map.set(key, e);
    }
    e.n++;
    if(e.n > this.limit) return { ok:false, retryAfter: Math.max(1, Math.ceil((e.reset - now)/1000)) };
    return { ok:true, retryAfter:0 };
  }
}

/* Failed-attempt tracker with exponential lockout: after `max` failures inside
   `windowMs` the key is locked for baseMs, doubling on each further lockout up
   to maxMs. A success clears the key. Only failures count, so a room full of
   people behind one shared IP is never locked out of normal use. */
class FailTracker{
  constructor({ max, windowMs = 60000, baseMs = 60000, maxMs = 15*60000, maxKeys = 50000 }){
    Object.assign(this, { max, windowMs, baseMs, maxMs, maxKeys }); this.map = new Map();
  }
  locked(key, now = Date.now()){
    const e = this.map.get(key);
    return e && e.until > now ? Math.max(1, Math.ceil((e.until - now)/1000)) : 0;
  }
  fail(key, now = Date.now()){
    let e = this.map.get(key);
    if(!e){ capMap(this.map, this.maxKeys, now); e = { n:0, reset: now + this.windowMs, until:0, strikes:0 }; this.map.set(key, e); }
    if(e.reset <= now){ e.n = 0; e.reset = now + this.windowMs; }
    e.n++;
    if(e.n >= this.max){
      e.until = now + Math.min(this.maxMs, this.baseMs * 2 ** e.strikes);
      e.strikes++; e.n = 0;
      e.reset = Math.max(e.reset, e.until + this.windowMs);
    }
    return this.locked(key, now);
  }
  clear(key){ this.map.delete(key); }
}

/* ---------- client IP ----------
   X-Forwarded-For is only honoured when we sit behind the host's proxy
   (Render sets RENDER=true; set TRUST_PROXY=1 on other hosts, 0 to disable).
   The first hop is the original client as reported by that proxy. */
const TRUST_PROXY = process.env.TRUST_PROXY != null
  ? process.env.TRUST_PROXY === '1' || process.env.TRUST_PROXY === 'true'
  : !!process.env.RENDER;
function clientIp(req, trust = TRUST_PROXY){
  const sock = (req.socket && req.socket.remoteAddress) || 'unknown';
  if(!trust) return sock;
  const first = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return /^[0-9A-Fa-f:.]{2,45}$/.test(first) ? first : sock;
}

/* ---------- CSV ----------
   Quote every cell properly, and neutralise anything a spreadsheet would run
   as a formula (= + - @ tab CR at the start). Plain numbers are left as numbers. */
function csvCell(v){
  let s = v == null ? '' : String(v);
  if(/^[=+\-@\t\r]/.test(s) && !/^[+-]?\d+(\.\d+)?$/.test(s)) s = "'" + s;
  if(/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}
const csvRow = cells => cells.map(csvCell).join(',');

module.exports = { ARGON2_AVAILABLE, hashPassword, isArgon2idHash, makeVerifier, verifyPassword,
  safeEqual, sha256, own, RateLimiter, FailTracker, clientIp, TRUST_PROXY, csvCell, csvRow };
