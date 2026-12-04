'use strict';
/*
  Runs the calculation engine in a separate worker thread with a time limit, so one slow or broken submission
  can never freeze the server. At most `concurrency` run at once; a few more wait; beyond that we say "busy".
*/
const path = require('path');
const crypto = require('crypto');
const fs = require('fs');
const { Worker } = require('worker_threads');

class RunError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function makeRunner({ engineFile, timeoutMs = 20000, concurrency = 2, queueMax = 10 }) {
  const engine = require(engineFile);
  const engineInfo = {
    name: 'pasel-engine',
    version: engine.VERSION,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(engineFile)).digest('hex'),
  };
  let running = 0;
  const waiting = [];

  function start(sub) {
    return new Promise((resolve, reject) => {
      running += 1;
      let done = false;
      const worker = new Worker(path.join(__dirname, 'engine-worker.js'), {
        workerData: { engineFile, sub },
        resourceLimits: { maxOldGenerationSizeMb: 256 }, // best effort; the hard guard is the time limit, and the host restarts a service that runs out of memory
      });
      const finish = (fn, val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        worker.terminate().catch(() => {});
        running -= 1;
        const next = waiting.shift();
        if (next) next();
        fn(val);
      };
      const timer = setTimeout(() => finish(reject, new RunError('engine_timeout', 'The calculation took too long and was stopped.')), timeoutMs);
      worker.once('message', (m) => (m.ok ? finish(resolve, m.result) : finish(reject, new RunError('engine_crash', m.error && m.error.message ? m.error.message : 'The engine failed.'))));
      worker.once('error', (e) => finish(reject, new RunError('engine_crash', e && e.message ? e.message : 'The engine failed.')));
      worker.once('exit', (code) => finish(reject, new RunError('engine_crash', 'The engine stopped unexpectedly (' + code + ').')));
    });
  }

  function run(sub) {
    if (running < concurrency) return start(sub);
    if (waiting.length >= queueMax) return Promise.reject(new RunError('busy', 'The server is busy running other calculations. Try again in a minute.'));
    return new Promise((resolve, reject) => {
      waiting.push(() => start(sub).then(resolve, reject));
    });
  }

  return { run, engineInfo, stats: () => ({ running, waiting: waiting.length }) };
}

module.exports = { makeRunner, RunError };
