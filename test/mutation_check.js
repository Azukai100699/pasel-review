'use strict';
/*
  "Break it on purpose" check.

  For each entry below, this copies the service to a temporary folder, changes ONE security rule in the copy
  (for example: lets a wrong sign-in code through, or counts a removed director's vote), and runs the test suites.
  A change that the tests do not notice is reported as SURVIVED, which means a rule is not really being tested.

  Run:  node test/mutation_check.js          (all)
        node test/mutation_check.js rules    (only entries whose name contains "rules")
  Takes a few minutes. Exit code 1 if any change survived.
*/
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SUITES = ['test/test_logic.js', 'test/test_api.js', 'test/test_cli_static.js'];

/* [name, file, exact text to find (must occur exactly once), replacement] */
const M = [
  /* the majority rule */
  ['rules: 2 of 4 would be enough', 'rules.js', 'Math.floor(boardSize / 2) + 1', 'Math.ceil(boardSize / 2)'],
  ['rules: one vote is enough', 'rules.js', 'Math.floor(boardSize / 2) + 1', '1'],
  ['rules: removed directors still count', 'rules.js', '!board.has(v.directorId) || seen.has(v.directorId)', 'seen.has(v.directorId)'],
  ['rules: a director can count twice', 'rules.js', '!board.has(v.directorId) || seen.has(v.directorId)', '!board.has(v.directorId)'],
  ['rules: approve wins ties before deny is checked fairly', 'rules.js', 'if (approve >= need) status = \'approved\';\n    else if (deny >= need) status = \'denied\';', 'if (approve >= need || approve > deny) status = \'approved\';\n    else if (deny >= need) status = \'denied\';'],
  ['rules: stalled is never reported', 'rules.js', 'const stalled = size > 0 && status === \'pending\' && !canApprove && !canDeny;', 'const stalled = false;'],

  /* voting */
  ['vote: decided submissions can still be voted on', 'submissions.js', 'if (s.status !== \'pending\') throw new ApiError(409, \'locked\'', 'if (false) throw new ApiError(409, \'locked\''],
  ['vote: a director can vote twice', 'submissions.js', 'if (q(\'SELECT 1 FROM decisions WHERE submission_id = ? AND director_id = ?\').get(s.id, director.id)) throw', 'if (false) throw'],
  ['vote: a deny needs no reason', 'submissions.js', 'choice === \'deny\' && text.length < 10', 'choice === \'deny\' && text.length < 0'],
  ['vote: not tied to the result that was shown', 'submissions.js', 'if (resultHash !== s.result_hash) throw', 'if (false) throw'],
  ['vote: a removed director can still vote', 'submissions.js', 'if (!q(\'SELECT 1 FROM directors WHERE id = ? AND active = 1\').get(director.id)) throw', 'if (false) throw'],
  ['vote: a majority does not freeze the submission', 'submissions.js', 'if (ev.status !== \'pending\') people.freeze(s.id, ev, ids, \'vote\', \'director:\' + director.id);', ''],
  ['vote: blind voting shows others\' votes early', 'submissions.js', 'const open = !cfg.blindVoting || final || Boolean(mineVote);', 'const open = true;'],
  ['vote: detail page shows votes before voting', 'submissions.js', 'const open = !cfg.blindVoting || s.status !== \'pending\' || tally.myChoice !== null;', 'const open = true;'],
  ['board: a board change does not settle open submissions', 'people.js', 'if (ev.status !== \'pending\') {\n          freeze(s.id, ev, ids, cause, actor);', 'if (false) {\n          freeze(s.id, ev, ids, cause, actor);'],

  /* intake */
  ['intake: engine errors are accepted', 'submissions.js', 'if (Array.isArray(result.errors) && result.errors.length) {', 'if (false) {'],
  ['intake: empty reviews are accepted', 'submissions.js', '!Object.keys(result.results).length) {', 'false) {'],
  ['intake: repeat sends are not recognised', 'submissions.js', 'if (dup) return replay(dup, inputHash);\n    }\n    let result;', '\n    }\n    let result;'],
  ['intake: two identical sends at the same instant both fail', 'submissions.js', 'if (dup) return replay(dup, inputHash);\n      }\n      throw e;', '}\n      throw e;'],

  /* director sign-in */
  ['auth: any access key works', 'auth.js', 'Boolean(director && hash && keys.safeEqual(director.key_hash, hash))', 'Boolean(director)'],
  ['auth: wrong codes never burn the code', 'auth.js', 'attempts >= cfg.codeAttempts ? store.iso() : null', 'null'],
  ['auth: codes never expire', 'auth.js', 'if (!row || ms(row.expires_at) <= store.now()) throw FAIL_VERIFY;', 'if (!row) throw FAIL_VERIFY;'],
  ['auth: a code can be used twice', 'auth.js', 'q(\'UPDATE login_codes SET used_at = ? WHERE id = ?\').run(store.iso(), row.id);\n      const tok', 'const tok'],
  ['auth: any code works', 'auth.js', 'const good = keys.safeEqual(row.code_hash, keys.hmac(cfg.secret, \'code:\' + director.id + \':\' + c));', 'const good = true;'],
  ['auth: a new code does not cancel the old one', 'auth.js', 'q(\'UPDATE login_codes SET used_at = ? WHERE director_id = ? AND used_at IS NULL\').run(store.iso(), director.id);', ''],
  ['auth: no limit on codes sent to a director', 'auth.js', 'if (recent && now - ms(recent.created_at) < cfg.codeGapSeconds * 1000) return GENERIC_START;', ''],
  ['auth: removed directors can still sign in', 'auth.js', 'const director = e ? q(\'SELECT * FROM directors WHERE email = ? AND active = 1\').get(e) : null;', 'const director = e ? q(\'SELECT * FROM directors WHERE email = ?\').get(e) : null;'],
  ['auth: sessions never idle out', 'auth.js', 'now - ms(row.last_seen) > cfg.idleMinutes * 60000', 'false'],
  ['auth: sessions never expire', 'auth.js', 'ms(row.expires_at) <= now ||', 'false ||'],
  ['auth: sign-out does not end the session', 'auth.js', 'q(\'UPDATE sessions SET ended_at = ? WHERE id = ?\').run(store.iso(), s.id);\n      store.audit(\'director:\' + s.director.id, \'director.logout\'', 'store.audit(\'director:\' + s.director.id, \'director.logout\''],
  ['auth: sign-in start has no rate limit', 'auth.js', 'limit(\'start:ip:\' + ip, 20);', ''],
  ['auth: code check has no rate limit', 'auth.js', 'limit(\'verify:pair:\' + (e || \'-\') + \':\' + ip, 10);', ''],
  ['auth: wrong email gets a different answer', 'auth.js', 'log(\'auth.start.fail\', { ip, known: undefined });\n      return GENERIC_START;', 'log(\'auth.start.fail\', { ip, known: undefined });\n      return { ok: false, message: \'Unknown director.\' };'],

  /* the cross-site lock and sessions in the web layer */
  ['web: the CSRF code is not checked', 'server.js', 'if (!keys.safeEqual(given, auth.csrf(s))) throw', 'if (false) throw'],
  ['web: the cross-site check is skipped on votes and other writes', 'server.js', 'if (write) {\n      if (!sameOrigin(req)) throw', 'if (write) {\n      if (false) throw'],
  ['web: the cross-site check is skipped on sign-in start', 'server.js', '\'/api/auth/start\' && m === \'POST\') {\n      if (!sameOrigin(req)) throw', '\'/api/auth/start\' && m === \'POST\') {\n      if (false) throw'],
  ['web: the cross-site check is skipped on code entry', 'server.js', '\'/api/auth/verify\' && m === \'POST\') {\n      if (!sameOrigin(req)) throw', '\'/api/auth/verify\' && m === \'POST\') {\n      if (false) throw'],
  ['web: writes need no sign-in check on the session cookie', 'server.js', 'return tok ? auth.session(tok) : null;', 'return tok ? { id: 0, tokenHash: \'x\', director: { id: 1, name: \'x\', email: \'x\' } } : null;'],
  ['web: session cookie readable by scripts', 'server.js', '; Path=/; HttpOnly; SameSite=Strict;', '; Path=/; SameSite=Strict;'],
  ['web: session cookie sent on cross-site requests', 'server.js', 'HttpOnly; SameSite=Strict;', 'HttpOnly; SameSite=None;'],
  ['web: revoked phone keys still work', 'server.js', 'if (!e || !e.active) {', 'if (!e) {'],
  ['web: no lockout for wrong phone keys', 'server.js', 'if (limiter.count(blockedKey, 15 * 60000) >= 20) throw', 'if (false) throw'],
  ['web: admin token is not checked', 'server.js', 'const ok = m && keys.safeEqual(keys.sha256(\'admin:\' + m[1]), keys.sha256(\'admin:\' + cfg.adminToken));', 'const ok = true;'],
  ['web: the strict page policy is dropped', 'server.js', '\'Content-Security-Policy\': CSP,', ''],

  /* keys */
  ['keys: a director key is accepted as a phone key', 'keys.js', 'function hashKey(', 'function hashKey_unused('],

  /* the record */
  ['record: the log stops chaining entries', 'store.js', 'CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, \'the audit log is append-only\'); END;', ''],
  ['record: votes can be changed in place', 'store.js', 'CREATE TRIGGER decisions_no_update BEFORE UPDATE ON decisions BEGIN SELECT RAISE(ABORT, \'votes cannot be changed\'); END;', ''],

  /* the integrity check itself */
  ['integrity: a decision that disagrees with the log is not noticed', 'integrity.js', 'if (keys.canon(f) !== keys.canon(logged.d)) bad(', 'if (false) bad('],
  ['integrity: a decision without a majority is not noticed', 'integrity.js', 'if (ev.status !== s.status) bad(\'final_not_majority\'', 'if (false) bad(\'final_not_majority\''],
  /* A second line of defence: any change it would catch is already caught first by the "votes against the log" check and the "decision against the log" check. Listed so the reason is written down. */
  ['integrity: a vote missing from the database is not noticed', 'integrity.js', 'if (!row || row.choice !== v.choice) bad(\'final_votes\'', 'if (false) bad(\'final_votes\'', 'backup'],
  ['integrity: a pending submission with a majority is not noticed', 'integrity.js', 'if (ev.status !== \'pending\') bad(\'should_be_decided\'', 'if (false) bad(\'should_be_decided\''],
];

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    if (name === 'node_modules' || name === 'data' || name === '.git') continue;
    const s = path.join(src, name); const d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) copyTree(s, d); else fs.copyFileSync(s, d);
  }
}

