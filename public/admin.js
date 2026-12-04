/* PASEL review administration page: who is on the board, who has a phone key, and a backup. The admin token is kept only in this page's memory. */
(function () {
  'use strict';
  const main = document.getElementById('main');
  let token = '';

  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
        else if (k === 'value') el.value = v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid === null || kid === undefined || kid === false) continue;
      el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }
  const when = (iso) => { if (!iso) return ''; const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); };

  async function api(method, path, body) {
    const opts = { method, headers: { authorization: 'Bearer ' + token }, credentials: 'omit' };
    if (method !== 'GET') { opts.headers['content-type'] = 'application/json'; opts.body = JSON.stringify(body || {}); }
    let res;
    try { res = await fetch(path, opts); } catch (_) { throw new Error('Cannot reach the server.'); }
    if (path.endsWith('/export') && res.ok) return res.blob();
    let json = null;
    try { json = await res.json(); } catch (_) { /* not JSON */ }
    if (!res.ok || !json || json.ok === false) { const e = new Error((json && json.error && json.error.message) || 'Something went wrong.'); e.status = res.status; throw e; }
    return json;
  }

  function confirmDialog(title, text, okLabel) {
    return new Promise((resolve) => {
      const dlg = h('dialog', { 'aria-labelledby': 'dt' }, h('h2', { id: 'dt' }, title), h('p', null, text),
        h('div', { class: 'row' }, h('button', { type: 'button', class: 'ghost', onclick: () => dlg.close('no') }, 'Go back'), h('button', { type: 'button', class: 'no', onclick: () => dlg.close('yes') }, okLabel)));
      dlg.addEventListener('close', () => { const y = dlg.returnValue === 'yes'; dlg.remove(); resolve(y); });
      document.body.append(dlg);
      dlg.showModal();
    });
  }

  function lock(message) {
    token = '';
    document.getElementById('who').classList.add('hide');
    const input = h('input', { type: 'password', id: 'tok', autocomplete: 'off', required: true, spellcheck: 'false' });
    const msg = h('div', { 'aria-live': 'polite' });
    if (message) msg.append(h('p', { class: 'note' }, message));
    main.replaceChildren(h('div', { class: 'card narrow' }, h('h1', null, 'Administration'),
      h('p', { class: 'mu' }, 'For the person who looks after the PASEL review service. Directors and engineers never need this page.'), msg,
      h('form', { novalidate: true, onsubmit: async (ev) => {
        ev.preventDefault();
        token = input.value.trim();
        try { await load(); } catch (e) { token = ''; msg.replaceChildren(h('p', { class: 'err', role: 'alert' }, e.message)); }
      } }, h('div', { class: 'field' }, h('label', { for: 'tok' }, 'Admin token'), input, h('div', { class: 'hint' }, 'The long value set as PASEL_ADMIN_TOKEN on the server. It is not stored by this page.')), h('button', { type: 'submit' }, 'Unlock'))));
    input.focus();
  }

  function keyPanel(title, who, key, note) {
    const copy = h('button', { type: 'button', class: 'ghost sm', onclick: async () => { try { await navigator.clipboard.writeText(key); copy.textContent = 'Copied'; } catch (_) { copy.textContent = 'Select and copy it by hand'; } } }, 'Copy');
    return h('div', { class: 'card', role: 'status' }, h('h2', null, title), h('p', null, who),
      h('div', { class: 'keybox' }, key), copy,
      h('p', { class: 'note', style: null }, note));
  }

  let flash = null;

  async function load() {
    const o = await api('GET', '/api/admin/overview');
    document.getElementById('who').classList.remove('hide');
    const active = o.directors.filter((d) => d.active);
    const counts = o.counts || {};
    const warn = [];
    if (o.mailMode !== 'resend') warn.push(h('p', { class: 'note' }, 'Sign-in codes are NOT being emailed (mail mode: ' + o.mailMode + '). This is for testing only.'));
    if (active.length < 3) warn.push(h('p', { class: 'note' }, 'The board has ' + active.length + ' active director(s). The rule is a majority of the current board; PASEL planned for three (two of three).'));
    const integrity = o.integrity.ok
      ? h('p', { class: 'good', role: 'status' }, 'Integrity check passed (' + o.integrity.checked.auditLines + ' audit lines, ' + o.integrity.checked.submissions + ' submissions, ' + o.integrity.checked.votes + ' votes).')
      : h('div', { class: 'err', role: 'alert' }, h('b', null, 'Integrity check FAILED.'), h('ul', null, o.integrity.problems.slice(0, 15).map((p) => h('li', null, p.message))));

    const dn = h('input', { type: 'text', id: 'dn', required: true, autocomplete: 'off' });
    const de = h('input', { type: 'email', id: 'de', required: true, autocomplete: 'off', autocapitalize: 'none' });
    const dm = h('div', { 'aria-live': 'polite' });
    const addDir = h('form', { novalidate: true, onsubmit: async (ev) => {
      ev.preventDefault(); dm.replaceChildren();
      try {
        const r = await api('POST', '/api/admin/directors', { name: dn.value, email: de.value });
        flash = keyPanel('New director added', r.director.name + ' (' + r.director.email + ')', r.director.key, 'Copy this key now: it is shown only once and cannot be looked up later. Hand it to the director privately. They also need access to their email inbox to sign in.');
        await load();
      } catch (e) { dm.replaceChildren(h('p', { class: 'err', role: 'alert' }, e.message)); }
    } },
    h('div', { class: 'field' }, h('label', { for: 'dn' }, 'Full name'), dn),
    h('div', { class: 'field' }, h('label', { for: 'de' }, 'Email address (the sign-in code goes here)'), de),
    h('button', { type: 'submit' }, 'Add director'));

    const en = h('input', { type: 'text', id: 'en', required: true, autocomplete: 'off' });
    const eno = h('input', { type: 'text', id: 'eno', autocomplete: 'off', placeholder: 'for example: phone 2, Bong County team' });
    const em = h('div', { 'aria-live': 'polite' });
    const addEng = h('form', { novalidate: true, onsubmit: async (ev) => {
      ev.preventDefault(); em.replaceChildren();
      try {
        const r = await api('POST', '/api/admin/engineers', { name: en.value, note: eno.value });
        flash = keyPanel('Phone key issued', r.engineer.name, r.engineer.key, 'Copy this key now: it is shown only once. It goes into the PASEL app on that engineer\'s phone (Settings). If the phone is lost, revoke the key here and issue a new one.');
        await load();
      } catch (e) { em.replaceChildren(h('p', { class: 'err', role: 'alert' }, e.message)); }
    } },
    h('div', { class: 'field' }, h('label', { for: 'en' }, 'Engineer\'s name'), en),
    h('div', { class: 'field' }, h('label', { for: 'eno' }, 'Note (optional)'), eno),
    h('button', { type: 'submit' }, 'Issue phone key'));

    const rowAct = (label, cls, fn) => h('button', { type: 'button', class: 'ghost sm ' + (cls || ''), onclick: async (ev) => { ev.target.disabled = true; try { await fn(); await load(); } catch (e) { flash = h('p', { class: 'err', role: 'alert' }, e.message); await load(); } } }, label);

    const dirRows = o.directors.map((d) => h('tr', null,
      h('td', null, d.name), h('td', null, d.email),
      h('td', null, h('span', { class: 'pill' + (d.active ? '' : ' off') }, d.active ? 'on the board' : 'removed ' + when(d.removed_at))),
      h('td', { class: 'nw' }, d.active ? [
        rowAct('New key', '', async () => {
          if (!(await confirmDialog('Issue a new key to ' + d.name + '?', 'The old key stops working and any open sign-in ends.', 'Issue new key'))) return;
          const r = await api('POST', '/api/admin/directors/' + d.id + '/rekey', {});
          flash = keyPanel('New key for ' + d.name, d.email, r.result.key, 'Copy this key now: it is shown only once.');
        }),
        ' ',
        rowAct('Remove', 'no', async () => {
          if (!(await confirmDialog('Remove ' + d.name + ' from the board?', 'They are signed out at once. Their votes on open submissions stop counting, the majority is recalculated for the smaller board, and any submission that now has a majority is decided. Decided submissions are not changed. This cannot be undone (a returning director is added as a new person).', 'Remove from the board'))) return;
          await api('POST', '/api/admin/directors/' + d.id + '/remove', {});
        }),
      ] : null)));

    const engRows = o.engineers.map((e) => h('tr', null,
      h('td', null, e.name), h('td', null, e.note || ''),
      h('td', null, h('span', { class: 'pill' + (e.active ? '' : ' off') }, e.active ? 'key active' : 'revoked ' + when(e.revoked_at))),
      h('td', null, e.last_used_at ? when(e.last_used_at) : 'never'),
      h('td', null, e.active ? rowAct('Revoke', 'no', async () => {
        if (!(await confirmDialog('Revoke ' + e.name + '\'s phone key?', 'Their phone can no longer send submissions. Submissions already sent are kept.', 'Revoke key'))) return;
        await api('POST', '/api/admin/engineers/' + e.id + '/revoke', {});
      }) : null)));

    const backupMsg = h('div', { 'aria-live': 'polite' });
    main.replaceChildren(
      h('h1', null, 'Administration'),
      flash, ...warn, integrity,
      h('section', { class: 'card' }, h('h2', null, 'At a glance'),
        h('dl', { class: 'kv' },
          h('dt', null, 'Submissions'), h('dd', null, (counts.pending || 0) + ' open, ' + (counts.approved || 0) + ' approved, ' + (counts.denied || 0) + ' denied'),
          h('dt', null, 'Engine'), h('dd', null, 'pasel-engine ' + o.engine.version),
          h('dt', null, 'Email'), h('dd', null, o.mailMode))),
      h('section', { class: 'card' }, h('h2', null, 'Directors (the board)'),
        h('p', { class: 'mu sm' }, 'A majority of the active directors below decides every submission.'),
        h('div', { class: 'tw' }, h('table', null, h('thead', null, h('tr', null, ['Name', 'Email', 'Status', ''].map((c) => h('th', null, c)))), h('tbody', null, dirRows))), dm, h('h3', null, 'Add a director'), addDir),
      h('section', { class: 'card' }, h('h2', null, 'Engineers\' phone keys'),
        h('div', { class: 'tw' }, h('table', null, h('thead', null, h('tr', null, ['Engineer', 'Note', 'Status', 'Last used', ''].map((c) => h('th', null, c)))), h('tbody', null, engRows))), em, h('h3', null, 'Issue a phone key'), addEng),
      h('section', { class: 'card' }, h('h2', null, 'Backup'),
        h('p', { class: 'mu sm' }, 'Downloads every submission, result, vote and the whole audit log as one file. It holds no keys. Keep it somewhere safe and private. The server also keeps its own daily copy of the database.'),
        h('button', { type: 'button', class: 'ghost', onclick: async () => {
          backupMsg.replaceChildren();
          try {
            const blob = await api('GET', '/api/admin/export');
            const url = URL.createObjectURL(blob);
            const a = h('a', { href: url, download: 'pasel-review-backup-' + new Date().toISOString().slice(0, 10) + '.json' });
            document.body.append(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 5000);
          } catch (e) { backupMsg.replaceChildren(h('p', { class: 'err', role: 'alert' }, e.message)); }
        } }, 'Download a backup'), backupMsg));
    flash = null;
  }

  document.getElementById('leave').addEventListener('click', () => lock('Locked.'));
  lock();
})();
