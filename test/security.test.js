const test = require('node:test');
const assert = require('node:assert');
const SEC = require('../security.js');

test('argon2id: hash is argon2id with safe parameters and verifies', async ()=>{
  assert.ok(SEC.ARGON2_AVAILABLE, 'argon2 package must be installed for these tests');
  const h = await SEC.hashPassword('correct horse battery');
  assert.ok(SEC.isArgon2idHash(h), h);
  const m = /m=(\d+),t=(\d+)/.exec(h);
  assert.ok(Number(m[1]) >= 19456 && Number(m[2]) >= 2, 'memory >= 19 MiB and t >= 2');
  const rec = await SEC.makeVerifier({ hash: h });
  assert.strictEqual(await SEC.verifyPassword(rec, 'correct horse battery'), true);
  assert.strictEqual(await SEC.verifyPassword(rec, 'wrong'), false);
  assert.strictEqual(await SEC.verifyPassword(rec, ''), false);
  assert.strictEqual(await SEC.verifyPassword(rec, {toString(){return 'x';}}), false);
});

test('argon2id: plaintext is hashed at boot and never kept', async ()=>{
  const rec = await SEC.makeVerifier({ plain: 's3cret-passcode' });
  assert.strictEqual(rec.kind, 'argon2id');
  assert.ok(!JSON.stringify(rec).includes('s3cret-passcode'));
  assert.ok(await SEC.verifyPassword(rec, 's3cret-passcode'));
});

test('argon2id: a non-argon2id ADMIN_PASS_HASH is rejected', async ()=>{
  await assert.rejects(SEC.makeVerifier({ hash: 'plaintext' }));
  await assert.rejects(SEC.makeVerifier({ hash: '$argon2i$v=19$m=65536,t=3,p=4$abc$def' }));
});

test('safeEqual compares exactly', ()=>{
  assert.ok(SEC.safeEqual('ABCD','ABCD'));
  assert.ok(!SEC.safeEqual('ABCD','ABCE'));
  assert.ok(!SEC.safeEqual('ABCD','ABCDE'));
  assert.ok(!SEC.safeEqual('ABCD', undefined));
});

test('own() never returns prototype members', ()=>{
  const o = { a:1 };
  for(const k of ['constructor','__proto__','toString','hasOwnProperty']) assert.strictEqual(SEC.own(o,k), undefined, k);
  assert.strictEqual(SEC.own(o,'a'), 1);
  assert.strictEqual(SEC.own(o,{}), undefined);
});

test('RateLimiter: limit per window, Retry-After, key cap', ()=>{
  const rl = new SEC.RateLimiter({ limit:3, windowMs:10000, maxKeys:5 });
  const t0 = 1e6;
  for(let i=0;i<3;i++) assert.ok(rl.hit('a', t0).ok);
  const r = rl.hit('a', t0+1000);
  assert.strictEqual(r.ok, false); assert.strictEqual(r.retryAfter, 9);
  assert.ok(rl.hit('a', t0+10001).ok, 'window resets');
  for(let i=0;i<50;i++) rl.hit('k'+i, t0);
  assert.ok(rl.map.size <= 5, 'memory is capped');
});

test('FailTracker: lockout after max failures, doubling, cleared on success', ()=>{
  const ft = new SEC.FailTracker({ max:3, windowMs:60000, baseMs:1000, maxMs:3000 });
  const t0 = 1e6;
  ft.fail('ip', t0); ft.fail('ip', t0);
  assert.strictEqual(ft.locked('ip', t0), 0);
  assert.strictEqual(ft.fail('ip', t0), 1);
  assert.ok(ft.locked('ip', t0+500));
  assert.strictEqual(ft.locked('ip', t0+1001), 0);
  for(let i=0;i<3;i++) ft.fail('ip', t0+2000);
  assert.strictEqual(ft.locked('ip', t0+2000), 2, 'second lockout doubles');
  ft.clear('ip');
  assert.strictEqual(ft.locked('ip', t0+2000), 0);
});

test('clientIp: X-Forwarded-For only trusted behind the host proxy', ()=>{
  const req = { headers:{'x-forwarded-for':'203.0.113.9, 10.0.0.1'}, socket:{remoteAddress:'10.1.1.1'} };
  assert.strictEqual(SEC.clientIp(req, false), '10.1.1.1');
  assert.strictEqual(SEC.clientIp(req, true), '203.0.113.9');
  assert.strictEqual(SEC.clientIp({ headers:{'x-forwarded-for':'<script>'}, socket:{remoteAddress:'10.1.1.1'} }, true), '10.1.1.1');
});

test('csvCell neutralises formulas and quotes, keeps plain numbers', ()=>{
  assert.strictEqual(SEC.csvCell('=HYPERLINK("http://x")'), `"'=HYPERLINK(""http://x"")"`);
  assert.strictEqual(SEC.csvCell('+1+1'), "'+1+1");
  assert.strictEqual(SEC.csvCell('@SUM(A1)'), "'@SUM(A1)");
  assert.strictEqual(SEC.csvCell('\tcmd'), "'\tcmd");
  assert.strictEqual(SEC.csvCell('-3.20'), '-3.20');
  assert.strictEqual(SEC.csvCell(-3.2), '-3.2');
  assert.strictEqual(SEC.csvCell('-2+3'), "'-2+3");
  assert.strictEqual(SEC.csvCell('Alpha, Beta'), '"Alpha, Beta"');
  assert.strictEqual(SEC.csvRow(['a', 1, '=1']), "a,1,'=1");
});
