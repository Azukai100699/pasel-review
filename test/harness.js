'use strict';
/* A very small test harness: ok(), eq(), and a summary that sets the exit code. */
let pass = 0;
let fail = 0;
const failures = [];

function ok(cond, name) {
  if (cond) { pass += 1; return true; }
  fail += 1;
  failures.push(name);
  console.log('  FAIL: ' + name);
  return false;
}

function eq(got, want, name) {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  return ok(a === b, name + '\n        got:  ' + a + '\n        want: ' + b);
}

function section(title) { console.log('\n' + title); }

function summary(label) {
  console.log('\n' + label + ': ' + pass + ' passed, ' + fail + ' failed');
  if (fail) { console.log('Failed:\n - ' + failures.join('\n - ')); process.exitCode = 1; }
  return { pass, fail };
}

module.exports = { ok, eq, section, summary, counts: () => ({ pass, fail }) };
