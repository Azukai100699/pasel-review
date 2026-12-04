'use strict';
/* Shared test helpers: start the real server on a free port with a temporary database, and a tiny browser-like client. */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('../config');
const { createApp } = require('../server');

const SAMPLE = JSON.parse(fs.readFileSync(path.join(__dirname, 'sample-submission.json'), 'utf8'));
const clone = (x) => JSON.parse(JSON.stringify(x));

async function start(over = {}, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pasel-svc-'));
  const env = {
    PASEL_ENV: 'test', PASEL_SECRET: 'test-secret-test-secret-test-secret-1234', PASEL_DB: path.join(dir, 'test.db'),
    PASEL_MAIL: 'memory', PORT: '0', HOST: '127.0.0.1', PASEL_ADMIN_TOKEN: 'admin-token-admin-token-1234567890', ...over,
  };
  const cfg = loadConfig(env);
  if (!cfg.ok) throw new Error('config: ' + cfg.problems.join('; '));
  const clock = { t: Date.now() };
  const app = createApp(cfg, { log: () => {}, noTimers: true, now: opts.clock ? () => clock.t : undefined });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  app.base = base;
  app.dir = dir;
  app.clock = clock;
  app.clockMode = Boolean(opts.clock);
  app.tick = (ms) => { clock.t += ms; };
  app.stop = async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return app;
}

/* A client that remembers cookies, like a browser. */
function client(base, defaults = {}) {
  const jar = {};
  async function call(method, url, body, headers = {}) {
    const h = { ...defaults.headers, ...headers };
    const cookie = Object.entries(jar).map(([k, v]) => k + '=' + v).join('; ');
    if (cookie) h.cookie = cookie;
    let payload;
    if (body !== undefined) {
      if (!h['content-type']) h['content-type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const res = await fetch(base + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const sc of res.headers.getSetCookie ? res.headers.getSetCookie() : []) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i);
      const val = pair.slice(i + 1);
      if (/Max-Age=0/i.test(sc) || val === '') delete jar[name]; else jar[name] = val;
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
    return { status: res.status, headers: res.headers, text, json };
  }
  return { jar, call, get: (u, h) => call('GET', u, undefined, h), post: (u, b, h) => call('POST', u, b === undefined ? {} : b, h) };
}

/* Sign a director in the way the page does: key -> emailed code -> session. Returns a client holding the cookie and csrf. */
async function signIn(app, director, opt = {}) {
  if (app.clockMode) app.tick(31000); // a new code can be asked for every 30 seconds
  const c = client(app.base);
  const before = app.mailer.outbox.length;
  const r1 = await c.post('/api/auth/start', { email: director.email, key: director.key });
  if (r1.status !== 200) throw new Error('start failed ' + r1.status);
  if (app.mailer.outbox.length === before) {
    // email is sent in the background: give it a moment
    for (let i = 0; i < 50 && app.mailer.outbox.length === before; i++) await new Promise((r) => setTimeout(r, 10));
  }
  const mail = app.mailer.outbox[app.mailer.outbox.length - 1];
  const code = /(\d{6})/.exec(mail.text)[1];
  const r2 = await c.post('/api/auth/verify', { email: director.email, code });
  if (r2.status !== 200) throw new Error('verify failed ' + r2.status + ' ' + r2.text);
  const me = await c.get('/api/me');
  c.csrf = me.json.csrf;
  c.post2 = (u, b) => c.post(u, b, { 'x-pasel-csrf': c.csrf });
  void opt;
  return c;
}

function engineerClient(app, key) {
  return client(app.base, { headers: { authorization: 'Bearer ' + key } });
}

module.exports = { start, client, signIn, engineerClient, SAMPLE, clone };
