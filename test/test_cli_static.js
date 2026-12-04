'use strict';
/* Tests for the command-line tool and for the web pages' files (what the browser is given). */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { ok, eq, section, summary } = require('./harness');
const H = require('./helper');
const keys = require('../keys');
const { main } = require('../pasel-admin');
const { verifyIntegrity } = require('../integrity');

function cli(dbFile, args, extraEnv) {
  const out = [];
  const err = [];
  const env = { PASEL_ENV: 'test', PASEL_SECRET: 'cli-secret-cli-secret-cli-secret-12', PASEL_DB: dbFile, ...extraEnv };
  const code = main(args, env, (s) => out.push(s), (s) => err.push(s));
  return { code, out: out.join('\n'), err: err.join('\n') };
}

async function run() {
  section('Command line');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pasel-cli-'));
  const db = path.join(dir, 'cli.db');
  let r = cli(db, ['director-list']);
  eq(r.code, 2, 'no database yet: the tool says so instead of creating an empty one by accident');
  ok(/no database/i.test(r.err), 'with a clear message');
  r = cli(db, ['director-add', '--name', 'Ann Director', '--email', 'ann@example.org', '--json']);
  eq(r.code, 0, 'add a director');
  const ann = JSON.parse(r.out);
  ok(/^PD-/.test(ann.key) && ann.email === 'ann@example.org', 'the key is printed');
  r = cli(db, ['director-add', '--name', 'Ben Director', '--email', 'ben@example.org']);
  ok(r.code === 0 && /shown only once/.test(r.out) && /PD-/.test(r.out), 'plain output shows the key in a box with the warning');
  r = cli(db, ['director-add', '--name', 'Cy Director', '--email', 'cy@example.org', '--json']);
  const cy = JSON.parse(r.out);
  r = cli(db, ['director-add', '--name', 'Ann Again', '--email', 'ANN@example.org']);
  ok(r.code === 1 && /already on the board/.test(r.err), 'a duplicate email is refused');
  r = cli(db, ['director-add', '--name', 'X', '--email', 'x@example.org']);
  ok(r.code === 1 && /name/i.test(r.err), 'a bad name is refused');
  r = cli(db, ['director-add', '--name', 'No Email']);
  ok(r.code === 1, 'a missing email is refused');
  r = cli(db, ['director-list']);
  ok(r.code === 0 && /Ann Director/.test(r.out) && !/PD-/.test(r.out), 'the list shows names and never keys');
  const dbh = new DatabaseSync(db);
  eq(dbh.prepare('SELECT key_hash FROM directors WHERE email = ?').get('ann@example.org').key_hash, keys.hashKey(ann.key, 'PD'), 'only the hash of the key is stored');
  ok(!fs.readFileSync(db).includes(Buffer.from(ann.key.replace(/-/g, ''))), 'the key itself is not in the database file');
  dbh.close();

  r = cli(db, ['director-rekey', 'ann@example.org', '--json']);
  const ann2 = JSON.parse(r.out);
  ok(r.code === 0 && ann2.key !== ann.key, 'rekey gives a new key');
  r = cli(db, ['director-rekey', 'nobody@example.org']);
  ok(r.code === 1 && /No such director/.test(r.err), 'rekey of an unknown person is refused');

  r = cli(db, ['engineer-add', '--name', 'Field Engineer', '--note', 'phone 1', '--json']);
  const eng = JSON.parse(r.out);
  ok(r.code === 0 && /^PE-/.test(eng.key), 'engineer key issued');
  r = cli(db, ['engineer-list']);
  ok(/Field Engineer/.test(r.out) && /never used/.test(r.out) && !/PE-/.test(r.out), 'engineer list shows no keys');
  r = cli(db, ['engineer-revoke', String(eng.id)]);
  ok(r.code === 0 && /Revoked/.test(r.out), 'revoke');
  r = cli(db, ['engineer-revoke', String(eng.id)]);
  eq(r.code, 1, 'revoke twice is refused');
  r = cli(db, ['engineer-add', '--name', 'Second Engineer', '--json']);
  const eng2 = JSON.parse(r.out);

  r = cli(db, ['verify']);
  ok(r.code === 0 && /passed/.test(r.out), 'verify passes on a clean database');
  r = cli(db, ['verify', '--json']);
  ok(JSON.parse(r.out).ok === true, 'verify --json');

  /* the server and the command line working on one database at the same time */
  const app = await H.start({ PASEL_DB: db, PASEL_SECRET: 'cli-secret-cli-secret-cli-secret-12' }, { clock: true });
  const ec = H.engineerClient(app, eng2.key);
  const sub = await ec.post('/api/submissions', H.SAMPLE);
  eq(sub.status, 201, 'the running server accepts a submission from a key the command line issued');
  const c1 = await H.signIn(app, { email: 'ann@example.org', key: ann2.key });
  const benKey = JSON.parse(cli(db, ['director-rekey', 'ben@example.org', '--json']).out).key;
  const c2 = await H.signIn(app, { email: 'ben@example.org', key: benKey });
  eq((await c1.get('/api/me')).status, 200, 'Ann (new key from the command line) signs in');
  eq((await c2.get('/api/me')).status, 200, 'Ben signs in with a key issued while the server was running');
  const id = sub.json.id;
  const hash = sub.json.resultHash;
  await c1.post2('/api/review/' + id + '/decision', { choice: 'approve', comment: '', resultHash: hash });
  r = cli(db, ['submissions']);
  ok(/#1\s+pending/.test(r.out), 'the command line sees the open submission');
  r = cli(db, ['director-remove', 'cy@example.org']);
  ok(r.code === 0 && /Removed Cy Director/.test(r.out), 'remove a director from the command line');
  r = cli(db, ['director-remove', 'cy@example.org']);
  eq(r.code, 1, 'removing again is refused');
  eq((await c1.get('/api/me')).status, 200, 'Ann is not affected');
  r = cli(db, ['director-remove', 'ben@example.org']);
  const status = app.subs.row(id).status;
  eq(status, 'approved', 'removing Ben leaves Ann as the whole board, so her vote now decides: approved');
  ok(/#1 approved/.test(r.out), 'the tool says which submission that decided');
  eq((await c2.get('/api/me')).status, 401, 'and Ben\'s open session ended');
  ok(verifyIntegrity(app.store).ok, 'the audit log stayed whole while both wrote to it');
  r = cli(db, ['verify']);
  eq(r.code, 0, 'verify from the command line agrees');
  await app.stop().catch(() => {});

  /* tampering shows in verify with exit code 1 */
  const t = new DatabaseSync(db);
  for (const x of t.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'").all()) t.exec('DROP TRIGGER ' + x.name);
  t.exec("UPDATE decisions SET choice = 'deny'");
  t.close();
  r = cli(db, ['verify']);
  ok(r.code === 1 && /FAILED/.test(r.out) && /vote/i.test(r.out), 'verify exits with 1 and says what is wrong');
  r = cli(db, ['export']);
  const exp = JSON.parse(r.out);
  ok(Array.isArray(exp.audit) && exp.directors.length === 3 && !r.out.includes('key_hash') && !r.out.includes(ann2.key), 'export has the history and no keys');
  r = cli(db, ['reevaluate']);
  ok(r.code === 0, 'reevaluate runs');
  r = cli(db, ['frobnicate']);
  ok(r.code === 2 && /Unknown command/.test(r.err), 'an unknown command is refused');
  r = cli(db, ['help']);
  ok(r.code === 0 && /director-add/.test(r.out), 'help lists the commands');
  const prod = spawnSync(process.execPath, [path.join(__dirname, '..', 'pasel-admin.js'), 'director-list'], { env: { PATH: process.env.PATH, PASEL_ENV: 'production', PASEL_DB: db }, encoding: 'utf8' });
  ok(prod.status === 2 && /PASEL_SECRET/.test(prod.stderr), 'in production without the secret the tool refuses to touch the database (exit code ' + prod.status + ')');
  const real = spawnSync(process.execPath, [path.join(__dirname, '..', 'pasel-admin.js'), 'verify'], { env: { PATH: process.env.PATH, PASEL_ENV: 'test', PASEL_SECRET: 'cli-secret-cli-secret-cli-secret-12', PASEL_DB: db }, encoding: 'utf8' });
  ok(real.status === 1, 'run as a real program, the exit code reaches the shell (' + real.status + ')');
  fs.rmSync(dir, { recursive: true, force: true });
  void cy;

  /* ---------------------------------------------------------------- the files the browser gets */
  section('Web pages: what the browser is given');
  const app2 = await H.start({}, { clock: true });
  const c = H.client(app2.base);
  const pub = path.join(__dirname, '..', 'public');
  for (const [url, ct] of [['/', 'text/html'], ['/review.js', 'text/javascript'], ['/review.css', 'text/css'], ['/admin', 'text/html'], ['/admin.js', 'text/javascript'], ['/admin.css', 'text/css'], ['/robots.txt', 'text/plain']]) {
    const x = await c.get(url);
    ok(x.status === 200 && (x.headers.get('content-type') || '').startsWith(ct), url + ' is served as ' + ct + ' (' + x.status + ')');
    ok(/default-src 'none'/.test(x.headers.get('content-security-policy') || '') && x.headers.get('cache-control') === 'no-store', url + ' carries the strict content policy and is not cached');
  }
  ok(/Disallow: \//.test((await c.get('/robots.txt')).text), 'robots.txt keeps search engines out');
  for (const url of ['/', '/review.js', '/review.css', '/admin', '/admin.js']) {
    const t = (await c.get(url)).text;
    ok(!t.includes(app2.cfg.adminToken) && !t.includes(app2.cfg.secret), url + ' contains neither the admin token nor the server secret');
  }
  const head = await c.call('HEAD', '/');
  eq(head.status, 200, 'HEAD on the page works');
  eq((await c.post('/', {})).status, 405, 'posting to the page is refused with 405');
  for (const f of ['review.html', 'admin.html']) {
    const html = fs.readFileSync(path.join(pub, f), 'utf8');
    ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(html.replace(/<noscript>[\s\S]*?<\/noscript>/g, '')), f + ': no inline script (the content policy would block it anyway)');
    ok(!/\sstyle\s*=/.test(html) && !/<style/i.test(html), f + ': no inline styles');
    ok(!/\son[a-z]+\s*=/i.test(html), f + ': no inline event handlers');
    ok(!/https?:\/\//i.test(html), f + ': nothing is loaded from another website');
    ok(/<meta name="robots" content="noindex, nofollow">/.test(html) && /<html lang="en">/.test(html) && /name="viewport"/.test(html), f + ': noindex, language and mobile viewport set');
  }
  for (const f of ['review.js', 'admin.js']) {
    const js = fs.readFileSync(path.join(pub, f), 'utf8');
    for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'setTimeout("', "setTimeout('", 'srcdoc', 'localStorage', 'sessionStorage', 'document.cookie']) {
      ok(!js.includes(bad), f + ' never uses ' + bad);
    }
    ok(!/https?:\/\//.test(js), f + ' calls only its own server');
    ok(!/setAttribute\(\s*['"]style/.test(js), f + ': styles are set through the style object, not an inline attribute');
  }
  const css = fs.readFileSync(path.join(pub, 'review.css'), 'utf8');
  ok(!/@import|url\(/i.test(css), 'the stylesheet loads nothing from elsewhere');
  ok(/prefers-color-scheme: dark/.test(css) && /@media print/.test(css) && /focus-visible/.test(css), 'dark mode, print and keyboard focus are handled');
  await app2.stop();

  const off = await H.start({ PASEL_ADMIN_TOKEN: '' }, { clock: true });
  eq((await H.client(off.base).get('/admin')).status, 404, 'with no admin token set, the admin page does not exist');
  eq((await H.client(off.base).get('/admin.js')).status, 200, 'its script file is just a file with no secrets (the page itself is hidden)');
  await off.stop();

  summary('CLI and page tests');
}

run().catch((e) => { console.error(e); process.exit(1); });
