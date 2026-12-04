#!/usr/bin/env node
'use strict';
/*
  Command-line administration for the PASEL review service (the same actions as the admin page).
  It works on the database directly, so run it where the database is: on the server (railway ssh), or on your own
  computer with PASEL_DB and PASEL_SECRET set to the same values as the server.

    node pasel-admin.js director-add --name "Full Name" --email name@example.org
    node pasel-admin.js director-list
    node pasel-admin.js director-remove <id or email>
    node pasel-admin.js director-rekey <id or email>
    node pasel-admin.js engineer-add --name "Full Name" [--note "phone 2"]
    node pasel-admin.js engineer-list
    node pasel-admin.js engineer-revoke <id>
    node pasel-admin.js submissions
    node pasel-admin.js verify          integrity check (exit code 1 if anything is wrong)
    node pasel-admin.js export > backup.json
    node pasel-admin.js reevaluate      decide any open submission the current board has already settled

  Add --json to any command for machine-readable output.
*/
const { loadConfig } = require('./config');
const { Store } = require('./store');
const { makePeople, PeopleError } = require('./people');
const { verifyIntegrity } = require('./integrity');
const { exportAll } = require('./exporter');
const fs = require('fs');

function parse(argv) {
  const pos = [];
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      if (k === 'json') opt.json = true;
      else { opt[k] = argv[i + 1]; i += 1; }
    } else pos.push(a);
  }
  return { pos, opt };
}

function main(argv, env, out, err) {
  const { pos, opt } = parse(argv);
  const cmd = pos[0];
  if (!cmd || cmd === 'help' || cmd === '--help') { out(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^[\s\S]*?\/\*\n/, '')); return 0; }
  const cfg = loadConfig(env);
  const blocking = cfg.problems.filter((p) => /SECRET|volume/i.test(p));
  if (blocking.length || !cfg.dbFile) { err('Cannot open the database:\n' + blocking.map((p) => '  - ' + p).join('\n')); return 2; }
  if (!fs.existsSync(cfg.dbFile) && cmd !== 'director-add' && cmd !== 'engineer-add') { err('There is no database at ' + cfg.dbFile + ' yet. Check PASEL_DB, or add the first director.'); return 2; }
  const store = new Store(cfg.dbFile, cfg.secret);
  const people = makePeople(store);
  const actor = 'admin-cli';
  const say = (human, data) => out(opt.json ? JSON.stringify(data, null, 2) : human);
  const box = (title, who, key) => ['', '  ' + title, '  ' + who, '', '      ' + key, '', '  Copy this key now. It is shown only once and cannot be looked up later.', ''].join('\n');
  try {
    switch (cmd) {
      case 'director-add': {
        const r = people.addDirector({ name: opt.name, email: opt.email }, actor);
        say(box('Director added', r.name + ' <' + r.email + '>', r.key), r);
        return 0;
      }
      case 'director-list': {
        const rows = people.listDirectors();
        say(rows.map((d) => [d.id, d.active ? 'on board ' : 'removed  ', d.name, '<' + d.email + '>'].join('  ')).join('\n') || '(no directors yet)', rows);
        return 0;
      }
      case 'director-remove': { const r = people.removeDirector(pos[1], actor); say('Removed ' + r.name + '. Newly decided submissions: ' + (r.decided.length ? r.decided.map((d) => '#' + d.id + ' ' + d.status).join(', ') : 'none'), r); return 0; }
      case 'director-rekey': { const r = people.rekeyDirector(pos[1], actor); say(box('New key issued', r.name + ' <' + r.email + '>', r.key), r); return 0; }
      case 'engineer-add': {
        const r = people.addEngineer({ name: opt.name, email: opt.email, note: opt.note }, actor);
        say(box('Phone key issued', r.name, r.key), r);
        return 0;
      }
      case 'engineer-list': {
        const rows = people.listEngineers();
        say(rows.map((e) => [e.id, e.active ? 'active ' : 'revoked', e.name, e.note || '', e.last_used_at ? 'last used ' + e.last_used_at : 'never used'].join('  ')).join('\n') || '(no engineers yet)', rows);
        return 0;
      }
      case 'engineer-revoke': { const r = people.revokeEngineer(pos[1], actor); say('Revoked the phone key of ' + r.name, r); return 0; }
      case 'submissions': {
        const rows = store.q('SELECT s.id, s.received_at, s.title, s.status, e.name AS engineer FROM submissions s JOIN engineers e ON e.id = s.engineer_id ORDER BY s.id').all();
        say(rows.map((s) => ['#' + s.id, s.status.padEnd(8), s.received_at, s.engineer, s.title].join('  ')).join('\n') || '(no submissions yet)', rows);
        return 0;
      }
      case 'verify': {
        const r = verifyIntegrity(store);
        say(r.ok
          ? 'Integrity check passed. ' + r.checked.auditLines + ' audit lines, ' + r.checked.submissions + ' submissions, ' + r.checked.votes + ' votes. Latest line #' + r.head.id + ' ' + r.head.hash
          : 'INTEGRITY CHECK FAILED:\n' + r.problems.map((p) => '  - ' + p.message).join('\n'), r);
        return r.ok ? 0 : 1;
      }
      case 'export': { out(JSON.stringify(exportAll(store, { name: 'pasel-engine', cli: true }), null, 2)); return 0; }
      case 'reevaluate': { const d = people.reevaluatePending('manual', actor); say(d.length ? 'Decided: ' + d.map((x) => '#' + x.id + ' ' + x.status).join(', ') : 'Nothing to decide.', d); return 0; }
      default: err('Unknown command "' + cmd + '". Run: node pasel-admin.js help'); return 2;
    }
  } catch (e) {
    if (e instanceof PeopleError) { err('Not done: ' + e.message); return 1; }
    throw e;
  } finally {
    store.close();
  }
}

if (require.main === module) {
  const code = main(process.argv.slice(2), process.env, (s) => process.stdout.write(s + '\n'), (s) => process.stderr.write(s + '\n'));
  process.exit(code);
}

module.exports = { main };