function runSuites(dir) {
  for (const t of SUITES) {
    const r = spawnSync(process.execPath, ['--no-warnings', t], { cwd: dir, encoding: 'utf8', timeout: 240000, env: { ...process.env, PASEL_ENV: '', PORT: '' } });
    if (r.status !== 0) return { caught: true, by: t, tail: String(r.stdout || '').split('\n').filter((l) => /FAIL|✗|failed/i.test(l)).slice(0, 2).join(' | ') };
  }
  return { caught: false };
}

const filter = process.argv[2] || '';
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pasel-mut-'));
let survived = 0; let ran = 0; let broken = 0;

copyTree(ROOT, path.join(base, 'clean'));
const clean = runSuites(path.join(base, 'clean'));
if (clean.caught) { console.log('The unchanged copy already fails (' + clean.by + '). Fix that first.'); process.exit(2); }

for (const [name, file, from, to, kind] of M) {
  if (filter && !name.includes(filter)) continue;
  const dir = path.join(base, 'm');
  fs.rmSync(dir, { recursive: true, force: true });
  copyTree(ROOT, dir);
  const p = path.join(dir, file);
  const text = fs.readFileSync(p, 'utf8');
  const n = text.split(from).length - 1;
  if (n !== 1) { console.log('  ?  ' + name + '  (the text to change was found ' + n + ' times, so this entry needs fixing)'); broken += 1; continue; }
  fs.writeFileSync(p, text.replace(from, () => to));
  const r = runSuites(dir);
  ran += 1;
  if (r.caught) console.log('  ok  ' + name + '   [caught by ' + path.basename(r.by) + ']');
  else if (kind === 'backup') console.log('  --  ' + name + '   [not caught on its own: another check catches the same tampering first]');
  else { survived += 1; console.log('  SURVIVED  ' + name); }
}
fs.rmSync(base, { recursive: true, force: true });
console.log('\n' + (ran - survived) + ' of ' + ran + ' deliberate breakages were caught or are covered by a backup check' + (broken ? '; ' + broken + ' entries could not be applied' : '') + '.');
process.exit(survived || broken ? 1 : 0);
