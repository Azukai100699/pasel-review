'use strict';
/* Tests through the real HTTP server: phone intake, director sign-in, voting, the audit log, admin. */
const http = require('http');
const { DatabaseSync } = require('node:sqlite');
const { ok, eq, section, summary } = require('./harness');
const H = require('../test/helper');
const E = require('../pasel-engine');
const keys = require('../keys');
const { verifyIntegrity } = require('../integrity');
const { Store } = require('../store');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const codeOf = (mail) => /\b(\d{6})\b/.exec(mail.text)[1];

async function waitMail(app, n) {
  for (let i = 0; i < 100 && app.mailer.outbox.length < n; i++) await sleep(10);
  return app.mailer.outbox[app.mailer.outbox.length - 1];
}

function withTitle(title, extra) {
  const s = H.clone(H.SAMPLE);
  s.meta.title = title;
  return Object.assign(s, extra || {});
}

/* A board of n directors (signed in), one engineer, ready to use. */
async function board(app, n = 3) {
  const names = ['Ann', 'Ben', 'Cy', 'Dee', 'Eli', 'Fay', 'Gus'];
  const dirs = [];
  const cs = [];
  for (let i = 0; i < n; i++) {
    const d = app.people.addDirector({ name: names[i] + ' Director', email: names[i].toLowerCase() + '@example.org' });
    dirs.push(d);
    cs.push(await H.signIn(app, d));
  }
  const eng = app.people.addEngineer({ name: 'Field Engineer', email: 'f@example.org' });
  return { dirs, cs, eng, ec: H.engineerClient(app, eng.key) };
}

async function submit(ec, title) {
  const r = await ec.post('/api/submissions', withTitle(title || 'Test pump'));
  if (r.status !== 201) throw new Error('submit failed ' + r.status + ' ' + r.text);
  return r.json;
}

const vote = (c, id, choice, comment, hash) => c.post2('/api/review/' + id + '/decision', { choice, comment, resultHash: hash });

