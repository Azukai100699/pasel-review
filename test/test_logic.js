'use strict';
/* Tests for the parts that need no network: the majority rule, keys, the limiter, settings, the engine runner. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ok, eq, section, summary } = require('./harness');
const { evaluate, required } = require('../rules');
const keys = require('../keys');
const { Limiter } = require('../limiter');
const { loadConfig } = require('../config');
const { makeRunner } = require('../runner');
const E = require('../pasel-engine');

async function main() {
  /* ---------------------------------------------------------------- the majority rule */
  section('Majority rule: every possible set of votes, compared with a slow independent count');
  eq([0, 1, 2, 3, 4, 5, 6, 7].map(required), [1, 1, 2, 2, 3, 3, 4, 4], 'required votes for boards of 0..7');
  let cases = 0;
  for (let n = 0; n <= 7; n++) {
    const board = Array.from({ length: n }, (_, i) => i + 10);
    const total = 3 ** n;
    for (let code = 0; code < total; code++) {
      const choices = [];
      let c = code;
      for (let i = 0; i < n; i++) { choices.push(['none', 'approve', 'deny'][c % 3]); c = Math.floor(c / 3); }
      const votes = board.map((id, i) => ({ directorId: id, choice: choices[i] })).filter((v) => v.choice !== 'none');
      const ev = evaluate(board, votes);
      const a = choices.filter((x) => x === 'approve').length;
      const d = choices.filter((x) => x === 'deny').length;
      const refStatus = n > 0 && 2 * a > n ? 'approved' : n > 0 && 2 * d > n ? 'denied' : 'pending';
      // stalled by brute force: try every way the remaining directors could vote
      const open = choices.map((x, i) => (x === 'none' ? i : -1)).filter((i) => i >= 0);
      let canA = false;
      let canD = false;
      for (let m = 0; m < 2 ** open.length; m++) {
        let aa = a; let dd = d;
        open.forEach((_, k) => { if ((m >> k) & 1) aa++; else dd++; });
        if (n > 0 && 2 * aa > n) canA = true;
        if (n > 0 && 2 * dd > n) canD = true;
      }
      const refStalled = n > 0 && refStatus === 'pending' && !canA && !canD;
      cases += 1;
      if (ev.status !== refStatus || ev.stalled !== refStalled || ev.approve !== a || ev.deny !== d || ev.outstanding !== n - a - d || ev.boardSize !== n) {
        ok(false, 'rule mismatch for board ' + n + ' choices ' + choices.join(','));
      }
    }
  }
  ok(cases === 1 + 3 + 9 + 27 + 81 + 243 + 729 + 2187, 'enumerated all ' + cases + ' vote patterns');
  eq(evaluate([1, 2, 3], [{ directorId: 1, choice: 'approve' }, { directorId: 1, choice: 'approve' }, { directorId: 9, choice: 'approve' }]).status, 'pending', 'a duplicate vote and an outsider do not make a majority');
  eq(evaluate([1, 2, 3], [{ directorId: 1, choice: 'approve' }, { directorId: 2, choice: 'maybe' }, { directorId: 3, choice: 'approve' }]).approve, 2, 'an invalid choice is ignored');
  eq(evaluate([1, 2, 3], [{ directorId: 1, choice: 'approve' }, { directorId: 1, choice: 'deny' }]).deny, 0, 'the first vote of a director is the one that counts');
  eq(evaluate([], []).status, 'pending', 'an empty board decides nothing');
  eq(evaluate([1, 2], [{ directorId: 1, choice: 'approve' }, { directorId: 2, choice: 'deny' }]).stalled, true, '1 to 1 on a board of two is stalled');
  eq(evaluate([1, 2, 3, 4], [{ directorId: 1, choice: 'approve' }, { directorId: 2, choice: 'approve' }, { directorId: 3, choice: 'deny' }, { directorId: 4, choice: 'deny' }]).stalled, true, '2 to 2 on a board of four is stalled');
  eq(evaluate(undefined, undefined).status, 'pending', 'missing input does not crash');

  /* ---------------------------------------------------------------- keys */
  section('Keys and hashes');
  const dk = keys.newKey('PD');
  ok(/^PD-[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/.test(dk), 'director key looks right: ' + dk);
  const ek = keys.newKey('PE');
  ok(/^PE-[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){5}$/.test(ek), 'engineer key looks right: ' + ek);
  const seen = new Set();
  const counts = {};
  for (let i = 0; i < 2000; i++) {
    const k = keys.newKey('PD');
    seen.add(k);
    for (const ch of k.slice(3).replace(/-/g, '')) counts[ch] = (counts[ch] || 0) + 1;
  }
  eq(seen.size, 2000, '2000 keys, all different');
  const nSym = Object.values(counts).reduce((a, b) => a + b, 0);
  const expected = nSym / 32;
  const chi = Object.values(counts).reduce((s, c) => s + ((c - expected) ** 2) / expected, 0);
  ok(Object.keys(counts).length === 32 && chi < 70, 'symbols are evenly used (chi-square ' + chi.toFixed(1) + ' for 31 degrees of freedom)');
  const base = dk.slice(3).replace(/-/g, '');
  eq(keys.normalizeKey(dk.toLowerCase(), 'PD'), 'PD' + base, 'lower case is accepted');
  eq(keys.normalizeKey(' ' + dk.replace(/-/g, ' ') + ' ', 'PD'), 'PD' + base, 'spaces instead of dashes are accepted');
  eq(keys.normalizeKey('PD' + base, 'PD'), 'PD' + base, 'no dashes at all is accepted');
  eq(keys.hashKey(dk, 'PD'), keys.hashKey(dk.toLowerCase().replace(/-/g, ''), 'PD'), 'the same key in two spellings gives the same hash');
  const withO = 'PD-' + base.replace(/0/, 'O');
  eq(keys.hashKey(base.includes('0') ? withO : dk, 'PD'), keys.hashKey(dk, 'PD'), 'the letter O typed for zero is understood');
  eq(keys.normalizeKey(dk, 'PE'), null, 'a director key is not an engineer key');
  eq(keys.normalizeKey(ek, 'PD'), null, 'an engineer key is not a director key');
  for (const bad of [null, undefined, 5, {}, [], '', 'PD', 'PD-', dk.slice(0, -1), dk + 'A', 'PD-' + 'U'.repeat(25), 'XX-' + base, 'x'.repeat(500), dk.replace(/.$/, '!')]) {
    eq(keys.normalizeKey(bad, 'PD'), null, 'rejects ' + String(JSON.stringify(bad)).slice(0, 40));
  }
  const flipped = dk.slice(0, -1) + (dk.endsWith('A') ? 'B' : 'A');
  ok(keys.hashKey(flipped, 'PD') !== keys.hashKey(dk, 'PD'), 'one wrong character gives a different hash');
  ok(keys.safeEqual('abc', 'abc') && !keys.safeEqual('abc', 'abd') && !keys.safeEqual('abc', 'abcd'), 'safeEqual');
  const codes = new Set();
  for (let i = 0; i < 500; i++) codes.add(keys.sixDigitCode());
  ok([...codes].every((c) => /^\d{6}$/.test(c)) && codes.size > 400, 'codes are six digits and vary');
  eq(keys.canon({ b: 1, a: [2, { d: 1, c: 2 }] }), keys.canon({ a: [2, { c: 2, d: 1 }], b: 1 }), 'canon ignores key order');
  ok(keys.canon({ a: 1 }) !== keys.canon({ a: 2 }), 'canon sees a changed value');
  ok(keys.canon({ a: '1' }) !== keys.canon({ a: 1 }), 'canon tells "1" from 1');
  eq(keys.canon({ a: NaN, b: undefined, c: Infinity }), '{"a":null,"c":null}', 'canon drops undefined and turns NaN into null');
  eq(keys.canon([1, [2, [3]]]), '[1,[2,[3]]]', 'canon of nested arrays');

  /* ---------------------------------------------------------------- limiter */
  section('Rate limiter');
  {
    const clock = { t: 1000000 };
    const L = new Limiter(() => clock.t);
    const res = [];
    for (let i = 0; i < 6; i++) res.push(L.take('k', 5, 60000));
    eq(res, [true, true, true, true, true, false], 'five allowed, the sixth refused');
    ok(L.take('other', 5, 60000), 'another key is separate');
    clock.t += 59999;
    ok(!L.take('k', 5, 60000), 'still refused just before the window ends');
    clock.t += 2;
    ok(L.take('k', 5, 60000), 'allowed again once the first hits fall out of the window');
    eq(L.count('k', 60000), 1, 'count');
    clock.t += 10 * 3600000;
    L.sweep();
    eq(L.hits.size, 0, 'sweep forgets old keys');
    const small = new Limiter(() => clock.t, 3);
    ok(small.take('a', 1, 1000) && small.take('b', 1, 1000) && small.take('c', 1, 1000), 'fills');
    ok(!small.take('d', 1, 1000), 'a full table refuses new keys instead of growing');
  }

  /* ---------------------------------------------------------------- settings */
  section('Settings');
  {
    const good = { PASEL_ENV: 'production', PASEL_SECRET: 'x'.repeat(40), PASEL_ORIGIN: 'https://review.pasel-liberia.org', PASEL_DB: '/data/x.db', PASEL_MAIL_API_KEY: 'k', PASEL_MAIL_FROM: 'PASEL <r@pasel-liberia.org>' };
    const c = loadConfig(good);
    ok(c.ok && c.production && c.secure && c.cookieName === '__Host-pasel', 'a complete production setup is accepted');
    eq(c.mail.mode, 'resend', 'production defaults to real email');
    ok(c.blindVoting === true, 'blind voting is on by default');
    const probs = (over, drop) => { const e = { ...good, ...over }; (drop || []).forEach((k) => delete e[k]); return loadConfig(e).problems.join(' | '); };
    ok(/PASEL_SECRET/.test(probs({}, ['PASEL_SECRET'])), 'no secret in production is refused');
    ok(/PASEL_SECRET/.test(probs({ PASEL_SECRET: 'short' })), 'a short secret is refused');
    ok(/PASEL_ORIGIN/.test(probs({}, ['PASEL_ORIGIN'])), 'no origin in production is refused');
    ok(/PASEL_ORIGIN/.test(probs({ PASEL_ORIGIN: 'http://review.example.org' })), 'http origin in production is refused');
    ok(/PASEL_ORIGIN/.test(probs({ PASEL_ORIGIN: 'https://x.org/path' })), 'origin with a path is refused');
    ok(/PASEL_MAIL_API_KEY/.test(probs({}, ['PASEL_MAIL_API_KEY'])), 'real email without an API key is refused');
    ok(/PASEL_MAIL_FROM/.test(probs({}, ['PASEL_MAIL_FROM'])), 'real email without a from address is refused');
    ok(/emailed in production/.test(probs({ PASEL_MAIL: 'console' })), 'console mail in production is refused');
    ok(/emailed in production/.test(probs({ PASEL_MAIL: 'file' })), 'file mail in production is refused');
    const forced = loadConfig({ ...good, PASEL_MAIL: 'console', PASEL_ALLOW_TEST_MAIL: '1' });
    ok(forced.ok && forced.warnings.some((w) => /TEST MAIL/.test(w)), 'console mail only with the explicit test switch, and it warns loudly');
    ok(/PASEL_MAIL must be/.test(probs({ PASEL_MAIL: 'carrier-pigeon' })), 'unknown mail mode refused');
    ok(/PASEL_ADMIN_TOKEN/.test(probs({ PASEL_ADMIN_TOKEN: 'short' })), 'a short admin token is refused');
    ok(loadConfig({ ...good, PASEL_ADMIN_TOKEN: 'a'.repeat(30) }).ok, 'a long admin token is accepted');
    ok(loadConfig(good).adminToken === '', 'admin is off unless a token is set');
    const rail = { RAILWAY_ENVIRONMENT: 'production', PASEL_SECRET: 'x'.repeat(40), PASEL_ORIGIN: 'https://review.pasel-liberia.org', PASEL_MAIL_API_KEY: 'k', PASEL_MAIL_FROM: 'a <a@b.org>' };
    ok(/volume/i.test(loadConfig(rail).problems.join(' ')), 'Railway without a volume is refused (data would vanish)');
    const withVol = loadConfig({ ...rail, RAILWAY_VOLUME_MOUNT_PATH: '/data' });
    ok(withVol.ok && withVol.dbFile === '/data/pasel-review.db' && withVol.production && withVol.trustProxy, 'Railway with a volume: database goes on the volume, production mode, proxy header trusted');
    ok(!loadConfig({ ...rail, RAILWAY_VOLUME_MOUNT_PATH: '/data', PASEL_TRUST_PROXY: '0' }).trustProxy, 'proxy trust can be switched off');
    const dev = loadConfig({});
    ok(dev.ok && !dev.production && dev.secret.length >= 32 && dev.warnings.length === 1 && dev.mail.mode === 'console', 'development works with nothing set and says so');
    eq(loadConfig({ PORT: '8080' }).port, 8080, 'PORT is read');
    eq(loadConfig({ PORT: 'abc' }).port, 3000, 'a bad PORT falls back');
    eq(loadConfig({ PASEL_BLIND_VOTING: '0' }).blindVoting, false, 'blind voting can be switched off');
    eq(loadConfig({ PASEL_SESSION_HOURS: '9999' }).sessionHours, 72, 'limits are clamped');
    eq(loadConfig({ PASEL_CODE_ATTEMPTS: '0' }).codeAttempts, 1, 'at least one attempt');
  }

  /* ---------------------------------------------------------------- engine runner */
  section('Engine runner: time limit, crashes, queue');
  {
    const real = path.join(__dirname, '..', 'pasel-engine.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pasel-run-'));
    const fake = (name, body) => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, "exports.VERSION='9.9.9';exports.runSubmission=function(s){" + body + '};');
      return f;
    };
    const runner = makeRunner({ engineFile: real, timeoutMs: 20000, concurrency: 2, queueMax: 5 });
    const sample = JSON.parse(fs.readFileSync(path.join(__dirname, 'sample-submission.json'), 'utf8'));
    const out = await runner.run(sample);
    eq(JSON.stringify(out), JSON.stringify(JSON.parse(JSON.stringify(E.runSubmission(sample)))), 'the worker gives exactly the engine\'s own answer');
    ok(/^[0-9a-f]{64}$/.test(runner.engineInfo.sha256) && runner.engineInfo.version === E.VERSION, 'engine version and file fingerprint are reported');

    const slow = makeRunner({ engineFile: fake('loop.js', 'for(;;){}'), timeoutMs: 300, concurrency: 1, queueMax: 1 });
    const t0 = Date.now();
    let err = null;
    try { await slow.run({}); } catch (e) { err = e; }
    ok(err && err.code === 'engine_timeout' && Date.now() - t0 < 3000, 'an endless loop is stopped at the time limit');
    eq(slow.stats(), { running: 0, waiting: 0 }, 'the slot is freed after a timeout');

    const boom = makeRunner({ engineFile: fake('throw.js', "throw new Error('bad things')"), timeoutMs: 5000 });
    err = null; try { await boom.run({}); } catch (e) { err = e; }
    ok(err && err.code === 'engine_crash' && /bad things/.test(err.message), 'an engine that throws is reported, not fatal');

    const q = makeRunner({ engineFile: fake('loop2.js', 'for(;;){}'), timeoutMs: 400, concurrency: 1, queueMax: 1 });
    const results = await Promise.allSettled([q.run({}), q.run({}), q.run({})]);
    const codes = results.map((r) => (r.status === 'rejected' ? r.reason.code : 'ok'));
    ok(codes.filter((c) => c === 'busy').length === 1 && codes.filter((c) => c === 'engine_timeout').length === 2, 'with one slot and one waiting place, the third job is turned away as busy: ' + codes.join(','));
    eq(q.stats(), { running: 0, waiting: 0 }, 'everything drains');

    const many = makeRunner({ engineFile: real, timeoutMs: 20000, concurrency: 2, queueMax: 20 });
    const outs = await Promise.all(Array.from({ length: 8 }, () => many.run(sample)));
    ok(outs.every((o) => JSON.stringify(o) === JSON.stringify(outs[0])), 'eight runs through two workers all agree');
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().then(() => summary('logic tests')).catch((e) => { console.error(e); process.exit(1); });
