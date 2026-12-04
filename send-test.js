#!/usr/bin/env node
'use strict';
/*
  Sends one small TEST analysis to the review service, the way the phone app will, so you can see the whole path
  work (phone key -> service re-runs the engine -> directors see it) before the app is updated.

    node send-test.js https://review.pasel-liberia.org PE-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX

  It needs Node 18 or newer and nothing else. The test shows up in the directors' list titled
  "TEST (please deny): ignore", and like every submission it stays in the record. A deny needs a short reason.
*/
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const [base, key] = process.argv.slice(2);
if (!base || !key || !/^https?:\/\//.test(base)) {
  console.error('Usage: node send-test.js https://review.pasel-liberia.org PE-your-phone-key');
  process.exit(2);
}

const sample = JSON.parse(fs.readFileSync(path.join(__dirname, 'test', 'sample-submission.json'), 'utf8'));
sample.meta = Object.assign({}, sample.meta, { title: 'TEST (please deny): ignore', project: 'Test only' });

(async () => {
  let res;
  try {
    res = await fetch(base.replace(/\/+$/, '') + '/api/submissions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + key.trim(),
        'idempotency-key': 'test-' + crypto.randomBytes(8).toString('hex'),
      },
      body: JSON.stringify(sample),
    });
  } catch (e) {
    console.error('Could not reach ' + base + ' (' + (e && e.message) + '). Check the address and your internet connection.');
    process.exit(1);
  }
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { /* not JSON */ }
  if (res.status === 201) {
    console.log('Received. Submission #' + body.id + ' is waiting for the directors.');
    console.log('Engine used by the service: ' + body.engine);
  } else {
    console.error('Not accepted (' + res.status + '): ' + (body && body.error ? body.error.message || JSON.stringify(body.error) : text.slice(0, 300)));
    process.exit(1);
  }
})();