async function main() {
  /* ================================================================ phone intake */
  section('Phone intake: keys');
  {
    const app = await H.start({}, { clock: true });
    const { ec, eng, dirs } = await board(app, 3);
    eq((await ec.get('/api/ping')).json.engineer.name, 'Field Engineer', 'a good key is recognised');
    eq((await H.client(app.base).get('/api/ping')).status, 401, 'no key: refused');
    eq((await H.client(app.base).get('/api/ping', { authorization: 'Bearer ' + eng.key.slice(0, -1) + (eng.key.endsWith('A') ? 'B' : 'A') })).status, 401, 'one wrong character: refused');
    eq((await H.client(app.base).get('/api/ping', { authorization: 'Basic ' + eng.key })).status, 401, 'wrong scheme: refused');
    eq((await H.client(app.base).get('/api/ping', { authorization: eng.key })).status, 401, 'no Bearer word: refused');
    eq((await H.client(app.base).get('/api/ping', { authorization: 'Bearer ' + dirs[0].key })).status, 401, 'a director key does not work as a phone key');
    eq((await H.client(app.base).get('/api/ping', { authorization: 'Bearer ' + eng.key.toLowerCase().replace(/-/g, ' ').replace(/ /g, '') })).status, 200, 'the same key typed in lower case without dashes works');
    eq((await H.client(app.base).get('/api/ping?key=' + eng.key)).status, 401, 'a key in the address is not accepted');
    const rev = app.people.addEngineer({ name: 'Left Team', email: 'x@example.org' });
    eq((await H.engineerClient(app, rev.key).get('/api/ping')).status, 200, 'a second engineer works');
    app.people.revokeEngineer(rev.id);
    eq((await H.engineerClient(app, rev.key).get('/api/ping')).status, 401, 'a revoked key stops working at once');
    eq((await ec.get('/api/ping')).status, 200, 'revoking one key does not touch another');
    for (let i = 0; i < 20; i++) await H.client(app.base).get('/api/ping', { authorization: 'Bearer PE-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA' });
    eq((await ec.get('/api/ping')).status, 429, 'after 20 wrong keys from one place, that place is paused');
    app.tick(16 * 60000);
    eq((await ec.get('/api/ping')).status, 200, 'and the pause ends');
    await app.stop();
  }

  section('Phone intake: what gets stored');
  {
    const app = await H.start({}, { clock: true });
    const { ec, eng, cs } = await board(app, 3);
    const body = withTitle('Pump A');
    body.meta.submittedBy = 'The Chairman <chair@pasel.org>';
    body.results = { cba: { npv: 99999999, decision: 'Accept' } }; // a forged result
    body.result = { forged: true };
    const r = await ec.post('/api/submissions', body);
    eq(r.status, 201, 'a good submission is accepted');
    const row = app.store.q('SELECT * FROM submissions WHERE id = ?').get(r.json.id);
    const mine = JSON.parse(row.result_json);
    eq(mine, JSON.parse(JSON.stringify(E.runSubmission(body))), 'the stored result is exactly what the engine produces from the input');
    ok(!JSON.stringify(mine).includes('99999999') && !mine.forged, 'a result smuggled in by the phone is ignored');
    eq(row.engineer_id, eng.id, 'the sender is the key holder');
    eq(JSON.parse(row.input_json).meta.submittedBy, 'The Chairman <chair@pasel.org>', 'the claimed name is kept only as part of the input');
    const det = (await cs[0].get('/api/review/' + r.json.id)).json.submission;
    eq(det.engineer, 'Field Engineer', 'directors see who really sent it (from the key), not who the file says');
    eq(det.provenance.engineVersion, E.VERSION, 'engine version recorded');
    ok(/^[0-9a-f]{64}$/.test(det.provenance.engineSha256) && /^[0-9a-f]{64}$/.test(det.provenance.inputHash) && /^[0-9a-f]{64}$/.test(det.provenance.resultHash), 'fingerprints recorded');
    eq(r.json.resultHash, det.provenance.resultHash, 'the phone is told the same result fingerprint');
    const rcv = app.store.q("SELECT * FROM audit WHERE action = 'submission.received'").get();
    ok(rcv && rcv.actor === 'engineer:' + eng.id && JSON.parse(rcv.detail).inputHash === row.input_hash, 'arrival is in the audit log');

    const before = {
      subs: app.store.q('SELECT COUNT(*) n FROM submissions').get().n,
      audit: app.store.q('SELECT COUNT(*) n FROM audit').get().n,
    };
    const bad = [
      ['wrong schema', { schema: 'x' }, 422, 'not_a_submission'],
      ['array', [1, 2], 422, 'not_a_submission'],
      ['no analyses', { schema: 'pasel.submission/1' }, 422, 'nothing_to_review'],
      ['unknown analysis', { schema: 'pasel.submission/1', analyses: ['nope'] }, 422, 'invalid_submission'],
      ['bad project', { schema: 'pasel.submission/1', analyses: ['cba'], project: { years: -1 } }, 422, 'invalid_submission'],
    ];
    for (const [name, b, status, code] of bad) {
      const x = await ec.post('/api/submissions', b);
      ok(x.status === status && x.json.error.code === code, name + ' -> ' + status + ' ' + code + ' (got ' + x.status + ' ' + (x.json && x.json.error && x.json.error.code) + ')');
    }
    const inv = await ec.post('/api/submissions', { schema: 'pasel.submission/1', analyses: ['cba'], project: { years: -1 } });
    ok(Array.isArray(inv.json.error.errors) && inv.json.error.errors[0].code === 'YEARS', 'the engine\'s own error list is returned so the engineer can fix it');
    const partial = H.clone(H.SAMPLE);
    partial.analyses = ['ahp', 'cba', 'nope'];
    eq((await ec.post('/api/submissions', partial)).status, 422, 'if one requested analysis fails, the whole submission is refused (no half answers)');
    eq((await ec.post('/api/submissions', 'not json', { 'content-type': 'application/json' })).status, 400, 'broken JSON: 400');
    eq((await ec.post('/api/submissions', '{"schema":"pasel.submission/1"}', { 'content-type': 'text/plain' })).status, 415, 'wrong content type: 415');
    eq((await ec.post('/api/submissions', '{"a":1}', { 'content-type': 'application/x-www-form-urlencoded' })).status, 415, 'form post: 415');
    const huge = H.clone(H.SAMPLE);
    huge.meta.notes = 'x'.repeat(1100000);
    eq((await ec.post('/api/submissions', huge)).status, 413, 'over 1 MB: 413');
    eq(app.store.q('SELECT COUNT(*) n FROM submissions').get().n, before.subs, 'none of the refused submissions were stored');
    eq(app.store.q('SELECT COUNT(*) n FROM audit').get().n, before.audit, 'and none were written to the audit log');
    const t = await ec.post('/api/submissions', withTitle('Line1\nLine2 ' + 'z'.repeat(400) + '<script>alert(1)</script>'));
    const tr = app.store.q('SELECT title FROM submissions WHERE id = ?').get(t.json.id).title;
    ok(tr.length === 200 && !tr.includes('\n'), 'a very long, multi-line title is shortened to one line');
    const t2 = await ec.post('/api/submissions', withTitle('<img src=x onerror=alert(1)>'));
    eq((await cs[0].get('/api/review/' + t2.json.id)).json.submission.title, '<img src=x onerror=alert(1)>', 'HTML in a title comes back as plain text (the page must show it as text)');
    const noTitle = H.clone(H.SAMPLE); delete noTitle.meta;
    eq((await cs[0].get('/api/review/' + (await ec.post('/api/submissions', noTitle)).json.id)).json.submission.title, '(untitled)', 'no title: shown as untitled');
    ok(verifyIntegrity(app.store).ok, 'the integrity check is clean after all this');
    await app.stop();
  }

  section('Phone intake: retries (Idempotency-Key)');
  {
    const app = await H.start({}, { clock: true });
    const { ec, eng } = await board(app, 3);
    const body = withTitle('Retry me');
    const h = { 'idempotency-key': 'retry-key-0001' };
    let runs = 0;
    const realRun = app.runner.run;
    app.runner.run = (...args) => { runs += 1; return realRun(...args); };
    const a = await ec.post('/api/submissions', body, h);
    const b = await ec.post('/api/submissions', body, h);
    eq(runs, 1, 'the repeat is recognised without running the engine a second time');
    ok(a.status === 201 && b.status === 200 && b.json.duplicate && b.json.id === a.json.id, 'sending the same thing twice stores it once');
    eq(app.store.q('SELECT COUNT(*) n FROM submissions').get().n, 1, 'one row');
    eq(app.store.q("SELECT COUNT(*) n FROM audit WHERE action = 'submission.received'").get().n, 1, 'one arrival line in the log');
    const c = await ec.post('/api/submissions', withTitle('A different one'), h);
    eq(c.status, 409, 'the same key with a different submission is a conflict');
    eq((await ec.post('/api/submissions', body, { 'idempotency-key': 'short' })).status, 400, 'a malformed key is refused');
    eq((await ec.post('/api/submissions', body, { 'idempotency-key': 'has spaces in it!!' })).status, 400, 'a key with odd characters is refused');
    const other = app.people.addEngineer({ name: 'Other', email: 'o@example.org' });
    const oc = H.engineerClient(app, other.key);
    eq((await oc.post('/api/submissions', withTitle('Different engineer'), h)).status, 201, 'another engineer can use the same key text');
    const par = await Promise.all(Array.from({ length: 5 }, () => ec.post('/api/submissions', withTitle('Parallel'), { 'idempotency-key': 'parallel-key-1' })));
    eq(par.map((x) => x.status).sort(), [200, 200, 200, 200, 201], 'five identical requests at once: one stored, four told "already have it"');
    eq(new Set(par.map((x) => x.json.id)).size, 1, 'they all get the same id');
    eq(app.store.q("SELECT COUNT(*) n FROM submissions WHERE client_key = 'parallel-key-1'").get().n, 1, 'only one row');
    void eng;
    await app.stop();
  }

  section('Phone intake: seeing your own submissions');
  {
    const app = await H.start({}, { clock: true });
    const { ec, cs, dirs } = await board(app, 3);
    const other = app.people.addEngineer({ name: 'Other', email: 'o@example.org' });
    const oc = H.engineerClient(app, other.key);
    const a = await submit(ec, 'Mine');
    const b = await submit(oc, 'Theirs');
    const mine = (await ec.get('/api/mine')).json.submissions;
    eq(mine.map((x) => x.title), ['Mine'], 'an engineer sees only their own list');
    eq((await ec.get('/api/mine/' + b.id)).status, 404, 'and cannot open someone else\'s submission');
    const open = (await ec.get('/api/mine/' + a.id)).json.submission;
    eq(open.status, 'pending', 'pending shown');
    ok(!('comments' in open) && !('decision' in open), 'while pending, no director comments or counts leak to the phone');
    await vote(cs[0], a.id, 'deny', 'Costs are missing for the pump house', a.resultHash);
    ok(!('comments' in (await ec.get('/api/mine/' + a.id)).json.submission), 'one vote in, still nothing leaks');
    await vote(cs[1], a.id, 'deny', 'Agree, add the missing costs', a.resultHash);
    const done = (await ec.get('/api/mine/' + a.id)).json.submission;
    eq(done.status, 'denied', 'the engineer sees the outcome');
    eq(done.comments.map((c) => c.comment).sort(), ['Agree, add the missing costs', 'Costs are missing for the pump house'], 'and the reasons, so they know what to fix');
    eq(done.decision, { approve: 0, deny: 2, boardSize: 3, required: 2 }, 'and the count');
    eq((await H.client(app.base).get('/api/mine')).status, 401, 'no key, no list');
    eq((await cs[0].get('/api/mine')).status, 401, 'a director session is not a phone key');
    void dirs;
    await app.stop();
  }

  /* ================================================================ sign-in */
  section('Director sign-in: both factors, and nothing to learn from the answers');
  {
    const app = await H.start({}, { clock: true });
    const A = app.people.addDirector({ name: 'Ann Director', email: 'ann@example.org' });
    const B = app.people.addDirector({ name: 'Ben Director', email: 'ben@example.org' });
    const c = H.client(app.base);
    const wrongKey = 'PD-' + 'A'.repeat(5) + '-' + 'B'.repeat(5) + '-CCCCC-DDDDD-EEEEE';
    const r1 = await c.post('/api/auth/start', { email: 'nobody@example.org', key: wrongKey });
    const r2 = await c.post('/api/auth/start', { email: A.email, key: wrongKey });
    const r3 = await c.post('/api/auth/start', { email: A.email, key: B.key });
    const r4 = await c.post('/api/auth/start', { email: A.email, key: A.key });
    ok(r1.status === 200 && r1.text === r2.text && r2.text === r3.text && r3.text === r4.text, 'unknown email, wrong key, another director\'s key and the right key all get the same reply');
    await sleep(100);
    eq(app.mailer.outbox.length, 1, 'only the right key produced an email');
    eq(app.mailer.outbox[0].to, 'ann@example.org', 'sent to the director\'s own address');
    ok(/expires in 10 minutes/.test(app.mailer.outbox[0].text) && !app.mailer.outbox[0].text.includes(A.key), 'the email has the code and never the key');
    for (const bad of [{}, { email: 5, key: 5 }, { email: B.email }, { key: B.key }, { email: [B.email], key: B.key }, { email: B.email, key: [B.key] }, { email: B.email, key: { toString: 1 } }]) {
      const x = await c.post('/api/auth/start', bad);
      ok(x.status === 200 && x.text === r1.text, 'odd input gets the same quiet reply: ' + JSON.stringify(bad).slice(0, 50));
    }
    eq((await c.post('/api/auth/start', 'nope', { 'content-type': 'application/json' })).status, 400, 'broken JSON is refused');

    // right code, but a session needs the code to match THIS director
    const code = codeOf(app.mailer.outbox[0]);
    const wrongPerson = await H.client(app.base).post('/api/auth/verify', { email: B.email, code });
    eq(wrongPerson.status, 401, 'Ann\'s code does not sign in Ben');
    const noKeyNoCode = await H.client(app.base).post('/api/auth/verify', { email: A.email, code: '000000' });
    eq(noKeyNoCode.status, 401, 'a guess does not sign in');
    const ok1 = await c.post('/api/auth/verify', { email: A.email, code });
    eq(ok1.status, 200, 'the right email and code sign in');
    const sc = ok1.headers.getSetCookie()[0];
    ok(/HttpOnly/i.test(sc) && /SameSite=Strict/i.test(sc) && /Path=\//.test(sc) && /Max-Age=43200/.test(sc), 'the cookie is HttpOnly, SameSite=Strict, site-wide, 12 hours: ' + sc.replace(/=[^;]+/, '=…'));
    ok(!/Secure/i.test(sc), 'no Secure flag on plain http (development)');
    ok(!ok1.text.includes(code), 'the code is not echoed back');
    const again = await H.client(app.base).post('/api/auth/verify', { email: A.email, code });
    eq(again.status, 401, 'a code works only once');
    eq((await c.get('/api/me')).json.director.email, 'ann@example.org', 'the session works');
    eq((await H.client(app.base).get('/api/me')).status, 401, 'without the cookie: no');
    await app.stop();
  }

  section('Director sign-in: guessing the code');
  {
    const app = await H.start({}, { clock: true });
    const A = app.people.addDirector({ name: 'Ann Director', email: 'ann@example.org' });
    const c = H.client(app.base);
    await c.post('/api/auth/start', { email: A.email, key: A.key });
    const code = codeOf(await waitMail(app, 1));
    const wrong = code === '123456' ? '654321' : '123456';
    for (let i = 0; i < 5; i++) eq((await c.post('/api/auth/verify', { email: A.email, code: wrong })).status, 401, 'wrong guess ' + (i + 1));
    eq((await c.post('/api/auth/verify', { email: A.email, code })).status, 401, 'after 5 wrong guesses the code is dead, even if the next one is right');
    app.tick(16 * 60000); // new window for the per-address limit
    await c.post('/api/auth/start', { email: A.email, key: A.key });
    const code2 = codeOf(await waitMail(app, 2));
    for (let i = 0; i < 4; i++) await c.post('/api/auth/verify', { email: A.email, code: wrong === code2 ? '000001' : wrong });
    eq((await c.post('/api/auth/verify', { email: A.email, code: code2 })).status, 200, 'four wrong guesses leave the code alive');
    // format problems never reach the database
    for (const bad of ['', 'abcdef', '12345', '1234567', '12 34 5', null, 123456, ['123456'], { a: 1 }]) {
      const x = await H.client(app.base).post('/api/auth/verify', { email: A.email, code: bad });
      ok(x.status === 401 || x.status === 429, 'a malformed code is refused: ' + JSON.stringify(bad));
    }
    // a newer code replaces the older one
    app.tick(16 * 60000);
    const d = H.client(app.base);
    await d.post('/api/auth/start', { email: A.email, key: A.key });
    const first = codeOf(await waitMail(app, 3));
    app.tick(31000);
    await d.post('/api/auth/start', { email: A.email, key: A.key });
    const second = codeOf(await waitMail(app, 4));
    eq((await d.post('/api/auth/verify', { email: A.email, code: first })).status, 401, 'asking for a new code cancels the old one');
    eq((await d.post('/api/auth/verify', { email: A.email, code: second })).status, 200, 'and the new one works');
    await app.stop();
  }

  section('Director sign-in: expiry, throttles, limits');
  {
    const app = await H.start({}, { clock: true });
    const A = app.people.addDirector({ name: 'Ann Director', email: 'ann@example.org' });
    const c = H.client(app.base);
    await c.post('/api/auth/start', { email: A.email, key: A.key });
    const code = codeOf(await waitMail(app, 1));
    app.tick(10 * 60000 + 1000);
    eq((await c.post('/api/auth/verify', { email: A.email, code })).status, 401, 'a code older than 10 minutes is refused');
    app.tick(31000);
    await c.post('/api/auth/start', { email: A.email, key: A.key });
    await c.post('/api/auth/start', { email: A.email, key: A.key });
    await sleep(100);
    eq(app.mailer.outbox.length, 2, 'two requests within 30 seconds send one email (no inbox flooding)');
    app.tick(60 * 60000);
    // IP limit on start
    const results = [];
    for (let i = 0; i < 24; i++) results.push((await H.client(app.base).post('/api/auth/start', { email: 'x' + i + '@example.org', key: 'PD-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA' })).status);
    eq(results.slice(0, 20).every((s) => s === 200) && results.slice(20).every((s) => s === 429), true, 'after 20 sign-in starts from one place in 15 minutes, further ones are refused');
    app.tick(16 * 60000);
    eq((await H.client(app.base).post('/api/auth/start', { email: 'x@example.org', key: 'PD-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA' })).status, 200, 'and that clears');
    // pair limit
    const pair = [];
    for (let i = 0; i < 8; i++) pair.push((await H.client(app.base).post('/api/auth/start', { email: A.email, key: 'PD-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA' })).status);
    eq(pair, [200, 200, 200, 200, 200, 200, 429, 429], 'six tries per address and place, then refused');
    app.tick(16 * 60000);
    const vres = [];
    for (let i = 0; i < 12; i++) vres.push((await H.client(app.base).post('/api/auth/verify', { email: A.email, code: '000000' })).status);
    ok(vres.slice(0, 10).every((s) => s === 401) && vres.slice(10).every((s) => s === 429), 'ten code tries per address and place in 15 minutes, then refused');
    await app.stop();
  }

  section('Director sign-in: other people\'s addresses are not affected');
  {
    const app = await H.start({ PASEL_TRUST_PROXY: '1' }, { clock: true });
    const A = app.people.addDirector({ name: 'Ann Director', email: 'ann@example.org' });
    for (let i = 0; i < 6; i++) await H.client(app.base).post('/api/auth/start', { email: A.email, key: 'PD-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA' }, { 'x-real-ip': '203.0.113.9' });
    eq((await H.client(app.base).post('/api/auth/start', { email: A.email, key: 'PD-AAAAA-AAAAA-AAAAA-AAAAA-AAAAA' }, { 'x-real-ip': '203.0.113.9' })).status, 429, 'an attacker at one address is paused');
    const c = await H.signIn(app, A);
    eq((await c.get('/api/me')).status, 200, 'the real director, at another address, signs in fine (no lock-out by name)');
    await app.stop();
    const app2 = await H.start({ PASEL_TRUST_PROXY: '0' }, { clock: true });
    const r = [];
    for (let i = 0; i < 22; i++) r.push((await H.client(app2.base).post('/api/auth/start', { email: 'q@example.org', key: 'x' }, { 'x-real-ip': '198.51.100.' + i })).status);
    eq(r.filter((s) => s === 429).length > 0, true, 'when the proxy header is not trusted, a forged X-Real-IP does not dodge the limits');
    await app2.stop();
  }

  section('Sessions: logout, idle and absolute expiry, removal');
  {
    const app = await H.start({ PASEL_SESSION_HOURS: '1', PASEL_IDLE_MINUTES: '20' }, { clock: true });
    const A = app.people.addDirector({ name: 'Ann Director', email: 'ann@example.org' });
    const B = app.people.addDirector({ name: 'Ben Director', email: 'ben@example.org' });
    const c1 = await H.signIn(app, A);
    const c2 = await H.signIn(app, A);
    const tok1 = c1.jar.pasel;
    const tok2 = c2.jar.pasel;
    ok(tok1 && tok2 && tok1 !== tok2 && tok1.length >= 40, 'every sign-in gets a new random token');
    ok(!JSON.stringify(app.store.q('SELECT * FROM sessions').all()).includes(tok1), 'the token itself is not stored, only a hash');
    eq((await c1.get('/api/me')).status, 200, 'session works');
    const lo = await c1.post('/api/auth/logout', {}, { 'x-pasel-csrf': c1.csrf });
    eq(lo.status, 200, 'logout');
    ok(/Max-Age=0/.test(lo.headers.getSetCookie()[0]), 'the cookie is cleared');
    const stale = H.client(app.base);
    stale.jar.pasel = tok1;
    eq((await stale.get('/api/me')).status, 401, 'the old token is dead on the server, not just forgotten by the browser');
    eq((await c2.get('/api/me')).status, 200, 'logging out one session does not end another');
    app.tick(19 * 60000);
    eq((await c2.get('/api/me')).status, 200, 'activity inside the idle limit keeps it alive');
    app.tick(19 * 60000);
    eq((await c2.get('/api/me')).status, 200, 'and again (38 minutes in, but never idle for 20)');
    app.tick(19 * 60000);
    eq((await c2.get('/api/me')).status, 200, 'and again (57 minutes in)');
    app.tick(5 * 60000);
    eq((await c2.get('/api/me')).status, 401, 'after one hour in total it ends even though it was in use (absolute limit)');
    const c3 = await H.signIn(app, A);
    app.tick(21 * 60000);
    eq((await c3.get('/api/me')).status, 401, 'idle for 20 minutes: ended');
    const c4 = await H.signIn(app, B);
    eq((await c4.get('/api/me')).status, 200, 'Ben signs in');
    app.people.removeDirector(B.id);
    eq((await c4.get('/api/me')).status, 401, 'a removed director\'s open session stops working immediately');
    const c5 = H.client(app.base);
    await c5.post('/api/auth/start', { email: B.email, key: B.key });
    await sleep(60);
    eq(app.mailer.outbox.filter((m) => m.to === 'ben@example.org').length, 1, 'a removed director gets no new code (only the earlier sign-in one exists)');
    await app.stop();
  }

  section('Sign-in: old codes stay dead, removed directors get nothing');
  {
    const app = await H.start({}, { clock: true });
    const A = app.people.addDirector({ name: 'Ann Director', email: 'ann@example.org' });
    const c = H.client(app.base);
    await c.post('/api/auth/start', { email: A.email, key: A.key });
    const first = codeOf(await waitMail(app, 1));
    app.tick(31000);
    await c.post('/api/auth/start', { email: A.email, key: A.key });
    const second = codeOf(await waitMail(app, 2));
    ok(first !== second, 'a second request gives a different code');
    eq((await c.post('/api/auth/verify', { email: A.email, code: first })).status, 401, 'the first code stops working as soon as a newer one is sent');
    eq((await c.post('/api/auth/verify', { email: A.email, code: second })).status, 200, 'the newest code works');
    eq((await c.post('/api/auth/verify', { email: A.email, code: first })).status, 401, 'the first code is still dead after the newest one has been used');

    // The newest code is burned by wrong guesses; the older one must not come back to life.
    const B = app.people.addDirector({ name: 'Ben Director', email: 'ben@example.org' });
    const d = H.client(app.base);
    app.tick(31000);
    await d.post('/api/auth/start', { email: B.email, key: B.key });
    const b1 = codeOf(await waitMail(app, 3));
    app.tick(31000);
    await d.post('/api/auth/start', { email: B.email, key: B.key });
    const b2 = codeOf(await waitMail(app, 4));
    const wrong = b2 === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await d.post('/api/auth/verify', { email: B.email, code: wrong });
    eq((await d.post('/api/auth/verify', { email: B.email, code: b2 })).status, 401, 'five wrong guesses burn the newest code');
    eq((await d.post('/api/auth/verify', { email: B.email, code: b1 })).status, 401, 'and the older code does not become usable instead');

    // A director who has been removed is not even sent a code, even with the right key.
    app.tick(16 * 60000);
    const C = app.people.addDirector({ name: 'Cy Director', email: 'cy@example.org' });
    app.people.removeDirector(C.id);
    const sent = app.mailer.outbox.length;
    const r = await H.client(app.base).post('/api/auth/start', { email: C.email, key: C.key });
    await sleep(120);
    eq([r.status, app.mailer.outbox.length], [200, sent], 'a removed director with the right key gets the usual reply and no email');
    await app.stop();
  }

  section('Voting: the check inside the vote itself (not only the sign-in)');
  {
    const app = await H.start({}, { clock: true });
    const { dirs, cs, ec } = await board(app, 3);
    const s = await submit(ec, 'Direct vote');
    app.people.removeDirector(dirs[2].id);
    let err = null;
    try { app.subs.decide({ director: { id: dirs[2].id }, id: s.id, choice: 'approve', comment: '', resultHash: s.resultHash }); } catch (e) { err = e; }
    eq([err && err.status, err && err.code], [403, 'not_on_board'], 'a director who has left the board cannot vote, even if something let them reach the vote');
    eq(app.store.q('SELECT COUNT(*) n FROM decisions WHERE director_id = ?').get(dirs[2].id).n, 0, 'nothing was recorded');
    await vote(cs[0], s.id, 'approve', '', s.resultHash);
    await app.stop();
  }

  section('Sessions: cookie flags over https, and forged requests');
  {
    const app = await H.start({ PASEL_ORIGIN: 'https://review.pasel-liberia.org' }, { clock: true });
    const A = app.people.addDirector({ name: 'Ann Director', email: 'ann@example.org' });
    const c = H.client(app.base);
    await c.post('/api/auth/start', { email: A.email, key: A.key });
    const code = codeOf(await waitMail(app, 1));
    const v = await c.post('/api/auth/verify', { email: A.email, code });
    const sc = v.headers.getSetCookie()[0];
    ok(sc.startsWith('__Host-pasel=') && /; Secure/.test(sc) && /HttpOnly/.test(sc) && /SameSite=Strict/.test(sc) && /Path=\//.test(sc) && !/Domain=/i.test(sc), 'https: the cookie is __Host-, Secure, HttpOnly, SameSite=Strict, no Domain');
    ok(/max-age=31536000/i.test(v.headers.get('strict-transport-security') || ''), 'HSTS is sent');
    const me = await c.get('/api/me');
    c.csrf = me.json.csrf;
    eq((await c.post('/api/auth/logout', {})).status, 403, 'a state-changing request without the page\'s secret is refused');
    eq((await c.post('/api/auth/logout', {}, { 'x-pasel-csrf': 'a'.repeat(64) })).status, 403, 'a wrong secret is refused');
    eq((await c.post('/api/auth/logout', {}, { 'x-pasel-csrf': c.csrf, origin: 'https://evil.example' })).status, 403, 'a request claiming to come from another website is refused');
    eq((await c.post('/api/auth/logout', {}, { 'x-pasel-csrf': c.csrf, 'sec-fetch-site': 'cross-site' })).status, 403, 'a browser-marked cross-site request is refused');
    eq((await c.post('/api/auth/start', { email: A.email, key: A.key }, { origin: 'https://evil.example' })).status, 403, 'sign-in from another website is refused');
    eq((await c.post('/api/auth/verify', { email: A.email, code: '123456' }, { origin: 'https://evil.example' })).status, 403, 'a code sent from another website is refused (before the code is even looked at)');
    eq((await c.post('/api/auth/verify', { email: A.email, code: '123456' }, { 'sec-fetch-site': 'cross-site' })).status, 403, 'a browser-marked cross-site code request is refused');
    eq((await c.post('/api/auth/logout', {}, { 'x-pasel-csrf': c.csrf, origin: 'https://review.pasel-liberia.org', 'sec-fetch-site': 'same-origin' })).status, 200, 'the page itself is allowed');
    await app.stop();
  }

  /* ================================================================ voting */
  section('Voting: the basics');
  {
    const app = await H.start({}, { clock: true });
    const { cs, ec, dirs } = await board(app, 3);
    const s = await submit(ec, 'Vote on me');
    const h = s.resultHash;
    let r = await cs[0].get('/api/review/' + s.id);
    eq(r.json.submission.votes, null, 'before voting you cannot see anyone\'s votes');
    ok(!('approve' in r.json.submission.tally) && r.json.submission.tally.cast === 0 && r.json.submission.tally.required === 2 && r.json.submission.tally.boardSize === 3, 'before voting, only "0 of 3 have voted, 2 needed" is shown');
    eq((await vote(cs[0], s.id, 'maybe', '', h)).status, 400, 'a choice other than approve/deny is refused');
    eq((await vote(cs[0], s.id, 'deny', '', h)).json.error.code, 'comment_required', 'deny needs a reason');
    eq((await vote(cs[0], s.id, 'deny', 'too short', h)).json.error.code, 'comment_required', 'a very short reason is not enough');
    eq((await vote(cs[0], s.id, 'approve', 'x'.repeat(2001), h)).json.error.code, 'comment_too_long', 'a reason over 2000 characters is refused');
    eq((await vote(cs[0], s.id, 'approve', '', 'f'.repeat(64))).json.error.code, 'content_changed', 'a vote on a result fingerprint that is not on record is refused');
    eq((await vote(cs[0], s.id, 'approve', '', undefined)).json.error.code, 'content_changed', 'no fingerprint: refused');
    eq((await vote(cs[0], 9999, 'approve', '', h)).status, 404, 'unknown submission: 404');
    eq(app.store.q('SELECT COUNT(*) n FROM decisions').get().n, 0, 'no refused vote was recorded');
    r = await cs[0].post2('/api/review/' + s.id + '/decision', { choice: 'approve', comment: 'Numbers check out', resultHash: h, directorId: 2 });
    eq(r.status, 200, 'approve with a comment');
    eq(app.store.q('SELECT director_id FROM decisions').get().director_id, dirs[0].id, 'the vote is recorded for the signed-in director, whatever the body says');
    const t = r.json.submission.tally;
    ok(t.myChoice === 'approve' && t.approve === 1 && t.deny === 0 && t.cast === 1 && r.json.submission.status === 'pending', 'after voting you see the tally; still pending after one of three');
    eq(r.json.submission.votes.map((v) => [v.director, v.choice]), [['Ann Director', 'approve']], 'and who voted');
    const other = (await cs[1].get('/api/review/' + s.id)).json.submission;
    eq(other.votes, null, 'Ben, who has not voted, still cannot see Ann\'s vote');
    ok(other.tally.cast === 1 && !('approve' in other.tally), 'he only sees that one of three has voted');
    const list = (await cs[1].get('/api/review')).json.submissions[0];
    ok(!('approve' in list.tally) && list.tally.cast === 1 && list.tally.myChoice === null, 'the list does not leak either');
    const dup = await vote(cs[0], s.id, 'deny', 'changed my mind, sorry', h);
    eq([dup.status, dup.json.error.code], [409, 'already_voted'], 'a vote cannot be changed');
    eq(app.store.q('SELECT choice FROM decisions').get().choice, 'approve', 'and the first vote stands');
    r = await vote(cs[1], s.id, 'approve', '', h);
    eq([r.json.submission.status, r.json.submission.final.cause, r.json.submission.final.required], ['approved', 'vote', 2], 'the second approval makes 2 of 3: approved');
    ok(r.json.submission.decidedAt, 'decision time recorded');
    eq(r.json.submission.final.voters.map((v) => v.name), ['Ann Director', 'Ben Director'], 'the record names who decided it');
    const late = await vote(cs[2], s.id, 'deny', 'I disagree with this result', h);
    eq([late.status, late.json.error.code], [409, 'locked'], 'the third director cannot vote after it is decided');
    eq((await cs[2].get('/api/review/' + s.id)).json.submission.votes.length, 2, 'once decided, everyone can see how it went');
    eq(app.store.q('SELECT COUNT(*) n FROM decisions').get().n, 2, 'two votes stored');
    const fin = app.store.q("SELECT * FROM audit WHERE action = 'submission.final'").all();
    eq(fin.length, 1, 'one decision line in the audit log');
    ok(verifyIntegrity(app.store).ok, 'integrity clean');
    await app.stop();
  }

  section('Voting: denial, split votes, and other board sizes');
  {
    const app = await H.start({}, { clock: true });
    const { cs, ec } = await board(app, 3);
    let s = await submit(ec, 'Two deny');
    await vote(cs[0], s.id, 'deny', 'Missing the maintenance costs', s.resultHash);
    await vote(cs[1], s.id, 'deny', 'Agree: maintenance is missing', s.resultHash);
    eq(app.subs.row(s.id).status, 'denied', 'two of three deny: denied');
    s = await submit(ec, 'Split');
    await vote(cs[0], s.id, 'approve', '', s.resultHash);
    await vote(cs[1], s.id, 'deny', 'The discount rate looks too low', s.resultHash);
    eq(app.subs.row(s.id).status, 'pending', 'one each: still open');
    const t = (await cs[0].get('/api/review/' + s.id)).json.submission.tally;
    ok(t.cast === 2 && t.outstanding === 1 && !t.stalled, 'one vote left, not stalled');
    await vote(cs[2], s.id, 'approve', '', s.resultHash);
    eq(app.subs.row(s.id).status, 'approved', 'the tie-breaker decides: approved 2 to 1');
    eq(JSON.parse(app.subs.row(s.id).final_json).deny, 1, 'the record shows 2 to 1');
    eq((await cs[1].get('/api/review?status=approved')).json.submissions.length, 1, 'filter: approved');
    eq((await cs[1].get('/api/review?status=denied')).json.submissions.length, 1, 'filter: denied');
    eq((await cs[1].get('/api/review?status=pending')).json.submissions.length, 0, 'filter: pending');
    eq((await cs[1].get('/api/review?status=bogus')).json.submissions.length, 2, 'an unknown filter shows everything rather than failing');
    await app.stop();

    const app2 = await H.start({}, { clock: true });
    const b2 = await board(app2, 2);
    const s2 = await submit(b2.ec, 'Two directors, split');
    await vote(b2.cs[0], s2.id, 'approve', '', s2.resultHash);
    await vote(b2.cs[1], s2.id, 'deny', 'I do not agree with the benefit estimate', s2.resultHash);
    const d2 = (await b2.cs[0].get('/api/review/' + s2.id)).json.submission;
    ok(d2.status === 'pending' && d2.tally.stalled, 'a board of two split 1 to 1 is shown as stalled (nobody can reach a majority)');
    await app2.stop();

    const app4 = await H.start({}, { clock: true });
    const b4 = await board(app4, 4);
    const s4 = await submit(b4.ec, 'Four directors');
    ok(b4.cs.length === 4, 'four directors');
    await vote(b4.cs[0], s4.id, 'approve', '', s4.resultHash);
    await vote(b4.cs[1], s4.id, 'approve', '', s4.resultHash);
    eq(app4.subs.row(s4.id).status, 'pending', 'on a board of four, two approvals are not a majority');
    await vote(b4.cs[2], s4.id, 'deny', 'Needs a second look at the numbers', s4.resultHash);
    await vote(b4.cs[3], s4.id, 'deny', 'Agree, needs a second look', s4.resultHash);
    ok((await b4.cs[0].get('/api/review/' + s4.id)).json.submission.tally.stalled, '2 to 2 on four: stalled');
    await app4.stop();

    const app1 = await H.start({}, { clock: true });
    const b1 = await board(app1, 1);
    const s1 = await submit(b1.ec, 'One director');
    await vote(b1.cs[0], s1.id, 'approve', '', s1.resultHash);
    eq(app1.subs.row(s1.id).status, 'approved', 'a board of one: that director decides');
    await app1.stop();
  }

  section('Voting: the board changes while a submission is open');
  {
    const app = await H.start({}, { clock: true });
    const { cs, ec, dirs } = await board(app, 2);
    const s = await submit(ec, 'Board of two');
    await vote(cs[0], s.id, 'approve', '', s.resultHash);
    eq(app.subs.row(s.id).status, 'pending', 'one approval on a board of two is not enough');
    app.people.removeDirector(dirs[1].id);
    const row = app.subs.row(s.id);
    eq(row.status, 'approved', 'when the other director leaves, the remaining one is the whole board and the open vote now carries it');
    const fin = JSON.parse(row.final_json);
    eq([fin.cause, fin.boardSize, fin.required], ['board_change', 1, 1], 'recorded as decided by a board change');
    ok(verifyIntegrity(app.store).ok, 'integrity clean');
    await app.stop();

    const a5 = await H.start({}, { clock: true });
    const b5 = await board(a5, 5);
    const s5 = await submit(b5.ec, 'Five directors');
    await vote(b5.cs[0], s5.id, 'approve', '', s5.resultHash);
    await vote(b5.cs[1], s5.id, 'approve', '', s5.resultHash);
    a5.people.removeDirector(b5.dirs[1].id); // Ben leaves: his vote no longer counts; board is 4, needs 3
    eq(a5.subs.row(s5.id).status, 'pending', 'a removed director\'s vote stops counting');
    const mid = (await b5.cs[0].get('/api/review/' + s5.id)).json.submission;
    ok(mid.tally.approve === 1 && mid.tally.boardSize === 4 && mid.tally.required === 3, 'tally now 1 approve, board 4, 3 needed');
    ok(mid.votes.some((v) => v.director === 'Ben Director' && v.counts === false), 'his vote is still shown, marked as not counting');
    await vote(b5.cs[2], s5.id, 'approve', '', s5.resultHash);
    eq(a5.subs.row(s5.id).status, 'pending', '2 of 4 is not enough');
    await vote(b5.cs[3], s5.id, 'approve', '', s5.resultHash);
    const f5 = JSON.parse(a5.subs.row(s5.id).final_json);
    eq([a5.subs.row(s5.id).status, f5.approve, f5.boardSize], ['approved', 3, 4], 'approved by 3 of 4');
    eq(f5.voters.map((v) => v.name), ['Ann Director', 'Cy Director', 'Dee Director'], 'and the record leaves out the director who had left');
    a5.people.addDirector({ name: 'New Person', email: 'new@example.org' });
    a5.people.removeDirector(b5.dirs[0].id);
    eq(a5.subs.row(s5.id).status, 'approved', 'a decided submission stays decided when the board changes later');
    ok(verifyIntegrity(a5.store).ok, 'integrity clean after all the changes');
    await a5.stop();

    const a6 = await H.start({}, { clock: true });
    const b6 = await board(a6, 2);
    const s6 = await submit(b6.ec, 'Grow the board');
    await vote(b6.cs[0], s6.id, 'approve', '', s6.resultHash);
    await vote(b6.cs[1], s6.id, 'deny', 'The yield assumption looks optimistic', s6.resultHash);
    ok((await b6.cs[0].get('/api/review/' + s6.id)).json.submission.tally.stalled, 'stalled with two');
    const newD = a6.people.addDirector({ name: 'Third Director', email: 'third@example.org' });
    const c3 = await H.signIn(a6, newD);
    const t6 = (await b6.cs[0].get('/api/review/' + s6.id)).json.submission.tally;
    ok(!t6.stalled && t6.required === 2 && t6.boardSize === 3, 'adding a director un-stalls it');
    await vote(c3, s6.id, 'approve', '', s6.resultHash);
    eq(a6.subs.row(s6.id).status, 'approved', 'the new director\'s vote decides it');
    await a6.stop();
  }

  section('Voting: three directors at the same moment');
  {
    const app = await H.start({}, { clock: true });
    const { cs, ec } = await board(app, 3);
    const s = await submit(ec, 'Race');
    const rs = await Promise.all(cs.map((c, i) => vote(c, s.id, i === 2 ? 'deny' : 'approve', i === 2 ? 'I would deny this one' : '', s.resultHash)));
    const statuses = rs.map((r) => r.status).sort();
    ok(statuses.filter((x) => x === 200).length >= 2, 'at least two votes got in: ' + statuses.join(','));
    ok(rs.every((r) => r.status === 200 || (r.status === 409 && r.json.error.code === 'locked')), 'anyone who lost the race was told it is locked');
    const row = app.subs.row(s.id);
    ok(row.status === 'approved' || row.status === 'denied', 'decided: ' + row.status);
    const n = app.store.q('SELECT COUNT(*) n FROM decisions').get().n;
    eq(app.store.q("SELECT COUNT(*) n FROM audit WHERE action = 'submission.final'").get().n, 1, 'decided exactly once');
    ok(n === 2 || n === 3, 'two or three votes stored (' + n + ')');
    ok(verifyIntegrity(app.store).ok, 'integrity clean');
    await app.stop();
  }

  section('Voting: the setting that shows votes openly');
  {
    const app = await H.start({ PASEL_BLIND_VOTING: '0' }, { clock: true });
    const { cs, ec } = await board(app, 3);
    const s = await submit(ec, 'Open voting');
    await vote(cs[0], s.id, 'approve', 'fine', s.resultHash);
    const d = (await cs[1].get('/api/review/' + s.id)).json.submission;
    ok(d.votes && d.votes.length === 1 && d.tally.approve === 1, 'with blind voting off, everyone sees the votes as they come in');
    await app.stop();
  }

  section('Re-checking a result');
  {
    const app = await H.start({}, { clock: true });
    const { cs, ec } = await board(app, 3);
    const s = await submit(ec, 'Check me');
    const r = (await cs[0].post2('/api/review/' + s.id + '/verify', {})).json.check;
    ok(r.match && r.storedIntact && r.sameEngine && r.resultHashNow === s.resultHash, 'the engine run again gives the same fingerprint');
    const db = new DatabaseSync(app.cfg.dbFile);
    db.exec('DROP TRIGGER submissions_no_edit');
    const stored = JSON.parse(app.subs.row(s.id).result_json);
    stored.results.cba.npv += 1000;
    db.prepare('UPDATE submissions SET result_json = ? WHERE id = ?').run(JSON.stringify(stored), s.id);
    const r2 = (await cs[0].post2('/api/review/' + s.id + '/verify', {})).json.check;
    ok(r2.match === true && r2.storedIntact === false, 'if the stored result was altered, the re-check says the stored copy is no longer intact');
    db.close();
    eq((await cs[0].post('/api/review/' + s.id + '/verify', {})).status, 403, 'a re-check needs the page secret');
    eq((await H.client(app.base).post('/api/review/' + s.id + '/verify', {})).status, 401, 'and a sign-in');
    await app.stop();
  }

  /* ================================================================ what each kind of user can reach */
  section('Who can reach what');
  {
    const app = await H.start({}, { clock: true });
    const { cs, ec, eng } = await board(app, 3);
    const s = await submit(ec, 'Private');
    const anon = H.client(app.base);
    for (const [m, u] of [['GET', '/api/me'], ['GET', '/api/review'], ['GET', '/api/review/' + s.id], ['POST', '/api/review/' + s.id + '/decision'], ['POST', '/api/review/' + s.id + '/verify'], ['GET', '/api/audit'], ['POST', '/api/auth/logout']]) {
      const x = await anon.call(m, u, m === 'POST' ? {} : undefined);
      ok(x.status === 401, 'nobody signed in: ' + m + ' ' + u + ' -> ' + x.status);
    }
    const phone = H.engineerClient(app, eng.key);
    for (const u of ['/api/me', '/api/review', '/api/review/' + s.id, '/api/audit']) {
      ok((await phone.get(u)).status === 401, 'a phone key cannot use the director area: ' + u);
    }
    ok((await phone.post('/api/review/' + s.id + '/decision', { choice: 'approve', resultHash: s.resultHash })).status === 401, 'a phone key cannot vote');
    for (const u of ['/api/admin/overview', '/api/admin/export', '/api/admin/verify']) {
      ok((await cs[0].get(u)).status === 401, 'a director session is not admin: ' + u);
      ok((await phone.get(u)).status === 401, 'a phone key is not admin: ' + u);
    }
    ok((await cs[0].post('/api/submissions', withTitle('x'))).status === 401, 'a director session cannot submit as an engineer');
    const au = (await cs[0].get('/api/audit')).json;
    ok(au.integrity.ok && Array.isArray(au.entries) && au.entries.every((e) => e.hash && e.action), 'a director can read the audit log');
    ok(!JSON.stringify(au).includes('key_hash') && !JSON.stringify(au).includes('"seal"'), 'which carries no secrets');
    const me = (await cs[0].get('/api/me')).json;
    ok(!JSON.stringify(me).includes(app.cfg.secret) && me.csrf.length === 64, 'the sign-in info carries no secret');
    ok(!JSON.stringify((await cs[0].get('/api/review/' + s.id)).json).includes('key_hash'), 'submission pages carry no key hashes');
    eq((await cs[0].get('/api/review/abc')).status, 404, 'a bad id is a plain 404');
    eq((await cs[0].get('/api/review/1;DROP TABLE directors')).status, 404, 'an injection attempt in the address is a plain 404');
    eq((await cs[0].get('/api/review?limit=-5&offset=abc')).status, 200, 'odd paging values are tamed');
    eq(app.store.q('SELECT COUNT(*) n FROM directors').get().n, 3, 'tables intact');
    await app.stop();
  }

  /* ================================================================ audit and tamper detection */
  section('Audit log and tamper detection');
  {
    async function scenario() {
      const app = await H.start({}, { clock: true });
      const b = await board(app, 3);
      const s1 = await submit(b.ec, 'First');
      const s2 = await submit(b.ec, 'Second');
      await vote(b.cs[0], s1.id, 'approve', 'ok', s1.resultHash);
      await vote(b.cs[1], s1.id, 'approve', '', s1.resultHash);
      await vote(b.cs[0], s2.id, 'approve', 'also ok', s2.resultHash);
      app.s1 = s1; app.s2 = s2; app.b = b;
      app.attack = (fn) => {
        const db = new DatabaseSync(app.cfg.dbFile);
        db.exec('PRAGMA busy_timeout=5000');
        for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) db.exec('DROP TRIGGER ' + t.name);
        try { fn(db); } finally { db.close(); }
      };
      return app;
    }
    const codes = (app) => verifyIntegrity(app.store).problems.map((p) => p.code);

    let app = await scenario();
    const clean = verifyIntegrity(app.store);
    ok(clean.ok && clean.problems.length === 0 && clean.checked.auditLines > 10, 'a normal database passes (' + clean.checked.auditLines + ' log lines)');
    eq(clean.checked.votes, 3, 'counts what it checked');
    // the program's own connection cannot edit history (speed bumps)
    for (const sql of ["UPDATE audit SET detail = '{}' WHERE id = 1", 'DELETE FROM audit WHERE id = 1', "UPDATE decisions SET choice = 'deny' WHERE id = 1", 'DELETE FROM decisions WHERE id = 1',
      "UPDATE submissions SET result_json = '{}' WHERE id = 1", "UPDATE submissions SET title = 'x' WHERE id = 1", 'DELETE FROM submissions WHERE id = 1']) {
      let threw = false;
      try { app.store.db.exec(sql); } catch (_) { threw = true; }
      ok(threw, 'the database itself refuses: ' + sql);
    }
    ok(verifyIntegrity(app.store).ok, 'refused edits changed nothing');
    // a different secret: chain intact, seals do not match
    const other = new Store(app.cfg.dbFile, 'a-completely-different-secret-value-xx');
    const sealOnly = verifyIntegrity(other).problems.map((p) => p.code);
    eq(sealOnly, ['audit_seal'], 'with the wrong server secret only the seal check complains');
    other.close();
    await app.stop();

    const cases = [
      ['edit an audit line', (db) => db.exec("UPDATE audit SET detail = '{\"x\":1}' WHERE id = 3"), ['audit_edited']],
      ['delete a middle audit line', (db) => db.exec('DELETE FROM audit WHERE id = 5'), ['audit_gap', 'audit_chain']],
      ['delete the last audit line', (db) => db.exec('DELETE FROM audit WHERE id = (SELECT MAX(id) FROM audit)'), ['audit_truncated']],
      ['delete the last three audit lines', (db) => db.exec('DELETE FROM audit WHERE id > (SELECT MAX(id) - 3 FROM audit)'), ['audit_truncated']],
      ['swap two audit lines', (db) => { db.exec('UPDATE audit SET id = 9999 WHERE id = 4'); db.exec('UPDATE audit SET id = 4 WHERE id = 5'); db.exec('UPDATE audit SET id = 5 WHERE id = 9999'); }, ['audit_chain']],
      ['flip a vote', (db) => db.exec("UPDATE decisions SET choice = 'deny' WHERE id = 3"), ['vote_edited']],
      ['edit a vote comment', (db) => db.exec("UPDATE decisions SET comment = 'forged' WHERE id = 1"), ['vote_edited']],
      ['delete a vote', (db) => db.exec('DELETE FROM decisions WHERE id = 3'), ['vote_missing']],
      ['insert a vote with no log line', (db) => db.exec("INSERT INTO decisions (submission_id, director_id, choice, comment, result_hash, created_at) VALUES (2, 3, 'approve', '', (SELECT result_hash FROM submissions WHERE id = 2), '2026-01-01T00:00:00Z')"), ['vote_unlogged', 'should_be_decided']],
      ['approve a pending submission by hand', (db) => db.exec("UPDATE submissions SET status = 'approved' WHERE id = 2"), ['final_unlogged']],
      ['approve by hand with a made-up record', (db) => db.exec("UPDATE submissions SET status = 'approved', final_json = '{\"status\":\"approved\",\"boardIds\":[1,2,3],\"voters\":[{\"directorId\":1,\"choice\":\"approve\"},{\"directorId\":2,\"choice\":\"approve\"}]}' WHERE id = 2"), ['final_unlogged']],
      ['rewrite the record of a real decision', (db) => db.exec("UPDATE submissions SET final_json = replace(final_json, '\"cause\":\"vote\"', '\"cause\":\"board_change\"') WHERE id = 1"), ['final_mismatch']],
      ['turn an approval into a denial', (db) => db.exec("UPDATE submissions SET status = 'denied' WHERE id = 1"), ['final_not_majority']],
      ['reopen a decided submission', (db) => db.exec("UPDATE submissions SET status = 'pending' WHERE id = 1"), ['final_but_pending', 'should_be_decided']],
      ['edit a stored result', (db) => db.exec("UPDATE submissions SET result_json = replace(result_json, '\"npv\"', '\"npx\"') WHERE id = 2"), ['result_edited']],
      ['edit a stored input', (db) => db.exec("UPDATE submissions SET input_json = replace(input_json, '18000', '1800') WHERE id = 2"), ['input_edited']],
      ['edit the recorded hashes too', (db) => db.exec("UPDATE submissions SET result_json = replace(result_json, '\"npv\"', '\"npx\"'), result_hash = '" + 'a'.repeat(64) + "' WHERE id = 2"), ['receipt_mismatch']],
      ['remove a submission', (db) => db.exec('DELETE FROM decisions WHERE submission_id = 2; DELETE FROM submissions WHERE id = 2'), ['submission_missing', 'vote_missing']],
      ['add a director behind the program\'s back', (db) => db.exec("INSERT INTO directors (name, email, key_hash, created_at) VALUES ('Mallory', 'm@example.org', '" + 'b'.repeat(64) + "', '2026-01-01T00:00:00Z')"), ['director_unlogged']],
      ['swap a director\'s key', (db) => db.exec("UPDATE directors SET key_hash = '" + 'c'.repeat(64) + "' WHERE id = 1"), ['director_key_swapped']],
      ['remove a director without a log line', (db) => db.exec('UPDATE directors SET active = 0 WHERE id = 3'), ['director_state']],
      ['swap a phone key', (db) => db.exec("UPDATE engineers SET key_hash = '" + 'd'.repeat(64) + "' WHERE id = 1"), ['engineer_key_swapped']],
      ['add a phone key behind the program\'s back', (db) => { db.exec("INSERT INTO engineers (name, key_hash, active, created_at, revoked_at) VALUES ('Old', '" + 'e'.repeat(64) + "', 1, '2026-01-01T00:00:00Z', NULL)"); }, ['engineer_unlogged']],
    ];
    for (const [name, fn, expect] of cases) {
      app = await scenario();
      app.attack(fn);
      const got = codes(app);
      ok(got.length > 0 && expect.every((c) => got.includes(c)), 'tampering: ' + name + ' -> caught as ' + expect.join('+') + ' (got ' + got.join(',') + ')');
      await app.stop();
    }

    // someone who rewrites the whole chain properly (they can compute the plain hashes) but cannot make the seals
    app = await scenario();
    app.attack((db) => {
      const rows = db.prepare('SELECT * FROM audit ORDER BY id').all();
      let prev = '0'.repeat(64);
      for (const r of rows) {
        const detail = r.id === 4 ? '{"forged":true}' : r.detail;
        const hash = keys.sha256(keys.canon([prev, r.ts, r.actor, r.action, r.subject, detail]));
        db.prepare('UPDATE audit SET detail = ?, prev_hash = ?, hash = ? WHERE id = ?').run(detail, prev, hash, r.id);
        prev = hash;
      }
    });
    eq(codes(app), ['audit_seal'], 'a fully re-chained log still fails: the seals need the server secret');
    await app.stop();

    // the same on the live endpoint
    app = await scenario();
    app.attack((db) => db.exec("UPDATE decisions SET choice = 'deny' WHERE id = 3"));
    const live = (await app.b.cs[0].get('/api/audit')).json;
    ok(live.integrity.ok === false && live.integrity.problems.length > 0, 'the audit page shows the problem to directors');
    await app.stop();
  }

  /* ================================================================ admin */
  section('Admin page API');
  {
    const app = await H.start({}, { clock: true });
    const adminH = { authorization: 'Bearer ' + app.cfg.adminToken };
    const c = H.client(app.base);
    eq((await c.get('/api/admin/overview')).status, 401, 'no token: refused');
    eq((await c.get('/api/admin/overview', { authorization: 'Bearer wrong-wrong-wrong-wrong-wrong' })).status, 401, 'wrong token: refused');
    eq((await c.get('/api/admin/overview?token=' + app.cfg.adminToken)).status, 401, 'token in the address: refused');
    eq((await c.get('/api/admin/overview', { authorization: app.cfg.adminToken })).status, 401, 'token without Bearer: refused');
    const ov = await c.get('/api/admin/overview', adminH);
    ok(ov.status === 200 && ov.json.integrity.ok && ov.json.mailMode === 'memory', 'the right token works');
    const nd = await c.post('/api/admin/directors', { name: 'Dr. Test Director', email: 'Test@Example.org ' }, adminH);
    ok(nd.status === 201 && /^PD-/.test(nd.json.director.key) && nd.json.director.email === 'test@example.org', 'adding a director returns the key once and cleans the email');
    ok(!JSON.stringify((await c.get('/api/admin/overview', adminH)).json).includes(nd.json.director.key), 'the key is never shown again');
    ok(!JSON.stringify((await c.get('/api/admin/overview', adminH)).json).includes('key_hash'), 'and no hashes either');
    eq((await c.post('/api/admin/directors', { name: 'Dup', email: 'test@example.org' }, adminH)).status, 409, 'the same email twice: refused');
    eq((await c.post('/api/admin/directors', { name: 'X', email: 'a@b.co' }, adminH)).status, 400, 'a one-letter name: refused');
    eq((await c.post('/api/admin/directors', { name: 'Fine Name', email: 'not-an-email' }, adminH)).status, 400, 'a bad email: refused');
    eq((await c.post('/api/admin/directors', { name: 'Fine Name', email: 'a b@c.org' }, adminH)).status, 400, 'an email with a space: refused');
    eq((await c.post('/api/admin/directors', { name: 'Fine Name', email: 'a..b@c.org' }, adminH)).status, 400, 'an email with a double dot: refused');
    eq((await c.post('/api/admin/directors', 'x', { ...adminH, 'content-type': 'text/plain' })).status, 415, 'not JSON: refused');
    const fresh = await H.signIn(app, { email: 'test@example.org', key: nd.json.director.key });
    eq((await fresh.get('/api/me')).status, 200, 'the new director signs in with the key just issued');
    const rk = await c.post('/api/admin/directors/' + nd.json.director.id + '/rekey', {}, adminH);
    ok(rk.status === 200 && rk.json.result.key !== nd.json.director.key, 'a new key is issued');
    eq((await fresh.get('/api/me')).status, 401, 'and the old session ends');
    const cc = H.client(app.base);
    app.tick(31000);
    await cc.post('/api/auth/start', { email: 'test@example.org', key: nd.json.director.key });
    await sleep(60);
    eq(app.mailer.outbox.filter((m) => m.to === 'test@example.org').length, 1, 'the old key no longer produces a code (only the earlier sign-in\'s one exists)');
    const ne = await c.post('/api/admin/engineers', { name: 'Phone Person', email: '', note: 'Tablet 3' }, adminH);
    ok(ne.status === 201 && /^PE-/.test(ne.json.engineer.key), 'adding an engineer returns the phone key once');
    eq((await H.engineerClient(app, ne.json.engineer.key).get('/api/ping')).status, 200, 'the phone key works');
    eq((await c.post('/api/admin/engineers/' + ne.json.engineer.id + '/revoke', {}, adminH)).status, 200, 'revoke');
    eq((await H.engineerClient(app, ne.json.engineer.key).get('/api/ping')).status, 401, 'revoked key stops');
    eq((await c.post('/api/admin/engineers/' + ne.json.engineer.id + '/revoke', {}, adminH)).status, 400, 'revoking twice: refused');
    eq((await c.post('/api/admin/engineers/999/revoke', {}, adminH)).status, 404, 'unknown engineer: 404');
    eq((await c.post('/api/admin/directors/999/remove', {}, adminH)).status, 404, 'unknown director: 404');
    ok(verifyIntegrity(app.store).ok, 'every admin action was logged properly');
    const logged = app.store.q("SELECT action FROM audit WHERE actor = 'admin'").all().map((r) => r.action);
    ok(['director.added', 'director.rekeyed', 'engineer.added', 'engineer.revoked'].every((a) => logged.includes(a)), 'admin actions are in the audit log: ' + logged.join(','));
    // export
    const exp = await c.get('/api/admin/export', adminH);
    ok(exp.status === 200 && /attachment/.test(exp.headers.get('content-disposition')), 'export downloads as a file');
    ok(!exp.text.includes('key_hash') && !exp.text.includes(nd.json.director.key) && !exp.text.includes('code_hash') && !exp.text.includes('token_hash'), 'the export holds no keys, hashes or sign-in data');
    ok(Array.isArray(exp.json.audit) && exp.json.audit.length > 3 && Array.isArray(exp.json.directors), 'but it holds the people and the whole audit log');
    // lock-out after repeated wrong tokens
    for (let i = 0; i < 10; i++) await H.client(app.base).get('/api/admin/overview', { authorization: 'Bearer nope-nope-nope-nope-nope' });
    eq((await H.client(app.base).get('/api/admin/overview', adminH)).status, 429, 'after 10 wrong tokens the admin door is shut for a while, even for the right token');
    app.tick(16 * 60000);
    eq((await H.client(app.base).get('/api/admin/overview', adminH)).status, 200, 'and opens again');
    await app.stop();

    const off = await H.start({ PASEL_ADMIN_TOKEN: '' }, { clock: true });
    for (const u of ['/api/admin/overview', '/api/admin/export', '/admin']) eq((await H.client(off.base).get(u, { authorization: 'Bearer anything-anything-anything-12' })).status, 404, 'with no admin token set, ' + u + ' does not exist');
    eq((await H.client(off.base).post('/api/admin/directors', { name: 'Evil Person', email: 'e@e.org' }, { authorization: 'Bearer anything-anything-anything-12' })).status, 404, 'and nobody can add a director');
    await off.stop();
  }

  /* ================================================================ email delivery */
  section('Email: real mail service (against a local stand-in)');
  {
    const seen = [];
    let answer = 200;
    const mock = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d) => { b += d; });
      req.on('end', () => { seen.push({ auth: req.headers.authorization, ct: req.headers['content-type'], url: req.url, body: JSON.parse(b) }); res.writeHead(answer, { 'content-type': 'application/json' }); res.end('{}'); });
    });
    await new Promise((r) => mock.listen(0, '127.0.0.1', r));
    const url = 'http://127.0.0.1:' + mock.address().port + '/emails';
    const logs = [];
    const dir = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'pasel-mail-'));
    const { loadConfig } = require('../config');
    const { createApp } = require('../server');
    const cfg = loadConfig({ PASEL_ENV: 'test', PASEL_SECRET: 's'.repeat(40), PASEL_DB: dir + '/m.db', PASEL_MAIL: 'resend', PASEL_MAIL_API_KEY: 're_test_123', PASEL_MAIL_FROM: 'PASEL Review <review@pasel-liberia.org>', PASEL_MAIL_API_URL: url });
    const app = createApp(cfg, { log: (ev, d) => logs.push([ev, d]), noTimers: true });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    const base = 'http://127.0.0.1:' + app.server.address().port;
    const A = app.people.addDirector({ name: 'Ann Director', email: 'ann@example.org' });
    const c = H.client(base);
    await c.post('/api/auth/start', { email: A.email, key: A.key });
    for (let i = 0; i < 100 && !seen.length; i++) await sleep(10);
    ok(seen.length === 1 && seen[0].auth === 'Bearer re_test_123' && seen[0].ct === 'application/json', 'the mail service is called with the API key');
    eq([seen[0].body.from, seen[0].body.to], ['PASEL Review <review@pasel-liberia.org>', ['ann@example.org']], 'from and to are right');
    const code = /(\d{6})/.exec(seen[0].body.text)[1];
    eq((await c.post('/api/auth/verify', { email: A.email, code })).status, 200, 'the code in that email signs in');
    answer = 500;
    app.limiter.hits.clear();
    const c2 = H.client(base);
    // skip the 30 second wait between codes by making the earlier code row old
    app.store.db.exec("UPDATE login_codes SET created_at = '2000-01-01T00:00:00.000Z'");
    const r = await c2.post('/api/auth/start', { email: A.email, key: A.key });
    eq(r.status, 200, 'when the mail service is down the answer is still the same quiet one');
    for (let i = 0; i < 100 && !logs.some(([e]) => e === 'mail.error'); i++) await sleep(10);
    ok(logs.some(([e, d]) => e === 'mail.error' && /500/.test(d.message)), 'the failure is logged');
    ok(!JSON.stringify(logs).includes('re_test_123') && !JSON.stringify(logs).includes(A.key), 'and neither the API key nor the director key is in the log');
    await app.close();
    mock.close();
  }

  /* ================================================================ web basics */
  section('Web basics and abuse');
  {
    const app = await H.start({}, { clock: true });
    const c = H.client(app.base);
    const h = await c.get('/healthz');
    ok(h.status === 200 && h.json.ok && h.json.engine === E.VERSION, 'health check works');
    const need = ['content-security-policy', 'x-content-type-options', 'x-frame-options', 'referrer-policy', 'cross-origin-opener-policy', 'cache-control', 'x-robots-tag'];
    ok(need.every((k) => h.headers.get(k)), 'security headers are on every response');
    ok(/default-src 'none'/.test(h.headers.get('content-security-policy')) && !/unsafe/.test(h.headers.get('content-security-policy')) && /frame-ancestors 'none'/.test(h.headers.get('content-security-policy')), 'the content policy is strict (no inline scripts, no framing)');
    eq(h.headers.get('cache-control'), 'no-store', 'nothing is cached');
    ok(!h.headers.get('strict-transport-security'), 'no HSTS on plain http');
    ok(!h.headers.get('x-powered-by') && !h.headers.get('server'), 'no software banner');
    ok(!h.headers.get('access-control-allow-origin'), 'no cross-site access is granted to anyone');
    eq((await c.call('OPTIONS', '/api/review')).status, 404, 'no preflight answers');
    for (const u of ['/server.js', '/../server.js', '/%2e%2e/server.js', '/..%2fserver.js', '/public/review.html', '/.env', '/package.json', '/pasel-engine.js', '/store.js', '/data/pasel-review.db', '/%00', '/api/', '/api', '/nothing', '//etc/passwd', '/review.js/../server.js']) {
      const x = await c.get(u);
      ok(x.status === 404 || x.status === 400, 'not served: ' + u + ' -> ' + x.status);
      ok(!/require\(|DatabaseSync|PASEL_SECRET/.test(x.text), 'and no code in the answer: ' + u);
    }
    ok([200, 404].includes((await c.call('HEAD', '/healthz')).status), 'HEAD works');
    eq((await c.call('DELETE', '/api/review/1')).status, 404, 'unsupported method on an API path: plain 404');
    eq((await c.post('/api/auth/verify', { email: 'a@b.co', code: '123456' }, { 'content-type': 'application/json', origin: 'http://evil.example' })).status, 403, 'cross-site sign-in attempt: refused');
    let longStatus = 0;
    try { longStatus = (await fetch(app.base + '/' + 'a'.repeat(20000))).status; } catch (_) { longStatus = 431; }
    ok([404, 414, 431].includes(longStatus), 'a very long address does not hurt: ' + longStatus);
    eq((await c.get('/healthz')).status, 200, 'and the server is still fine afterwards');
    const res = await fetch(app.base + '/api/submissions', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer x' }, body: '{' });
    eq(res.status, 401, 'checks the key before reading the body');
    for (let i = 0; i < 600; i++) app.limiter.take('all:127.0.0.1', 600, 60000);
    const lim = await c.get('/healthz');
    eq([lim.status, lim.headers.get('retry-after')], [429, '60'], 'a flood from one place gets 429 with a Retry-After');
    app.tick(61000);
    eq((await c.get('/healthz')).status, 200, 'and it passes');
    await app.stop();
  }

  summary('API tests');
}

main().catch((e) => { console.error(e); process.exit(1); });
