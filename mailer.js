'use strict';
/*
  Sends the sign-in code by email.
    resend   - a real email service over HTTPS (Resend's API; the address can be changed with PASEL_MAIL_API_URL)
    console  - writes the email to the log (testing only; the config refuses it in production unless forced)
    file     - appends each email as a line of JSON to PASEL_MAIL_FILE (browser tests)
    memory   - keeps emails in an array (automated tests)
*/
const fs = require('fs');

function makeMailer(cfg, log = () => {}) {
  const m = cfg.mail;
  const outbox = [];
  async function send({ to, subject, text }) {
    const msg = { to, subject, text, at: new Date().toISOString() };
    if (m.mode === 'memory') { outbox.push(msg); return { ok: true }; }
    if (m.mode === 'console') { log('mail.console', { to, subject, text }); return { ok: true }; }
    if (m.mode === 'file') { fs.appendFileSync(m.file, JSON.stringify(msg) + '\n'); return { ok: true }; }
    const res = await fetch(m.apiUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + m.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ from: m.from, to: [to], subject, text }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error('mail service answered ' + res.status);
    return { ok: true };
  }
  return { send, outbox, mode: m.mode };
}

module.exports = { makeMailer };
