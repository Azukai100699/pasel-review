/* PASEL director review page. Every piece of text from the server is put on the page as text (never as HTML). */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const main = $('main');
  let me = null;
  let listFilter = 'need';
  let renderId = 0;
  let refreshTimer = null;

  /* ------------------------------------------------------------------ small helpers */
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'style' && typeof v === 'object') { for (const [name, val] of Object.entries(v)) el.style.setProperty(name, val); }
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

  const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
  const nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  function num(x, d = 2) {
    if (!isNum(x)) return '–';
    return new Intl.NumberFormat('en-US', { maximumFractionDigits: Math.abs(x) >= 1000 ? 0 : d }).format(x);
  }
  function usd(x) { return isNum(x) ? (x < 0 ? '−' : '') + '$' + nf0.format(Math.abs(x)) : '–'; }
  function pct(x, d = 0) { return isNum(x) ? (x * 100).toFixed(d) + '%' : '–'; }
  function when(iso) {
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }
  function day(iso) {
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleDateString(undefined, { dateStyle: 'medium' });
  }
  function dateOnly(s) {
    if (typeof s !== 'string') return '–';
    const d = new Date(s + 'T00:00:00Z');
    return isNaN(d) ? s : d.toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
  }
  function words(k) { return String(k).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()); }
  function short(hash) { return typeof hash === 'string' ? hash.slice(0, 12) + '…' : ''; }

  class ApiErr extends Error {
    constructor(status, code, message, extra) { super(message); this.status = status; this.code = code; this.extra = extra; }
  }

  async function api(method, path, body) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (method !== 'GET') {
      opts.headers['content-type'] = 'application/json';
      if (me && me.csrf) opts.headers['x-pasel-csrf'] = me.csrf;
      opts.body = JSON.stringify(body || {});
    }
    let res;
    try { res = await fetch(path, opts); } catch (_) { throw new ApiErr(0, 'network', 'Cannot reach the server. Check your connection and try again.'); }
    let json = null;
    try { json = await res.json(); } catch (_) { /* not JSON */ }
    if (!res.ok || !json || json.ok === false) {
      const e = (json && json.error) || {};
      if (res.status === 401 && e.code === 'sign_in_required' && me) { me = null; showSignIn('Your session ended. Please sign in again.'); }
      throw new ApiErr(res.status, e.code || 'error', e.message || 'Something went wrong.', e);
    }
    return json;
  }

  function setTitle(t) { document.title = t + ' · PASEL director review'; }
  function show(nodes) { main.replaceChildren(...[].concat(nodes).flat(Infinity).filter((n) => n && n.nodeType)); }
  function loading() { show(h('p', { class: 'mu' }, 'Loading…')); }
  function errBox(e) { return h('p', { class: 'err', role: 'alert' }, e && e.message ? e.message : String(e)); }

  function confirmDialog(title, text, okLabel, okClass) {
    return new Promise((resolve) => {
      if (!window.HTMLDialogElement) { resolve(window.confirm(title + '\n\n' + text)); return; }
      const dlg = h('dialog', { 'aria-labelledby': 'dlgt' },
        h('h2', { id: 'dlgt' }, title), h('p', null, text),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'ghost', onclick: () => dlg.close('no') }, 'Go back'),
          h('button', { type: 'button', class: okClass || '', onclick: () => dlg.close('yes') }, okLabel)));
      dlg.addEventListener('close', () => { const yes = dlg.returnValue === 'yes'; dlg.remove(); resolve(yes); });
      document.body.append(dlg);
      dlg.showModal();
    });
  }

  /* ------------------------------------------------------------------ sign-in */
  function showChrome(on) {
    for (const id of ['nav', 'who']) $(id).classList.toggle('hide', !on);
    if (on) $('whoname').textContent = me.director.name;
  }

  function showSignIn(message) {
    clearInterval(refreshTimer);
    showChrome(false);
    setTitle('Sign in');
    $('foot').replaceChildren();
    const msg = h('div', { 'aria-live': 'polite' });
    if (message) msg.append(h('p', { class: 'note' }, message));
    const email = h('input', { type: 'email', id: 'email', autocomplete: 'username', required: true, inputmode: 'email', autocapitalize: 'none', spellcheck: 'false' });
    const key = h('input', { type: 'password', id: 'key', autocomplete: 'current-password', required: true, autocapitalize: 'characters', spellcheck: 'false' });
    const toggle = h('button', { type: 'button', class: 'ghost sm', 'aria-pressed': 'false', onclick: () => { const on = key.type === 'password'; key.type = on ? 'text' : 'password'; toggle.textContent = on ? 'Hide' : 'Show'; toggle.setAttribute('aria-pressed', String(on)); } }, 'Show');
    const send = h('button', { type: 'submit' }, 'Email me a code');
    const form1 = h('form', { novalidate: true, onsubmit: async (ev) => {
      ev.preventDefault();
      msg.replaceChildren();
      if (!email.value.trim() || !key.value.trim()) { msg.append(h('p', { class: 'err', role: 'alert' }, 'Enter your email and your personal access key.')); return; }
      send.disabled = true;
      try {
        await api('POST', '/api/auth/start', { email: email.value.trim(), key: key.value.trim() });
        stepTwo(email.value.trim());
      } catch (e) { msg.replaceChildren(errBox(e)); send.disabled = false; }
    } },
    h('div', { class: 'field' }, h('label', { for: 'email' }, 'Email'), email),
    h('div', { class: 'field' }, h('label', { for: 'key' }, 'Personal access key'), h('div', { class: 'pw' }, key, toggle),
      h('div', { class: 'hint' }, 'It starts with PD-. Keep it in your password manager. The page never shows it again.')),
    send);

    function stepTwo(addr) {
      const code = h('input', { type: 'text', id: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: '6', pattern: '[0-9]*', required: true, 'aria-describedby': 'codehint' });
      const go = h('button', { type: 'submit' }, 'Sign in');
      const m2 = h('div', { 'aria-live': 'polite' });
      const form2 = h('form', { novalidate: true, onsubmit: async (ev) => {
        ev.preventDefault();
        m2.replaceChildren();
        go.disabled = true;
        try {
          await api('POST', '/api/auth/verify', { email: addr, code: code.value.trim() });
          await boot();
        } catch (e) { m2.replaceChildren(errBox(e)); go.disabled = false; code.select(); }
      } },
      h('div', { class: 'field' }, h('label', { for: 'code' }, 'Six-digit code'), code,
        h('div', { class: 'hint', id: 'codehint' }, 'If the email and key were right, a code was sent to ', addr, '. It works once and lasts 10 minutes. Nothing arrives if either was wrong.')),
      h('div', { class: 'row' }, go, h('button', { type: 'button', class: 'ghost', onclick: () => showSignIn() }, 'Start again')));
      show(h('div', { class: 'card narrow' }, h('h1', null, 'Enter your code'), m2, form2));
      code.focus();
    }

    show(h('div', { class: 'card narrow' },
      h('h1', null, 'Director sign-in'),
      h('p', { class: 'mu' }, 'Two steps: your personal access key, then a code we email you.'),
      msg, form1));
    email.focus();
  }

  /* ------------------------------------------------------------------ router */
  function route() {
    if (!me) return;
    const hash = location.hash || '#/';
    const myId = ++renderId;
    clearInterval(refreshTimer);
    const m = /^#\/s\/(\d+)$/.exec(hash);
    const run = m ? viewDetail(Number(m[1]), myId) : hash === '#/audit' ? viewAudit(myId) : viewList(myId);
    run.catch((e) => { if (myId === renderId && me) show([h('a', { class: 'crumb', href: '#/' }, '← All submissions'), errBox(e)]); });
  }

  function nav(which) {
    $('nav-list').setAttribute('aria-current', which === 'list' ? 'page' : 'false');
    $('nav-audit').setAttribute('aria-current', which === 'audit' ? 'page' : 'false');
  }

  /* ------------------------------------------------------------------ list */
  function tallyLine(s) {
    const t = s.tally;
    if (s.status !== 'pending') return (s.status === 'approved' ? 'Approved' : 'Denied') + ' ' + day(s.decidedAt);
    let line = t.cast + ' of ' + t.boardSize + ' directors have voted · ' + t.required + ' needed';
    if (t.stalled) line += ' · stalled: no majority is possible, the board must change';
    return line;
  }

  async function viewList(myId, quiet) {
    nav('list');
    setTitle('Submissions');
    if (!quiet) loading();
    const { submissions } = await api('GET', '/api/review?limit=200');
    if (myId !== renderId) return;
    const groups = {
      need: submissions.filter((s) => s.status === 'pending' && !s.tally.myChoice),
      wait: submissions.filter((s) => s.status === 'pending' && s.tally.myChoice),
      done: submissions.filter((s) => s.status !== 'pending'),
      all: submissions,
    };
    const labels = { need: 'Needs my vote', wait: 'Waiting for others', done: 'Decided', all: 'All' };
    const chips = h('div', { class: 'chips', role: 'group', 'aria-label': 'Filter' },
      Object.keys(labels).map((k) => h('button', { type: 'button', class: 'chip', 'aria-pressed': String(listFilter === k), onclick: () => { listFilter = k; viewList(myId, true); } }, labels[k] + ' ', h('b', null, groups[k].length))));
    const shown = groups[listFilter];
    const list = shown.length
      ? h('ul', { class: 'list' }, shown.map((s) => h('li', null,
        h('a', { class: 'item', href: '#/s/' + s.id },
          h('div', { class: 't' }, s.title),
          h('div', { class: 'm' }, [s.county, s.project].filter(Boolean).join(' · ') || 'No county or project given', ' · sent by ', s.engineer, ' · ', when(s.receivedAt)),
          h('div', { class: 'f' },
            h('div', { class: 'tags' }, s.analyses.map((a) => h('span', { class: 'tag' }, a))),
            h('div', null,
              s.status === 'pending' && !s.tally.myChoice ? h('span', { class: 'badge mine' }, 'Needs your vote ') : null,
              h('span', { class: 'badge ' + s.status }, s.status === 'pending' ? 'Open' : s.status === 'approved' ? 'Approved' : 'Denied')),
            h('div', { class: 'sm mu' }, tallyLine(s)))))))
      : h('p', { class: 'empty' }, listFilter === 'need' ? 'Nothing is waiting for your vote.' : 'Nothing here yet.');
    show([h('h1', null, 'Submissions'), h('p', { class: 'mu' }, 'Analyses sent from the field. The engine re-calculated each one on the server. A majority of the board decides.'), chips, list]);
    footer();
    clearInterval(refreshTimer);
    refreshTimer = setInterval(() => { if (document.visibilityState === 'visible' && myId === renderId && !location.hash.startsWith('#/s/') && location.hash !== '#/audit') viewList(myId, true).catch(() => {}); }, 60000);
  }

  function footer() {
    if (!me) return;
    $('foot').replaceChildren(
      h('p', null, 'Board: ', me.board.map((d) => d.name).join(', '), '. A majority (', me.required, ' of ', me.board.length, ') decides. Engine version ', me.engine, '.'),
      h('p', null, me.blindVoting ? 'Votes stay hidden until you have voted yourself, so nobody is swayed by another director.' : ''));
  }

  /* ------------------------------------------------------------------ result renderers */
  const TITLES = {
    cba: 'Cost–benefit analysis', lcca: 'Life-cycle cost', ahp: 'Criteria weights (AHP)', saw: 'Option scores (SAW)', topsis: 'Option ranking (TOPSIS)',
    sensitivity: 'Sensitivity: one input at a time', montecarlo: 'Risk simulation (Monte Carlo)', schedule: 'Schedule risk', ranking: 'Priority ranking',
  };

  function tiles(list) {
    return h('div', { class: 'tiles' }, list.filter(Boolean).map(([k, v, cls, sub, small]) => h('div', { class: 'tile' },
      h('div', { class: 'k' }, k), h('div', { class: 'v ' + (small ? 'd ' : '') + (cls || '') }, v), sub ? h('div', { class: 's' }, sub) : null)));
  }

  function table(head, rows, opts = {}) {
    return h('div', { class: 'tw' }, h('table', null,
      h('thead', null, h('tr', null, head.map((c, i) => h('th', { class: (opts.numeric || []).includes(i) ? 'n' : '' }, c)))),
      h('tbody', null, rows.map((r, ri) => h('tr', { class: opts.best === ri ? 'best' : '' }, r.map((c, i) => h('td', { class: (opts.numeric || []).includes(i) ? 'n' : '' }, c)))))));
  }

  function barList(items, fmt) {
    const max = Math.max(...items.map((i) => Math.abs(i.value)), 1e-12);
    return h('div', { class: 'bars' }, items.map((i) => h('div', { class: 'bar' },
      h('div', null, i.label),
      h('div', { class: 'track' }, h('div', { class: 'fill', style: { left: '0', width: Math.max(1, (Math.abs(i.value) / max) * 100).toFixed(1) + '%' } })),
      h('div', { class: 'n mono' }, fmt(i.value)))));
  }

  function histogram(hi, fmt) {
    if (!hi || !Array.isArray(hi.counts) || !hi.counts.length || !isNum(hi.from) || !isNum(hi.to)) return null;
    const max = Math.max(...hi.counts, 1);
    return [
      h('div', { class: 'hist', role: 'img', 'aria-label': 'Spread of simulated outcomes from ' + fmt(hi.from) + ' to ' + fmt(hi.to) },
        hi.counts.map((c) => h('i', { style: { height: ((c / max) * 100).toFixed(1) + '%' } }))),
      h('div', { class: 'histl' }, h('span', null, fmt(hi.from)), h('span', null, fmt(hi.to))),
    ];
  }

  function yrs(p) { return p && isNum(p.years) ? num(p.years, 1) + ' years' : (p && p.note) || 'not reached'; }
  function fmtFor(output) { return output === 'npv' || output === 'lcca' ? usd : output === 'irr' ? (x) => pct(x, 1) : (x) => num(x, 2); }

  function rCba(r) {
    const out = [
      h('p', { class: 'mu sm' }, 'Discount rate ', pct(r.rate, 2), ' and horizon ', r.years, ' years, both entered by the engineer.'),
      tiles([
        ['Net present value', usd(r.npv), r.npv >= 0 ? 'pos' : 'neg'],
        ['Benefit–cost ratio', num(r.bcr, 2), r.bcr >= 1 ? 'pos' : 'neg'],
        ['Internal rate of return', r.irr === null || r.irr === undefined ? 'none' : pct(r.irr, 1), '', r.irrNote || ''],
        ['Payback', yrs(r.payback), '', '', true],
        ['Discounted payback', yrs(r.discountedPayback), '', '', true],
      ]),
    ];
    if (r.decision) out.push(h('p', null, 'Tests: NPV ', r.decision.npvAccept ? 'passes (positive)' : 'fails (not positive)', '; benefit–cost ratio ', r.decision.bcrAccept ? 'passes (above 1)' : 'fails (1 or below)', '.'));
    if (r.salvage && r.salvage.amount && r.withoutSalvage) {
      out.push(h('p', { class: 'warn' }, 'These figures count a resale value of ', usd(r.salvage.amount), ' in year ', r.salvage.year, '. Without it: NPV ', usd(r.withoutSalvage.npv), ', benefit–cost ratio ', num(r.withoutSalvage.bcr, 2), '.'));
    }
    if (Array.isArray(r.table) && r.table.length) {
      const cols = Object.keys(r.table[0]);
      out.push(h('details', null, h('summary', null, 'Year by year'), table(cols.map(words), r.table.map((row) => cols.map((c) => (c === 't' ? row[c] : num(row[c], 2)))), { numeric: cols.map((_, i) => i) })));
    }
    return out;
  }

  function rLcca(r) {
    const parts = r.parts || {};
    return [
      h('p', { class: 'mu sm' }, 'Discount rate ', pct(r.rate, 2), ' and horizon ', r.years, ' years.'),
      tiles([['Life-cycle cost (present value)', usd(r.lcca)], r.withoutSalvage ? ['Without resale value', usd(r.withoutSalvage.lcca)] : null]),
      table(['Part', 'Present value'], Object.keys(parts).map((k) => [{ om: 'Operation and maintenance', capex: 'Capital cost (capex)' }[k] || words(k), usd(parts[k])]), { numeric: [1] }),
    ];
  }

  function rAhp(r, sub) {
    const names = ((sub.mcda && sub.mcda.criteria) || []).map((c) => (c && c.name) || '');
    const ok = r.accepted;
    return [
      tiles([['Consistency ratio', num(r.CR, 3), ok ? 'pos' : 'neg', 'limit ' + num(r.threshold, 2)], ['Judgements', ok ? 'Consistent' : 'Not consistent', ok ? 'pos' : 'neg', '', true]]),
      ok ? null : h('p', { class: 'warn' }, 'The pairwise judgements contradict each other too much. The weights below should not be relied on until they are revised.'),
      barList((r.weights || []).map((w, i) => ({ label: names[i] || 'Criterion ' + (i + 1), value: w })), (x) => pct(x, 1)),
    ];
  }

  function rScores(r, key) {
    const alts = r.alternatives || [];
    const rows = alts.map((a, i) => ({ a, i, score: r[key][i], rank: r.ranks[i] })).sort((x, y) => x.rank - y.rank);
    return [table(['Rank', 'Option', key === 'closeness' ? 'Closeness to best' : 'Score'], rows.map((x) => [x.rank, x.a, num(x.score, 3)]), { numeric: [0, 2], best: 0 })];
  }

  function rSens(r) {
    const f = fmtFor(r.output);
    const rows = (r.rows || []).slice().sort((a, b) => b.swing - a.swing);
    return [
      h('p', { class: 'mu sm' }, 'How ', String(r.output || '').toUpperCase(), ' moves when each input changes by ±', pct(r.delta, 0), ', one at a time. Base value ', f(r.base), '. The longest bar is the input that matters most.'),
      barList(rows.map((x) => ({ label: x.label || x.key, value: x.swing })), (v) => f(v)),
      table(['Input', 'Base', 'Low case', 'High case'], rows.map((x) => [x.label || x.key, num(x.baseValue, 3), (x.low ? num(x.low.value, 3) + ' → ' + f(x.low.result) : '–'), (x.high ? num(x.high.value, 3) + ' → ' + f(x.high.result) : '–')])),
    ];
  }

  function rMc(r) {
    const f = fmtFor(r.output);
    return [
      h('p', { class: 'mu sm' }, num(r.runs, 0), ' simulated futures (seed ', r.seed, '). P10 is the level that 1 run in 10 falls below; P90 the level that 9 in 10 fall below.'),
      tiles([
        ['Average', f(r.mean)], ['P10 (poor case)', f(r.p10)], ['P50 (middle)', f(r.p50)], ['P90 (good case)', f(r.p90)],
        isNum(r.probabilityOfProfit) ? ['Chance of a profit', pct(r.probabilityOfProfit, 1), r.probabilityOfProfit >= 0.5 ? 'pos' : 'neg'] : null,
        isNum(r.probabilityOfPayback) ? ['Chance of paying back in the horizon', pct(r.probabilityOfPayback, 1)] : null,
      ]),
      histogram(r.histogram, f),
    ];
  }

  function rSchedule(r) {
    const cal = r.calendar;
    const acts = r.activities || [];
    const nameOf = (id) => (acts.find((a) => a.id === id) || {}).name || id;
    const out = [];
    const t = [
      ['Planned finish', cal && cal.dates ? dateOnly(cal.dates.planned) : num(r.plannedFinish, 0) + ' days', '', cal ? num(r.plannedFinish, 0) + ' days' : '', Boolean(cal)],
      ['Likely finish (P50)', cal && cal.dates ? dateOnly(cal.dates.p50) : num(r.p50, 0) + ' days', '', cal ? num(r.p50, 0) + ' days' : '', Boolean(cal)],
      ['Cautious finish (P80)', cal && cal.dates ? dateOnly(cal.dates.p80) : num(r.p80, 0) + ' days', '', cal ? num(r.p80, 0) + ' days' : '', Boolean(cal)],
      ['Bad-luck finish (P90)', cal && cal.dates ? dateOnly(cal.dates.p90) : num(r.p90, 0) + ' days', '', cal ? num(r.p90, 0) + ' days' : '', Boolean(cal)],
      ['Chance of finishing by plan', pct(r.probabilityByPlan, 0), r.probabilityByPlan >= 0.5 ? 'pos' : 'neg'],
    ];
    if (isNum(r.probabilityOnTarget)) t.push(['Chance of meeting the target' + (cal && cal.targetDate ? ' (' + dateOnly(cal.targetDate) + ')' : ''), pct(r.probabilityOnTarget, 0), r.probabilityOnTarget >= 0.8 ? 'pos' : 'neg']);
    out.push(tiles(t));
    if (cal && cal.weatherDays && cal.noWeather) {
      out.push(h('p', null, 'Weather and seasons add about ', num(cal.weatherDays.p50, 0), ' days in the middle case (', num(cal.weatherDays.p80, 0), ' in a cautious case). Without weather the same plan would finish about ', dateOnly(cal.noWeather.plannedFinishDate), '. The monthly work-rates behind this are the engineer\'s inputs: check them.'));
    }
    if (Array.isArray(r.criticalPath) && r.criticalPath.length) out.push(h('p', null, 'Critical path (the chain that sets the finish date): ', r.criticalPath.map(nameOf).join(' → ')));
    out.push(histogram(r.histogram, (x) => num(x, 0) + ' d'));
    if (acts.length) {
      out.push(h('details', null, h('summary', null, 'Activities'), table(['Activity', 'Planned (days)', 'Planned start', 'Critical in', 'Influence on finish'],
        acts.map((a) => [a.name || a.id, num(a.planned, 1), a.plannedStartDate ? dateOnly(a.plannedStartDate) : num(a.plannedStart, 0) + ' d', pct(a.criticalityIndex, 0) + ' of runs', num(a.correlation, 2)]), { numeric: [1, 3, 4] })));
    }
    return out;
  }

  function rRanking(r) {
    const alts = r.alternatives || [];
    const order = (r.order || alts.map((_, i) => i)).map((i) => alts[i]).filter(Boolean);
    return [
      h('p', { class: 'mu sm' }, 'Reference data version: ', r.referenceVersion || 'not stated', '. The importance weights and targets come from the reference data, not from the engineer.'),
      table(['Rank', 'Name', 'Need score', 'Closeness', 'Priority'], order.map((a) => [a.rank, a.name, num(a.needScore, 3), num(a.closeness, 3), a.priority || '']), { numeric: [0, 2, 3], best: 0 }),
    ];
  }

  const RENDER = {
    cba: (r) => rCba(r), lcca: (r) => rLcca(r), ahp: (r, s) => rAhp(r, s), saw: (r) => rScores(r, 'scores'), topsis: (r) => rScores(r, 'closeness'),
    sensitivity: (r) => rSens(r), montecarlo: (r) => rMc(r), schedule: (r) => rSchedule(r), ranking: (r) => rRanking(r),
  };

  function jsonBox(label, obj) {
    return h('details', null, h('summary', null, label), h('pre', { class: 'json', tabindex: '0' }, JSON.stringify(obj, null, 2)));
  }

  function resultCards(s) {
    const res = s.result.results || {};
    const cards = [];
    /* money and risk first, then the scoring methods, then the ranking; anything unknown goes last in the order received */
    const ORDER = ['cba', 'lcca', 'montecarlo', 'sensitivity', 'schedule', 'ahp', 'saw', 'topsis', 'ranking'];
    const rank = (k) => { const i = ORDER.indexOf(k); return i < 0 ? ORDER.length : i; };
    const keys = Object.keys(res).map((k, i) => [k, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map((x) => x[0]);
    for (const key of keys) {
      let body;
      try { body = RENDER[key] ? RENDER[key](res[key], s.submission) : [h('p', { class: 'mu' }, 'No summary view for this analysis; the full numbers are below.')]; } catch (_) { body = [h('p', { class: 'warn' }, 'This analysis could not be shown as a summary. The full numbers are below.')]; }
      cards.push(h('section', { class: 'card', 'aria-label': TITLES[key] || key }, h('h2', null, TITLES[key] || key), body, jsonBox('All numbers for this analysis', res[key])));
    }
    return cards;
  }

  function warningsCard(s) {
    const list = [];
    const bare = (x) => String(x).replace(/^[a-z]+: /, '');
    for (const w of s.result.warnings || []) { if (!list.some((y) => bare(y) === bare(w))) list.push(String(w)); }
    for (const [k, v] of Object.entries(s.result.results || {})) for (const w of (v && v.warnings) || []) { if (!list.some((y) => bare(y) === bare(w))) list.push(k + ': ' + String(w)); }
    return list.length ? h('section', { class: 'card', 'aria-label': 'Warnings from the engine' }, h('h2', null, 'Warnings from the engine'), list.map((w) => h('p', { class: 'warn' }, w))) : null;
  }

  /* ------------------------------------------------------------------ what the engineer entered */
  function distText(d) {
    if (isNum(d)) return num(d, 4);
    if (!d || typeof d !== 'object') return '–';
    const rest = Object.entries(d).filter(([k]) => k !== 'type').map(([k, v]) => k + ' ' + (isNum(v) ? num(v, 4) : String(v)));
    return [d.type, rest.join(', ')].filter(Boolean).join(': ');
  }

  function inputCards(sub) {
    const out = [];
    const p = sub.project;
    if (p && typeof p === 'object') {
      out.push(h('h3', null, 'Project money'));
      out.push(h('p', { class: 'sm mu' }, 'Discount rate ', isNum(p.rate) ? pct(p.rate, 2) : 'not given', ' · horizon ', p.years, ' years'));
      if (Array.isArray(p.lines)) out.push(table(['Line', 'Kind', 'Amount (US$)', 'From year', 'To year', 'Uncertain input'], p.lines.map((l) => [l.label, l.kind, num(l.amount, 2), l.from === undefined ? '' : l.from, l.to === undefined ? '' : l.to, l.driver || '']), { numeric: [2, 3, 4] }));
      if (p.drivers && typeof p.drivers === 'object') out.push(table(['Input', 'Base value', 'How it may vary'], Object.entries(p.drivers).map(([k, d]) => [(d && d.label) || k, num(d && d.base, 4), distText(d && d.dist)]), { numeric: [1] }));
    }
    const m = sub.mcda;
    if (m && typeof m === 'object' && Array.isArray(m.alternatives) && Array.isArray(m.criteria) && Array.isArray(m.matrix)) {
      out.push(h('h3', null, 'Options and criteria'));
      out.push(table(['Option'].concat(m.criteria.map((c) => (c.name || '') + (c.type === 'cost' ? ' (lower is better)' : c.type === 'benefit' ? ' (higher is better)' : c.type ? ' (' + c.type + ')' : ''))), m.alternatives.map((a, i) => [a].concat((m.matrix[i] || []).map((v) => num(v, 3)))), { numeric: m.criteria.map((_, i) => i + 1) }));
      if (Array.isArray(m.pairs)) out.push(h('p', { class: 'sm mu' }, m.pairs.length, ' pairwise comparison(s) entered; the full list is in the raw file below.'));
    }
    const sc = sub.schedule;
    if (sc && Array.isArray(sc.activities)) {
      out.push(h('h3', null, 'Schedule activities'));
      out.push(table(['Id', 'Activity', 'Duration (days at full work rate)', 'After', 'Weather profile'], sc.activities.map((a) => [a.id, a.name, distText(a.duration), (a.after || []).join(', '), a.weather || ''])));
      if (sc.calendar) out.push(h('p', { class: 'sm mu' }, 'Start ', dateOnly(sc.calendar.start), (sc.targetDate || sc.calendar.targetDate) ? ' · target ' + dateOnly(sc.targetDate || sc.calendar.targetDate) : '', ' · season shift ', distText(sc.calendar.seasonShift), ' days · wetness ', distText(sc.calendar.wetness)));
    }
    if (!out.length) out.push(h('p', { class: 'mu' }, 'No tables for this kind of input; see the raw file below.'));
    out.push(jsonBox('Everything the engineer sent (raw file)', sub));
    return out;
  }

  /* ------------------------------------------------------------------ detail */
  function download(name, obj) {
    const url = URL.createObjectURL(new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' }));
    const a = h('a', { href: url, download: name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function bannerFor(s) {
    const t = s.tally;
    if (s.status === 'approved' || s.status === 'denied') {
      const f = s.final || {};
      return h('div', { class: 'banner ' + s.status, role: 'status' }, s.status === 'approved' ? 'Approved' : 'Denied', ' by the board on ', when(s.decidedAt),
        h('small', null, f.approve, ' approve, ', f.deny, ' deny, majority of ', f.boardSize, ' = ', f.required, '. This decision is locked.', f.cause === 'board_change' ? ' (It was settled when the board changed.)' : ''));
    }
    if (t.stalled) return h('div', { class: 'banner pending', role: 'status' }, 'Stalled', h('small', null, 'No majority is possible with the current board. A director would have to join the board to settle it.'));
    return h('div', { class: 'banner pending', role: 'status' }, t.myChoice ? 'Open. You have voted (' + t.myChoice + ').' : 'Open. Waiting for your vote.',
      h('small', null, t.cast, ' of ', t.boardSize, ' directors have voted. ', t.required, ' votes on one side decide it.'));
  }

  function votesCard(s) {
    if (!s.votes) return h('section', { class: 'card' }, h('h2', null, 'Votes'), h('p', { class: 'mu' }, s.tally.cast + ' of ' + s.tally.boardSize + ' directors have voted. How they voted stays hidden until you vote, so nobody is swayed by another director.'));
    if (!s.votes.length) return h('section', { class: 'card' }, h('h2', null, 'Votes'), h('p', { class: 'mu' }, 'No votes yet.'));
    return h('section', { class: 'card' }, h('h2', null, 'Votes'), s.votes.map((v) => h('div', { class: 'vote' + (v.counts ? '' : ' off') },
      h('div', null, h('span', { class: 'w' }, v.director), ' ', h('span', { class: 'badge ' + (v.choice === 'approve' ? 'approved' : 'denied') }, v.choice === 'approve' ? 'Approve' : 'Deny'), ' ', h('span', { class: 'sm mu' }, when(v.at)), v.counts ? null : h('span', { class: 'sm mu' }, ' · no longer on the board, not counted')),
      v.comment ? h('p', { class: 'c' }, v.comment) : null)));
  }

  function votePanel(s, myId) {
    if (s.status !== 'pending') return null;
    const t = s.tally;
    if (t.myChoice) return h('section', { class: 'card', id: 'vote' }, h('h2', null, 'Your vote'), h('p', null, 'You voted ', h('b', null, t.myChoice === 'approve' ? 'approve' : 'deny'), '. A vote cannot be changed. The submission stays open until a majority of the board is reached.'));
    let choice = null;
    const comment = h('textarea', { id: 'comment', maxlength: '2000', 'aria-describedby': 'chint' });
    const hint = h('div', { class: 'hint', id: 'chint' }, 'Optional if you approve. Required if you deny: say what is wrong, so the engineer knows what to fix.');
    const msg = h('div', { 'aria-live': 'polite' });
    const yes = h('button', { type: 'button', class: 'yes', 'aria-pressed': 'false', onclick: () => pick('approve') }, 'Approve');
    const no = h('button', { type: 'button', class: 'no', 'aria-pressed': 'false', onclick: () => pick('deny') }, 'Deny');
    const submit = h('button', { type: 'button', disabled: true }, 'Cast my vote');
    function pick(c) {
      choice = c;
      yes.setAttribute('aria-pressed', String(c === 'approve'));
      no.setAttribute('aria-pressed', String(c === 'deny'));
      submit.disabled = false;
      submit.className = c === 'approve' ? 'yes' : 'no';
      hint.textContent = c === 'deny' ? 'Required: at least 10 characters. Say what is wrong, so the engineer knows what to fix.' : 'Optional: anything the engineer or the other directors should know.';
    }
    submit.addEventListener('click', async () => {
      msg.replaceChildren();
      const text = comment.value.trim();
      if (choice === 'deny' && text.length < 10) { msg.append(h('p', { class: 'err', role: 'alert' }, 'Please say why you are denying it (at least 10 characters).')); comment.focus(); return; }
      const yesOk = await confirmDialog(choice === 'approve' ? 'Approve this analysis?' : 'Deny this analysis?', 'Your vote cannot be changed afterwards. It is written to the audit log with your name.', choice === 'approve' ? 'Yes, approve' : 'Yes, deny', choice === 'approve' ? 'yes' : 'no');
      if (!yesOk) return;
      submit.disabled = true;
      try {
        const r = await api('POST', '/api/review/' + s.id + '/decision', { choice, comment: text, resultHash: s.provenance.resultHash });
        if (myId === renderId) paintDetail(r.submission, myId);
      } catch (e) {
        msg.replaceChildren(errBox(e));
        submit.disabled = false;
        if (e.code === 'locked' || e.code === 'already_voted' || e.code === 'content_changed') setTimeout(route, 2500);
      }
    });
    return h('section', { class: 'card', id: 'vote' }, h('h2', null, 'Your vote'),
      h('p', null, 'The engine calculated these numbers from the inputs the engineer entered. Approve only if you are satisfied that the inputs are reasonable and the result is sound.'),
      h('div', { class: 'choice' }, yes, no),
      h('div', { class: 'field' }, h('label', { for: 'comment' }, 'Comment'), comment, hint),
      msg, submit);
  }

  function provenanceCard(s, myId) {
    const out = h('div', { 'aria-live': 'polite' });
    const btn = h('button', { type: 'button', class: 'ghost sm', onclick: async () => {
      btn.disabled = true;
      out.replaceChildren(h('p', { class: 'mu' }, 'Running the engine again…'));
      try {
        const { check } = await api('POST', '/api/review/' + s.id + '/verify', {});
        if (myId !== renderId) return;
        let node;
        if (!check.storedIntact) node = h('p', { class: 'err', role: 'alert' }, 'WARNING: the stored result no longer matches its own fingerprint. It has been altered after it was calculated. Do not rely on it, and tell the other directors.');
        else if (check.match && check.sameEngine) node = h('p', { class: 'good' }, 'Checked just now: the same engine, run again on the same input, gives exactly the same result, and the stored copy is untouched.');
        else if (check.match) node = h('p', { class: 'good' }, 'The result is identical, although the engine file has been updated since (version ' + check.engineVersionThen + ' then, ' + check.engineVersionNow + ' now).');
        else if (check.sameEngine) node = h('p', { class: 'err', role: 'alert' }, 'WARNING: the same engine now gives a DIFFERENT result from the same input. Do not rely on this result, and tell the other directors.');
        else node = h('p', { class: 'note' }, 'The engine has been updated (version ' + check.engineVersionThen + ' then, ' + check.engineVersionNow + ' now) and gives a different result today. That can be expected after an upgrade; ask the engineer team what changed.');
        out.replaceChildren(node);
      } catch (e) { out.replaceChildren(errBox(e)); }
      btn.disabled = false;
    } }, 'Re-run the engine to check');
    return h('section', { class: 'card', 'aria-label': 'Where this came from' }, h('h2', null, 'Where this came from'),
      h('dl', { class: 'kv' },
        h('dt', null, 'Sent by'), h('dd', null, s.engineer, ' (identified by their personal phone key, not by what the file says)'),
        h('dt', null, 'Received'), h('dd', null, when(s.receivedAt)),
        h('dt', null, 'Calculated by'), h('dd', null, 'pasel-engine ', s.provenance.engineVersion, ' on the server'),
        h('dt', null, 'Input fingerprint'), h('dd', { class: 'mono' }, s.provenance.inputHash),
        h('dt', null, 'Result fingerprint'), h('dd', { class: 'mono' }, s.provenance.resultHash),
        h('dt', null, 'Engine fingerprint'), h('dd', { class: 'mono' }, s.provenance.engineSha256)),
      h('div', { class: 'row' }, btn,
        h('button', { type: 'button', class: 'ghost sm', onclick: () => download('pasel-submission-' + s.id + '-input.json', s.submission) }, 'Download input'),
        h('button', { type: 'button', class: 'ghost sm', onclick: () => download('pasel-submission-' + s.id + '-result.json', s.result) }, 'Download result')),
      out);
  }

  function paintDetail(s, myId) {
    setTitle(s.title);
    show([
      h('a', { class: 'crumb', href: '#/' }, '← All submissions'),
      h('h1', null, s.title),
      h('p', { class: 'mu' }, [s.county, s.project].filter(Boolean).join(' · ') || 'No county or project given', ' · sent by ', s.engineer, ' · ', when(s.receivedAt), ' · #', s.id),
      bannerFor(s),
      warningsCard(s),
      resultCards(s),
      h('section', { class: 'card', 'aria-label': 'What the engineer entered' }, h('h2', null, 'What the engineer entered'), inputCards(s.submission)),
      provenanceCard(s, myId),
      votesCard(s),
      votePanel(s, myId),
    ]);
    footer();
  }

  async function viewDetail(id, myId) {
    nav('list');
    loading();
    const { submission } = await api('GET', '/api/review/' + id);
    if (myId !== renderId) return;
    paintDetail(submission, myId);
    window.scrollTo(0, 0);
    main.focus({ preventScroll: true });
  }

  /* ------------------------------------------------------------------ audit log */
  const WHAT = {
    'director.login': () => 'signed in', 'director.logout': () => 'signed out',
    'submission.received': (d) => 'a submission arrived: ' + (d.title || ''),
    'decision.cast': (d) => 'voted ' + d.choice,
    'submission.final': (d) => 'decision reached: ' + d.status + ' (' + d.approve + ' approve, ' + d.deny + ' deny, board of ' + d.boardSize + (d.cause === 'board_change' ? ', settled by a board change' : '') + ')',
    'submission.reverified': (d) => 're-ran the engine to check: ' + (d.match && d.storedIntact ? 'identical' : 'DIFFERENT'),
    'director.added': (d) => 'director added: ' + d.name, 'director.removed': (d) => 'director removed: ' + d.name, 'director.rekeyed': (d) => 'new access key issued to ' + d.name,
    'engineer.added': (d) => 'phone key issued to ' + d.name, 'engineer.revoked': (d) => 'phone key revoked for ' + d.name,
  };

  async function viewAudit(myId) {
    nav('audit');
    setTitle('Audit log');
    loading();
    const a = await api('GET', '/api/audit?limit=200');
    if (myId !== renderId) return;
    const ig = a.integrity;
    const banner = ig.ok
      ? h('div', { class: 'good', role: 'status' }, 'Integrity check passed. ', ig.checked.auditLines, ' log lines, ', ig.checked.submissions, ' submissions and ', ig.checked.votes, ' votes were re-checked against each other just now.')
      : h('div', { class: 'err', role: 'alert' }, h('b', null, 'Integrity check FAILED. '), 'The stored data disagrees with the audit log. Do not rely on recent decisions; tell the other directors and the administrator.',
        h('ul', null, ig.problems.slice(0, 15).map((p) => h('li', null, p.message))));
    const rows = a.entries.map((e) => {
      const f = WHAT[e.action];
      let text = e.action;
      try { if (f) text = f(e.detail || {}); } catch (_) { /* keep the action name */ }
      const m = /^submission:(\d+)$/.exec(e.subject);
      return [e.id, when(e.ts), e.actor, m ? h('span', null, text, ' ', h('a', { href: '#/s/' + m[1] }, '(#' + m[1] + ')')) : text, h('span', { class: 'mono' }, short(e.hash))];
    });
    show([
      h('h1', null, 'Audit log'),
      h('p', { class: 'mu' }, 'Every arrival, vote, decision, sign-in and change to the board, newest first. Each line carries the fingerprint of the line before it, so an old line cannot be changed or removed without the check above failing.'),
      banner,
      h('p', { class: 'sm' }, 'Latest line: #', a.head.id, ' · fingerprint ', h('span', { class: 'mono' }, a.head.hash), '. Note it down: that fingerprint must still appear in this log later.'),
      h('div', { class: 'tw' }, h('table', null, h('thead', null, h('tr', null, ['#', 'When', 'Who', 'What', 'Fingerprint'].map((c) => h('th', null, c)))), h('tbody', null, rows.map((r) => h('tr', null, r.map((c) => h('td', null, c))))))),
    ]);
    footer();
  }

  /* ------------------------------------------------------------------ start */
  async function boot() {
    try {
      me = await api('GET', '/api/session');
    } catch (e) {
      show(errBox(e));
      return;
    }
    if (!me.signedIn) { me = null; showSignIn(); return; }
    showChrome(true);
    route();
  }

  $('signout').addEventListener('click', async () => {
    try { await api('POST', '/api/auth/logout', {}); } catch (_) { /* leaving anyway */ }
    me = null;
    location.hash = '#/';
    showSignIn('You are signed out.');
  });
  window.addEventListener('hashchange', route);
  boot();
})();
