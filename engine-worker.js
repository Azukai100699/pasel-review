'use strict';
/* Runs one submission through the engine inside a worker thread (see runner.js). */
const { parentPort, workerData } = require('worker_threads');

try {
  const engine = require(workerData.engineFile);
  const result = engine.runSubmission(workerData.sub);
  // Round-trip through JSON so what we hand back is exactly what will be stored (no NaN, no undefined).
  parentPort.postMessage({ ok: true, result: JSON.parse(JSON.stringify(result)) });
} catch (e) {
  parentPort.postMessage({ ok: false, error: { name: e && e.name, code: e && e.code, message: String((e && e.message) || e).slice(0, 300) } });
}
