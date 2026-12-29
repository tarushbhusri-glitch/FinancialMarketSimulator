/* Integration tests: start the real server on a random port with a temp state
   file and exercise auth, roles, rate limits and input handling over HTTP. */
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const SEC = require('../security.js');

const ROOT = path.join(__dirname, '..');
const PASS = 'test-admin-passcode-42';

async function startServer(env = {}){
  const port = 20000 + Math.floor(Math.random()*20000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fms-test-'));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, PORT: String(port), STATE_FILE: path.join(dir, 'state.json'),
           TRUST_PROXY: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
  const base = `http://127.0.0.1:${port}`;
  for(let i=0;i<100;i++){
    try{ const r = await fetch(base + '/healthz'); if(r.ok) break; }catch(e){}
    await new Promise(r=>setTimeout(r, 100));
  }
  const stop = () => new Promise(r => { child.once('exit', r); child.kill('SIGKILL'); });
  return { base, stop, log: () => log };
}
async function post(base, p, body = {}, headers = {}){
  const r = await fetch(base + p, { method:'POST', headers:{'Content-Type':'application/json', ...headers}, body: JSON.stringify(body) });
  const txt = await r.text();
  let json = null; try{ json = JSON.parse(txt); }catch(e){}
  return { status: r.status, headers: r.headers, json, text: txt };
}
async function adminLogin(base, pass = PASS){
  const r = await post(base, '/api/admin', {}, {'X-Admin-Pass': pass});
  assert.strictEqual(r.json.ok, true, JSON.stringify(r.json));
  assert.match(r.json.adminToken, /^[0-9a-f]{64}$/);
  return r.json;
}

test('server security', async (t) => {
  const srv = await startServer({ ADMIN_PASS: PASS, RATE_LIMIT_SEAT_PER_10S: '40' });
  t.after(srv.stop);
  const { base } = srv;

  await t.test('security headers are set', async ()=>{
    const r = await fetch(base + '/');
    assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(r.headers.get('x-frame-options'), 'DENY');
    assert.strictEqual(r.headers.get('referrer-policy'), 'no-referrer');
    assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  });

  await t.test('admin routes require the admin role on the server', async ()=>{
    for(const p of ['/api/admin','/api/backup','/api/restore','/api/export']){
      const r = await post(base, p, { action:'reset' });
      assert.strictEqual(r.status, 401, p);
    }
    const bad = await post(base, '/api/admin', {}, {'X-Admin-Pass':'nope'});
    assert.strictEqual(bad.status, 401);
    assert.strictEqual(bad.json.ok, false);
    // credentials in the URL are ignored
    const q = await post(base, '/api/admin?pass=' + encodeURIComponent(PASS), {});
    assert.strictEqual(q.status, 401);
  });

  await t.test('admin passcode is argon2id-checked, then a session token is used', async ()=>{
    const d = await adminLogin(base);
    const r = await post(base, '/api/admin', {}, {'X-Admin-Token': d.adminToken});
    assert.strictEqual(r.json.ok, true);
    assert.strictEqual(r.json.adminToken, undefined, 'no new token on a session call');
    const legacyBody = await post(base, '/api/admin', { pass: PASS });   // older console builds
    assert.strictEqual(legacyBody.json.ok, true);
    const bk = await post(base, '/api/backup', {}, {'X-Admin-Token': d.adminToken});
    assert.strictEqual(bk.json.ok, true);
    assert.ok(!bk.text.includes(PASS), 'backup never contains the admin passcode');
    assert.ok(!srv.log().includes(PASS), 'log never contains a configured passcode');
  });

  let secret, pmTok, eqTok;
  await t.test('team passcode is required and checked; seat token works from a header', async ()=>{
    const d = await adminLogin(base);
    secret = d.teams.find(x=>x.code==='TEAM01').secret;
    assert.match(secret, /^[A-Z2-9]{4}$/);
    const wrong = await post(base, '/api/join', { code:'TEAM01', person:'Ann', roles:['PM'], secret: secret==='AAAA'?'BBBB':'AAAA' });
    assert.strictEqual(wrong.json.ok, false);
    const viaQuery = await post(base, '/api/join?secret=' + secret, { code:'TEAM01', person:'Ann', roles:['PM'] });
    assert.strictEqual(viaQuery.json.ok, false, 'secret in URL is ignored');
    const pm = await post(base, '/api/join', { code:'TEAM01', person:'Ann', roles:['PM'], secret: secret.toLowerCase() });
    assert.strictEqual(pm.json.ok, true);
    pmTok = pm.json.token;
    const eq = await post(base, '/api/join', { code:'TEAM01', person:'Bo', roles:['EQUITY'], secret });
    eqTok = eq.json.token;
    const st = await post(base, '/api/state', { code:'TEAM01' }, {'X-Seat-Token': pmTok});
    assert.strictEqual(st.json.ok, true);
    const stBody = await post(base, '/api/state', { code:'TEAM01', token: pmTok });   // older terminal builds
    assert.strictEqual(stBody.json.ok, true);
    const stQuery = await post(base, '/api/state?token=' + pmTok, { code:'TEAM01' });
    assert.strictEqual(stQuery.json.ok, false, 'token in URL is ignored');
  });

  await t.test('players cannot act as another team, another role, or admin', async ()=>{
    const other = await post(base, '/api/state', { code:'TEAM02' }, {'X-Seat-Token': pmTok});
    assert.strictEqual(other.json.ok, false);
    const tr = await post(base, '/api/trade', { code:'TEAM01', inst:'ATB', qty:10 }, {'X-Seat-Token': eqTok});
    assert.strictEqual(tr.json.ok, false);
    assert.match(tr.json.msg, /submits ideas/);
    const asAdmin = await post(base, '/api/admin', { action:'reset' }, {'X-Admin-Token': pmTok, 'X-Seat-Token': pmTok});
    assert.strictEqual(asAdmin.status, 401);
  });

  await t.test('prototype keys are never treated as seats, teams or instruments', async ()=>{
    for(const tok of ['constructor','__proto__','toString','hasOwnProperty']){
      const r = await post(base, '/api/state', { code:'TEAM01' }, {'X-Seat-Token': tok});
      assert.strictEqual(r.json.ok, false, tok);
      const j = await post(base, '/api/join', { code:'TEAM01', person:'Mal', token: tok });
      assert.strictEqual(j.json.ok, false, 'no resume via ' + tok);
    }
    const r = await post(base, '/api/roles', { code:'CONSTRUCTOR' });
    assert.strictEqual(r.json.ok, false);
    const d = await adminLogin(base);
    await post(base, '/api/admin', { action:'open' }, {'X-Admin-Token': d.adminToken});
    for(const inst of ['__proto__','constructor']){
      const tr = await post(base, '/api/trade', { code:'TEAM01', inst, qty:5 }, {'X-Seat-Token': pmTok});
      assert.strictEqual(tr.json.ok, false); assert.match(tr.json.msg, /Unknown instrument/);
      const idea = await post(base, '/api/idea', { code:'TEAM01', inst, qty:5, thesis:'a long enough thesis here' }, {'X-Seat-Token': eqTok});
      assert.strictEqual(idea.json.ok, false);
    }
    const st = await post(base, '/api/state', { code:'TEAM01' }, {'X-Seat-Token': pmTok});
    assert.ok(Number.isFinite(st.json.analytics.nav), 'NAV still a number');
  });

  await t.test('CSV export neutralises formulas in player-typed team names', async ()=>{
    const sec2 = (await adminLogin(base)).teams.find(x=>x.code==='TEAM03').secret;
    const j = await post(base, '/api/join', { code:'TEAM03', person:'Eve', roles:['PM'], secret: sec2,
                                               name:'=HYPERLINK("http://evil","x")' });
    assert.strictEqual(j.json.ok, true);
    const d = await adminLogin(base);
    const r = await post(base, '/api/export', {}, {'X-Admin-Token': d.adminToken});
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.startsWith('Rank,'));
    assert.ok(r.text.includes(`"'=HYPERLINK(""http://evil"",""x"")"`), r.text);
    assert.ok(!/(^|,)=HYPERLINK/m.test(r.text));
  });

  await t.test('oversized request bodies are refused', async ()=>{
    const r = await post(base, '/api/memo', { code:'TEAM01', memo:'x'.repeat(300*1024) }, {'X-Seat-Token': pmTok});
    assert.strictEqual(r.status, 413);
  });

  await t.test('per-seat rate limit returns 429 without logging the player out', async ()=>{
    let last;
    for(let i=0;i<45;i++) last = await post(base, '/api/state', { code:'TEAM01' }, {'X-Seat-Token': eqTok});
    assert.strictEqual(last.status, 429);
    assert.ok(Number(last.headers.get('retry-after')) >= 1);
    assert.strictEqual(last.json.kick, undefined);
  });

  await t.test('wrong team passcodes lock the IP out with 429 + Retry-After', async ()=>{
    let r;
    for(let i=0;i<31;i++) r = await post(base, '/api/join', { code:'TEAM05', person:'X', roles:['PM'], secret:'ZZZZ' });
    assert.strictEqual(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
  });

  await t.test('wrong admin passcodes lock the IP out with 429 + Retry-After', async ()=>{
    let r;
    for(let i=0;i<11;i++) r = await post(base, '/api/admin', {}, {'X-Admin-Pass':'guess'+i});
    assert.strictEqual(r.status, 429);
    assert.ok(Number(r.headers.get('retry-after')) >= 1);
    const ok = await post(base, '/api/admin', {}, {'X-Admin-Pass': PASS});
    assert.strictEqual(ok.status, 429, 'locked even for the right passcode until the lockout ends');
  });
});

test('ADMIN_PASS_HASH (argon2id) is accepted and no plaintext is needed', async (t)=>{
  const hash = await SEC.hashPassword('hash-only-passcode');
  const srv = await startServer({ ADMIN_PASS_HASH: hash });
  t.after(srv.stop);
  await adminLogin(srv.base, 'hash-only-passcode');
  const bad = await post(srv.base, '/api/admin', {}, {'X-Admin-Pass': 'other'});
  assert.strictEqual(bad.status, 401);
  assert.match(srv.log(), /ADMIN_PASS_HASH, argon2id/);
});

test('no admin passcode configured: a random one is generated, weak default refused', async (t)=>{
  const srv = await startServer({ ADMIN_PASS: 'simulator' });
  t.after(srv.stop);
  await new Promise(r=>setTimeout(r, 300));
  const m = /Admin passcode :\s+([A-Za-z0-9]+)\s+<-- GENERATED/.exec(srv.log());
  assert.ok(m, srv.log());
  const weak = await post(srv.base, '/api/admin', {}, {'X-Admin-Pass': 'simulator'});
  assert.strictEqual(weak.status, 401);
  await adminLogin(srv.base, m[1]);
});

test('general per-IP rate limit returns 429', async (t)=>{
  const srv = await startServer({ ADMIN_PASS: PASS, RATE_LIMIT_IP_PER_10S: '15' });
  t.after(srv.stop);
  let r;
  for(let i=0;i<20;i++) r = await fetch(srv.base + '/api/roles?code=TEAM01');
  assert.strictEqual(r.status, 429);
  assert.ok(Number(r.headers.get('retry-after')) >= 1);
});

test('client pages escape server data and send tokens in headers', ()=>{
  const admin = fs.readFileSync(path.join(ROOT, 'admin.html'), 'utf8');
  const term  = fs.readFileSync(path.join(ROOT, 'terminal.html'), 'utf8');
  assert.ok(!/\$\{n\.headline\}|\$\{n\.body\}|\$\{c\.name\}/.test(admin));
  assert.ok(!/sessionStorage\.setItem\('mcc_pass'/.test(admin), 'admin passcode is not stored in the browser');
  assert.ok(/X-Admin-Token/.test(admin) && /X-Seat-Token/.test(term));
});
