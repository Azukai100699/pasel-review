'use strict';
/*
  PASEL calculation engine, version 0.6
  ---------------------------------------------------------------------------
  Pure functions. No dependencies, no screen, no network. The same file runs in
  Node (server), in a browser (website) and in React Native (phone app), so a
  result calculated on a phone can be re-calculated on the website and compared.

  Methods (numbering follows the PASEL equation sheet):
    Stage 1  1 AHP criteria weights   2 SAW   3 TOPSIS
    Stage 2  4 Life-cycle cost (LCCA)  5 Cost-benefit: NPV, BCR, IRR, payback (simple and discounted)
    Stage 3  6 One-at-a-time sensitivity  7 Monte Carlo  9 Schedule risk (v0.5), with weather seasons (v0.6)
    Stage 4  8 County ranking: need score (gap to target or to a brand-new standard, importance-weighted), TOPSIS, priority bands

  Conventions
    - Rates are fractions: 8% is 0.08.
    - Year 0 is not discounted; flows in year t are divided by (1 + r)^t.
    - Costs and benefits are entered as positive amounts.
    - Anything the user can get wrong throws an EngineError with a plain-language
      message and the path of the offending field (for example
      "project.lines[2].amounts[4]") so an import screen can point at the cell.
*/
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.PaselEngine = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {

  const VERSION = '0.6.0';

  /* ------------------------------------------------------------------ errors & checks */
  class EngineError extends Error {
    constructor(code, message, path, details) {
      super(message);
      this.name = 'EngineError';
      this.code = code;
      this.path = path || null;
      if (details !== undefined) this.details = details;
    }
  }
  const fail = (code, msg, path, details) => { throw new EngineError(code, msg, path, details); };
  const need = (cond, code, msg, path) => { if (!cond) fail(code, msg, path); };
  const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
  const zeros = (n) => new Array(n).fill(0);
  const sum = (a) => a.reduce((x, y) => x + y, 0);

  function checkRate(r, path) {
    need(isNum(r) && r >= 0 && r <= 1, 'RATE',
      'The discount rate must be a fraction between 0 and 1. For 8% enter 0.08, not 8.', path);
  }

  /* Standard competition ranking: highest value is rank 1, ties share a rank (1, 2, 2, 4). */
  function rankDesc(v) {
    const idx = v.map((_, i) => i).sort((a, b) => v[b] - v[a] || a - b);
    const rank = new Array(v.length);
    let r = 1;
    for (let k = 0; k < idx.length; k++) {
      if (k > 0 && Math.abs(v[idx[k]] - v[idx[k - 1]]) > 1e-12) r = k + 1;
      rank[idx[k]] = r;
    }
    return { rank, order: idx };
  }

  /* Percentile with linear interpolation between closest ranks (the common "type 7" rule). */
  function percentile(sorted, p) {
    const n = sorted.length;
    if (n === 0) return null;
    if (n === 1) return sorted[0];
    const h = (n - 1) * p, lo = Math.floor(h), hi = Math.ceil(h);
    return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
  }

  /* =============================================================== STAGE 1: MCDA */

  /* ---- 1. AHP ---------------------------------------------------------------------- */
  /* 3 stays 3, 1/3 is shown as "1/3", anything else to two decimals */
  const fmtRatio = (v) => (v >= 1 ? String(+v.toFixed(2)) : `1/${+(1 / v).toFixed(2)}`);
  const RI = { 1: 0, 2: 0, 3: 0.58, 4: 0.90, 5: 1.12, 6: 1.24, 7: 1.32, 8: 1.41, 9: 1.45, 10: 1.49 };
  const CR_LIMIT = 0.10;

  /* Build a full reciprocal matrix from the upper triangle: pairs = [{i, j, value}] with i < j.
     Value means "criterion i is `value` times as important as criterion j" (Saaty 1-9 scale). */
  function reciprocalMatrix(n, pairs) {
    const A = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? 1 : null)));
    for (const p of pairs) {
      need(Number.isInteger(p.i) && Number.isInteger(p.j) && p.i >= 0 && p.j < n && p.i < p.j, 'AHP_PAIR',
        'Each comparison must name two different criteria, with the first listed before the second.', 'pairwise');
      need(isNum(p.value) && p.value > 0, 'AHP_VALUE', 'Each comparison needs a positive number.', `pairwise[${p.i}][${p.j}]`);
      A[p.i][p.j] = p.value;
      A[p.j][p.i] = 1 / p.value;
    }
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
      need(A[i][j] !== null, 'AHP_MISSING', `The comparison between criteria ${i + 1} and ${j + 1} is missing.`, `pairwise[${Math.min(i, j)}][${Math.max(i, j)}]`);
    }
    return A;
  }

  function ahp(matrix, opts) {
    const enforce = !opts || opts.enforce !== false;
    need(Array.isArray(matrix) && matrix.length >= 1, 'AHP_EMPTY', 'The comparison table is empty.', 'pairwise');
    const n = matrix.length;
    need(n <= 10, 'AHP_SIZE', 'AHP supports up to 10 criteria (the consistency table ends at 10).', 'pairwise');
    for (let i = 0; i < n; i++) {
      need(Array.isArray(matrix[i]) && matrix[i].length === n, 'AHP_SQUARE', 'The comparison table must be square: as many columns as rows.', `pairwise[${i}]`);
      for (let j = 0; j < n; j++) {
        const a = matrix[i][j], path = `pairwise[${i}][${j}]`;
        need(isNum(a), 'AHP_VALUE', 'Every comparison must be a number.', path);
        need(a >= 1 / 9 - 1e-9 && a <= 9 + 1e-9, 'AHP_SCALE', 'Comparisons must be between 1/9 and 9 (Saaty scale).', path);
      }
      need(Math.abs(matrix[i][i] - 1) < 1e-9, 'AHP_DIAGONAL', 'A criterion compared with itself must be 1.', `pairwise[${i}][${i}]`);
    }
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      need(Math.abs(matrix[i][j] * matrix[j][i] - 1) < 1e-6, 'AHP_RECIPROCAL',
        `Comparisons ${i + 1} vs ${j + 1} and ${j + 1} vs ${i + 1} must be reciprocals (if one is 3, the other is 1/3).`, `pairwise[${j}][${i}]`);
    }

    /* principal right eigenvector by power iteration (converges for positive matrices) */
    let w = zeros(n).map(() => 1 / n), iterations = 0;
    for (; iterations < 20000; iterations++) {
      const y = matrix.map((row) => sum(row.map((a, j) => a * w[j])));
      const s = sum(y), next = y.map((v) => v / s);
      const delta = Math.max(...next.map((v, i) => Math.abs(v - w[i])));
      w = next;
      if (delta < 1e-15) break;
    }
    const Aw = matrix.map((row) => sum(row.map((a, j) => a * w[j])));
    const lambdaMax = sum(Aw.map((v, i) => v / w[i])) / n;
    let CI = n > 1 ? (lambdaMax - n) / (n - 1) : 0;
    if (CI < 0 && CI > -1e-9) CI = 0;
    const RIn = RI[n];
    const CR = RIn > 0 ? CI / RIn : 0;
    const accepted = CR < CR_LIMIT;

    /* the comparison that disagrees most with the weights the others imply */
    let worst = null;
    if (n > 2) {
      let best = -1;
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
        const dev = Math.abs(Math.log(matrix[i][j] * w[j] / w[i]));
        if (dev > best) { best = dev; worst = { i, j, entered: matrix[i][j], impliedByOthers: w[i] / w[j] }; }
      }
    }
    const result = { method: 'AHP', n, weights: w, lambdaMax, CI, RI: RIn, CR, threshold: CR_LIMIT, accepted, iterations, mostInconsistent: worst };
    if (!accepted && enforce) {
      const nm = (k) => (opts && Array.isArray(opts.names) && opts.names[k] ? `"${opts.names[k]}"` : `criterion ${k + 1}`);
      const where = worst ? ` Look first at ${nm(worst.i)} compared with ${nm(worst.j)}: you entered ${fmtRatio(worst.entered)}, but your other answers imply about ${fmtRatio(worst.impliedByOthers)}.` : '';
      fail('AHP_INCONSISTENT',
        `The comparisons contradict each other (consistency ratio ${CR.toFixed(3)}; it must be below ${CR_LIMIT}).${where}`, 'pairwise', result);
    }
    return result;
  }

  /* ---- shared input check for SAW and TOPSIS ---------------------------------------- */
  function mcdaInput(inp) {
    need(inp && Array.isArray(inp.alternatives) && inp.alternatives.length >= 2, 'MCDA_ALTS', 'Add at least two alternatives to compare.', 'mcda.alternatives');
    need(Array.isArray(inp.criteria) && inp.criteria.length >= 1, 'MCDA_CRIT', 'Add at least one criterion.', 'mcda.criteria');
    const m = inp.alternatives.length, n = inp.criteria.length, warnings = [];
    need(Array.isArray(inp.matrix) && inp.matrix.length === m, 'MCDA_MATRIX', 'The score table needs one row for each alternative.', 'mcda.matrix');
    inp.matrix.forEach((row, i) => {
      need(Array.isArray(row) && row.length === n, 'MCDA_MATRIX', 'Each row of the score table needs one score for each criterion.', `mcda.matrix[${i}]`);
      row.forEach((x, j) => need(isNum(x), 'MCDA_SCORE', `The score for "${inp.alternatives[i]}" on "${inp.criteria[j].name}" is missing or not a number.`, `mcda.matrix[${i}][${j}]`));
    });
    inp.criteria.forEach((c, j) => need(c.type === 'benefit' || c.type === 'cost', 'MCDA_TYPE',
      `Criterion "${c.name}" must be marked "benefit" (higher is better) or "cost" (lower is better).`, `mcda.criteria[${j}].type`));
    need(inp.criteria.every((c) => isNum(c.weight) && c.weight >= 0), 'MCDA_WEIGHT', 'Every criterion needs a weight of zero or more.', 'mcda.criteria');
    let w = inp.criteria.map((c) => c.weight);
    const total = sum(w);
    need(total > 0, 'MCDA_WEIGHT', 'The weights add up to zero.', 'mcda.criteria');
    if (Math.abs(total - 1) > 1e-6) { w = w.map((x) => x / total); warnings.push(`The weights added up to ${+total.toFixed(6)}, so they were scaled to add up to 1.`); }
    return { m, n, w, warnings, x: inp.matrix, criteria: inp.criteria, alternatives: inp.alternatives };
  }

  /* ---- 2. Simple Additive Weighting ------------------------------------------------- */
  function saw(inp) {
    const { m, n, w, warnings, x, criteria, alternatives } = mcdaInput(inp);
    const r = Array.from({ length: m }, () => zeros(n));
    for (let j = 0; j < n; j++) {
      const col = x.map((row) => row[j]), mx = Math.max(...col), mn = Math.min(...col), span = mx - mn;
      if (span === 0) {
        for (let i = 0; i < m; i++) r[i][j] = 1;
        warnings.push(`Every alternative has the same score on "${criteria[j].name}", so it cannot change the ranking.`);
      } else {
        for (let i = 0; i < m; i++) r[i][j] = criteria[j].type === 'benefit' ? (x[i][j] - mn) / span : (mx - x[i][j]) / span;
      }
    }
    const scores = r.map((row) => sum(row.map((v, j) => w[j] * v)));
    const { rank, order } = rankDesc(scores);
    return { method: 'SAW', alternatives, weights: w, normalized: r, scores, ranks: rank, order, warnings };
  }

  /* ---- 3. TOPSIS --------------------------------------------------------------------- */
  function topsis(inp) {
    const { m, n, w, warnings, x, criteria, alternatives } = mcdaInput(inp);
    const r = Array.from({ length: m }, () => zeros(n)), v = Array.from({ length: m }, () => zeros(n));
    for (let j = 0; j < n; j++) {
      const norm = Math.sqrt(sum(x.map((row) => row[j] * row[j])));
      if (norm === 0) warnings.push(`Every alternative scores 0 on "${criteria[j].name}", so it cannot change the ranking.`);
      for (let i = 0; i < m; i++) { r[i][j] = norm === 0 ? 0 : x[i][j] / norm; v[i][j] = w[j] * r[i][j]; }
    }
    const best = zeros(n), worst = zeros(n);
    for (let j = 0; j < n; j++) {
      const col = v.map((row) => row[j]), mx = Math.max(...col), mn = Math.min(...col);
      best[j] = criteria[j].type === 'benefit' ? mx : mn;
      worst[j] = criteria[j].type === 'benefit' ? mn : mx;
    }
    const dPlus = v.map((row) => Math.sqrt(sum(row.map((a, j) => (a - best[j]) ** 2))));
    const dMinus = v.map((row) => Math.sqrt(sum(row.map((a, j) => (a - worst[j]) ** 2))));
    let closeness = dPlus.map((d, i) => (d + dMinus[i] === 0 ? NaN : dMinus[i] / (d + dMinus[i])));
    if (closeness.every(Number.isNaN)) {
      closeness = closeness.map(() => 0.5);
      warnings.push('All alternatives are identical, so none is closer to the ideal than another.');
    }
    const { rank, order } = rankDesc(closeness);
    return { method: 'TOPSIS', alternatives, weights: w, normalized: r, weighted: v, idealBest: best, idealWorst: worst, dPlus, dMinus, closeness, ranks: rank, order, warnings };
  }

  /* ========================================================= STAGE 2: cash-flow project */

  const KINDS = ['capex', 'om', 'energy', 'replacement', 'benefit', 'salvage'];
  const KIND_LABEL = { capex: 'Capital cost', om: 'Operation and maintenance', energy: 'Energy or fuel', replacement: 'Major replacement', benefit: 'Benefit', salvage: 'Salvage value' };

  /* Validates a project and returns a normalised copy (every line gets a full amounts[0..T] array). */
  function normalizeProject(p) {
    need(p && typeof p === 'object', 'PROJECT_MISSING', 'The project data is missing.', 'project');
    const T = p.years;
    need(Number.isInteger(T) && T >= 1 && T <= 100, 'YEARS', 'The project horizon must be a whole number of years from 1 to 100.', 'project.years');
    checkRate(p.rate, 'project.rate');
    need(Array.isArray(p.lines) && p.lines.length > 0, 'LINES', 'Add at least one cost or benefit line.', 'project.lines');
    const drivers = p.drivers || {};
    for (const [k, d] of Object.entries(drivers)) {
      const path = `project.drivers.${k}`;
      need(d && typeof d === 'object', 'DRIVER', `Driver "${k}" is not filled in correctly.`, path);
      if (k !== 'rate') need(isNum(d.base), 'DRIVER_BASE', `Driver "${k}" needs a base value (today's value).`, `${path}.base`);
      if (d.dist) checkDist(d.dist, `${path}.dist`);
    }
    const lines = p.lines.map((ln, i) => {
      const path = `project.lines[${i}]`;
      need(ln && KINDS.includes(ln.kind), 'LINE_KIND', `Line ${i + 1} must be one of: ${KINDS.join(', ')}.`, `${path}.kind`);
      let amounts;
      if (Array.isArray(ln.amounts)) {
        need(ln.amounts.length === T + 1, 'LINE_AMOUNTS', `"${ln.label || 'Line ' + (i + 1)}" needs ${T + 1} amounts, one for each year 0 to ${T}.`, `${path}.amounts`);
        amounts = ln.amounts.slice();
      } else {
        need(isNum(ln.amount), 'LINE_AMOUNTS', `"${ln.label || 'Line ' + (i + 1)}" needs an amount.`, `${path}.amount`);
        need(ln.kind !== 'replacement' || ln.from !== undefined, 'LINE_REPLACEMENT', `Say which year "${ln.label || 'Line ' + (i + 1)}" happens in (use "from", and "to" if it repeats), or list the amount for every year.`, `${path}.from`);
        const from = ln.from !== undefined ? ln.from : ln.kind === 'capex' ? 0 : ln.kind === 'salvage' ? T : 1;
        const to = ln.to !== undefined ? ln.to : ln.kind === 'capex' ? 0 : ln.kind === 'salvage' ? T : T;
        need(Number.isInteger(from) && Number.isInteger(to) && from >= 0 && to <= T && from <= to, 'LINE_RANGE', `The years for "${ln.label || 'Line ' + (i + 1)}" must be whole numbers inside 0 to ${T}.`, path);
        amounts = zeros(T + 1);
        for (let t = from; t <= to; t++) amounts[t] = ln.amount;
      }
      amounts.forEach((a, t) => {
        need(isNum(a), 'LINE_AMOUNTS', `Year ${t} of "${ln.label || 'Line ' + (i + 1)}" is not a number.`, `${path}.amounts[${t}]`);
        need(a >= 0, 'LINE_NEGATIVE', 'Enter costs and benefits as positive amounts. The sign comes from the line type.', `${path}.amounts[${t}]`);
      });
      if (ln.kind === 'capex') for (let t = 1; t <= T; t++) need(amounts[t] === 0, 'CAPEX_YEAR', 'Capital cost belongs in year 0. Use "Major replacement" for later large costs.', `${path}.amounts[${t}]`);
      if (ln.kind === 'salvage') for (let t = 0; t < T; t++) need(amounts[t] === 0, 'SALVAGE_YEAR', `Salvage value belongs in the last year (year ${T}).`, `${path}.amounts[${t}]`);
      if (ln.driver !== undefined && ln.driver !== null && ln.driver !== '') need(Object.prototype.hasOwnProperty.call(drivers, ln.driver) && ln.driver !== 'rate', 'LINE_DRIVER', `"${ln.label || 'Line ' + (i + 1)}" uses the driver "${ln.driver}", which is not defined.`, `${path}.driver`);
      return { id: ln.id || `l${i + 1}`, label: ln.label || KIND_LABEL[ln.kind], kind: ln.kind, driver: ln.driver || null, amounts };
    });
    return { rate: p.rate, years: T, lines, drivers };
  }

  /* Adds up the lines into the series the formulas use. `mult` scales the lines tied to a driver.
     withSalvage = true counts salvage value as money received in the last year (it is then part of B);
     false leaves it out of B. `salv` always holds the salvage total, which life-cycle cost deducts either way. */
  function flowsOf(P, mult, withSalvage) {
    if (withSalvage === undefined) withSalvage = true;
    const T = P.years, B = zeros(T + 1), C = zeros(T + 1), om = zeros(T + 1), en = zeros(T + 1), rep = zeros(T + 1);
    let cap = 0, salv = 0;
    for (const ln of P.lines) {
      const m = ln.driver && mult && mult[ln.driver] !== undefined ? mult[ln.driver] : 1;
      for (let t = 0; t <= T; t++) {
        const v = ln.amounts[t] * m;
        if (v === 0) continue;
        if (ln.kind === 'benefit') B[t] += v;
        else if (ln.kind === 'salvage') { salv += v; if (withSalvage) B[t] += v; }
        else {
          C[t] += v;
          if (ln.kind === 'capex') cap += v; else if (ln.kind === 'om') om[t] += v; else if (ln.kind === 'energy') en[t] += v; else rep[t] += v;
        }
      }
    }
    return { B, C, cap, om, en, rep, salv };
  }

  const npvOf = (rate, flows) => flows.reduce((acc, f, t) => acc + f / Math.pow(1 + rate, t), 0);

  /* ---- 4. Life-cycle cost ------------------------------------------------------------ */
  function lccaFrom(F, rate, T) {
    let omPV = 0, enPV = 0, repPV = 0;
    for (let t = 1; t <= T; t++) {
      const d = Math.pow(1 + rate, t);
      omPV += F.om[t] / d; enPV += F.en[t] / d; repPV += F.rep[t] / d;
    }
    const salvPV = F.salv / Math.pow(1 + rate, T);
    return { lcca: F.cap + omPV + enPV + repPV - salvPV, parts: { capex: F.cap, om: omPV, energy: enPV, replacement: repPV, salvage: salvPV } };
  }
  function lcca(project) {
    const P = normalizeProject(project), F = flowsOf(P);
    const out = lccaFrom(F, P.rate, P.years);
    const table = [];
    for (let t = 0; t <= P.years; t++) {
      const cost = F.om[t] + F.en[t] + F.rep[t] + (t === 0 ? F.cap : 0), sal = t === P.years ? F.salv : 0, f = 1 / Math.pow(1 + P.rate, t);
      table.push({ t, cost, salvage: sal, factor: f, presentValue: (cost - sal) * f });
    }
    return {
      method: 'LCCA', rate: P.rate, years: P.years, lcca: out.lcca, parts: out.parts, table,
      withoutSalvage: F.salv > 0 ? { lcca: out.lcca + out.parts.salvage } : null     /* the same cost if the equipment fetches nothing at the end */
    };
  }

  /* ---- 5. Cost-benefit: NPV, BCR, IRR ----------------------------------------------- */

  /* Brent's method: root of f between a and b, where f(a) and f(b) have opposite signs. */
  function brent(f, a, b, tol) {
    let fa = f(a), fb = f(b);
    if (fa === 0) return a;
    if (fb === 0) return b;
    let c = a, fc = fa, d = b - a, e = d;
    for (let i = 0; i < 200; i++) {
      if ((fb > 0 && fc > 0) || (fb < 0 && fc < 0)) { c = a; fc = fa; d = e = b - a; }
      if (Math.abs(fc) < Math.abs(fb)) { a = b; b = c; c = a; fa = fb; fb = fc; fc = fa; }
      const tol1 = 2 * 2.220446049250313e-16 * Math.abs(b) + 0.5 * tol, xm = 0.5 * (c - b);
      if (Math.abs(xm) <= tol1 || fb === 0) return b;
      if (Math.abs(e) >= tol1 && Math.abs(fa) > Math.abs(fb)) {
        const s = fb / fa; let p, q;
        if (a === c) { p = 2 * xm * s; q = 1 - s; }
        else { const q0 = fa / fc, r = fb / fc; p = s * (2 * xm * q0 * (q0 - r) - (b - a) * (r - 1)); q = (q0 - 1) * (r - 1) * (s - 1); }
        if (p > 0) q = -q;
        p = Math.abs(p);
        if (2 * p < Math.min(3 * xm * q - Math.abs(tol1 * q), Math.abs(e * q))) { e = d; d = p / q; } else { d = xm; e = d; }
      } else { d = xm; e = d; }
      a = b; fa = fb;
      b += Math.abs(d) > tol1 ? d : (xm > 0 ? tol1 : -tol1);
      fb = f(b);
    }
    return b;
  }

  /* IRR: every rate r > -100% at which NPV = 0. Scans from -99% to 100,000% for sign changes, then refines each with Brent. */
  function irr(netFlows) {
    need(Array.isArray(netFlows) && netFlows.length >= 2 && netFlows.every(isNum), 'IRR_INPUT', 'IRR needs a list of yearly net cash flows.', 'flows');
    const hasPos = netFlows.some((f) => f > 0), hasNeg = netFlows.some((f) => f < 0);
    if (!hasPos || !hasNeg) {
      return { irr: null, roots: [], note: hasPos || hasNeg ? 'No IRR exists: the net cash flow never changes sign (money only goes out, or only comes in).' : 'No IRR exists: every net cash flow is zero.' };
    }
    const T = netFlows.length - 1;
    const f = (x) => { const y = 1 / x; let acc = 0; for (let t = T; t >= 0; t--) acc = acc * y + netFlows[t]; return acc; };   /* NPV at rate x - 1, by Horner's rule */
    const roots = [];
    let x0 = 0.01, f0 = f(x0);
    while (x0 < 1001) {
      const x1 = x0 * 1.01, f1 = f(x1);
      if (f0 === 0) roots.push(x0 - 1);
      else if (f0 * f1 < 0) roots.push(brent(f, x0, x1, 1e-14) - 1);
      x0 = x1; f0 = f1;
    }
    const uniq = roots.filter((r, i) => i === 0 || Math.abs(r - roots[i - 1]) > 1e-9);
    if (uniq.length === 0) return { irr: null, roots: [], note: 'No IRR was found between -99% and 100,000%.' };
    if (uniq.length > 1) return { irr: null, roots: uniq, note: 'The cash flows change sign more than once, so there are several IRRs. Use NPV to judge this project.' };
    return { irr: uniq[0], roots: uniq, note: null };
  }

  /* Payback: first moment the running total of net cash flow reaches zero, interpolating in a straight line inside the year.
     rate = null gives simple payback; a rate gives discounted payback. */
  function paybackOf(net, rate) {
    const T = net.length - 1, scale = Math.max(1, ...net.map(Math.abs)), eps = 1e-9 * scale;
    const cum = []; let run = 0, years = null;
    for (let t = 0; t <= T; t++) {
      const v = rate === null ? net[t] : net[t] / Math.pow(1 + rate, t), prev = run;
      run += v; cum.push(run);
      if (years === null && run >= -eps) years = t === 0 ? 0 : (t - 1) + (-prev) / v;
    }
    let note = null;
    if (years === null) note = `The project does not pay back within its ${T} years.`;
    else if (cum.slice(Math.ceil(years)).some((c) => c < -eps)) note = 'The running total falls below zero again later (for example after a major replacement), so the project is paid back only for a time.';
    return { years, cumulative: cum, note };
  }

  /* NPV against the discount rate: where the curve crosses zero is the IRR. `top` is the highest rate drawn;
     the with-salvage and without-salvage curves share one set of rates so they can sit on the same chart. */
  const profileTop = (irrRoots, projectRate) => irrRoots.length ? Math.max(0.1, Math.min(2, 1.4 * Math.max(...irrRoots))) : Math.max(0.3, 2 * projectRate);
  function npvProfile(net, top) {
    const steps = 40, rates = [], npv = [];
    for (let i = 0; i <= steps; i++) { const r = top * i / steps; rates.push(r); npv.push(npvOf(r, net)); }
    return { rates, npv };
  }

  function cbaFrom(F, rate) {
    const T = F.B.length - 1, net = F.B.map((b, t) => b - F.C[t]);
    let pvB = 0, pvC = 0;
    for (let t = 0; t <= T; t++) { const d = Math.pow(1 + rate, t); pvB += F.B[t] / d; pvC += F.C[t] / d; }
    return { net, npv: pvB - pvC, pvBenefits: pvB, pvCosts: pvC, bcr: pvC > 0 ? pvB / pvC : null };
  }
  /* Everything the cost-benefit analysis reports for one reading of the flows (with or without salvage). */
  function cbaScenario(F, P) {
    const c = cbaFrom(F, P.rate), ir = irr(c.net), pb = paybackOf(c.net, null), dpb = paybackOf(c.net, P.rate);
    const table = c.net.map((n, t) => { const f = 1 / Math.pow(1 + P.rate, t); return { t, benefits: F.B[t], costs: F.C[t], net: n, factor: f, presentValue: n * f, cumulativeNet: pb.cumulative[t], cumulativePresentValue: dpb.cumulative[t] }; });
    return {
      npv: c.npv, pvBenefits: c.pvBenefits, pvCosts: c.pvCosts, bcr: c.bcr,
      irr: ir.irr, irrRoots: ir.roots, irrNote: ir.note,
      payback: { years: pb.years, note: pb.note }, discountedPayback: { years: dpb.years, note: dpb.note },
      decision: { npvAccept: c.npv > 0, bcrAccept: c.bcr === null ? null : c.bcr > 1 },
      table
    };
  }
  /* The headline figures count salvage value as money received in the last year. When the project has salvage value,
     `withoutSalvage` holds the same figures with it left out, and `salvage` says how much it is worth. */
  function cba(project) {
    const P = normalizeProject(project), warnings = [];
    const F = flowsOf(P, null, true), withS = cbaScenario(F, P);
    let withoutS = null, salvage = null;
    if (F.salv > 0) {
      withoutS = cbaScenario(flowsOf(P, null, false), P);
      salvage = { amount: F.salv, year: P.years, presentValue: F.salv / Math.pow(1 + P.rate, P.years) };
      warnings.push(`The headline figures count salvage value as money received in year ${P.years}. "withoutSalvage" gives the same figures with it left out.`);
      /* Salvage value is never negative, so it can only turn a failing project into a passing one, never the reverse. */
      if (withS.decision.npvAccept && !withoutS.decision.npvAccept) warnings.push('The NPV decision depends on salvage value: the project passes with it and fails without it.');
      if (withS.decision.bcrAccept && withoutS.decision.bcrAccept === false) warnings.push('The BCR decision depends on salvage value: the project passes with it and fails without it.');
    }
    if (withS.bcr === null) warnings.push('BCR is not defined because the present value of costs is zero.');
    const top = profileTop(withS.irrRoots.concat(withoutS ? withoutS.irrRoots : []), P.rate);
    withS.profile = npvProfile(withS.table.map((x) => x.net), top);
    if (withoutS) withoutS.profile = npvProfile(withoutS.table.map((x) => x.net), top);
    return Object.assign({ method: 'CBA', rate: P.rate, years: P.years }, withS, { salvage, withoutSalvage: withoutS, warnings });
  }

  /* One number from a project, for sensitivity and Monte Carlo. `rate` overrides the project's rate. */
  function metricOf(P, output, mult, rate, withSalvage) {
    const F = flowsOf(P, mult, withSalvage);
    if (output === 'lcca') { const l = lccaFrom(F, rate, P.years).lcca; return withSalvage === false ? l + F.salv / Math.pow(1 + rate, P.years) : l; }
    const c = cbaFrom(F, rate);
    if (output === 'npv') return c.npv;
    if (output === 'bcr') return c.bcr;
    if (output === 'payback') return paybackOf(c.net, null).years;
    if (output === 'dpayback') return paybackOf(c.net, rate).years;
    return irr(c.net).irr;
  }
  const OUTPUTS = ['npv', 'bcr', 'irr', 'lcca', 'payback', 'dpayback'];
  const checkOutput = (o) => need(OUTPUTS.includes(o), 'OUTPUT', `The result to analyse must be one of: ${OUTPUTS.join(', ')}.`, 'output');

  /* ===================================================== STAGE 3: risk and uncertainty */

  /* ---- 6. One-at-a-time sensitivity -------------------------------------------------- */
  function oat(project, opts) {
    const o = Object.assign({ output: 'npv', delta: 0.2 }, opts || {});
    checkOutput(o.output);
    need(isNum(o.delta) && o.delta > 0 && o.delta < 1, 'DELTA', 'The size of the change must be between 0 and 1 (0.2 means plus and minus 20%).', 'delta');
    const P = normalizeProject(project);
    const main = oatCore(P, o, true);
    /* With salvage value in the project, the whole analysis is repeated with it left out. */
    main.withoutSalvage = null;
    if (flowsOf(P).salv > 0) {
      try { main.withoutSalvage = oatCore(P, o, false); }
      catch (e) { if (!(e instanceof EngineError)) throw e; main.warnings.push(`Without salvage value: ${e.message}`); }
    }
    return main;
  }
  function oatCore(P, o, withSalvage) {
    const warnings = [];
    const keys = Object.keys(P.drivers).filter((k) => k !== 'rate').concat('rate');
    if (keys.length === 1) warnings.push('No drivers are defined, so only the discount rate was tested. Tie cost and benefit lines to drivers to see what really moves the result.');
    const y0 = metricOf(P, o.output, {}, P.rate, withSalvage);
    need(y0 !== null, 'OAT_BASE', `The ${o.output.toUpperCase()} cannot be calculated for the base case, so sensitivity cannot be measured.`, 'output');
    const baseZero = Math.abs(y0) < 1e-9;
    if (baseZero) warnings.push('The base result is zero, so elasticity is not defined. The ranking uses the size of the swing instead.');
    const rows = keys.map((k) => {
      const run = (s) => k === 'rate' ? metricOf(P, o.output, {}, P.rate * (1 + s), withSalvage) : metricOf(P, o.output, { [k]: 1 + s }, P.rate, withSalvage);
      const lo = run(-o.delta), hi = run(+o.delta);
      const label = k === 'rate' ? 'Discount rate' : (P.drivers[k].label || k);
      const baseValue = k === 'rate' ? P.rate : P.drivers[k].base;
      if (lo === null || hi === null) return { key: k, label, baseValue, low: null, high: null, swing: null, elasticity: null, note: 'The result could not be calculated at one end of the range.' };
      const el = baseZero || (k === 'rate' && P.rate === 0) ? null : ((hi - lo) / y0) / (2 * o.delta);   /* (ΔY/Y) / (ΔX/X), measured across the whole ± range */
      return { key: k, label, baseValue, low: { value: baseValue * (1 - o.delta), result: lo }, high: { value: baseValue * (1 + o.delta), result: hi }, swing: Math.abs(hi - lo), elasticity: el, note: null };
    });
    rows.sort((a, b) => {
      if (a.swing === null) return 1; if (b.swing === null) return -1;
      if (!baseZero && a.elasticity !== null && b.elasticity !== null) return Math.abs(b.elasticity) - Math.abs(a.elasticity);
      return b.swing - a.swing;
    });
    return { method: 'OAT', output: o.output, delta: o.delta, base: y0, rows, warnings };
  }

  /* ---- 7. Monte Carlo ----------------------------------------------------------------- */

  /* Seeded generator (mulberry32): the same seed always gives the same numbers. */
  function makeRng(seed) {
    let a = (seed >>> 0) || 1;
    const uniform = () => {
      a = (a + 0x6D2B79F5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    let spare = null;
    const normal = () => {                                   /* Box-Muller, keeps the spare so the stream stays deterministic */
      if (spare !== null) { const s = spare; spare = null; return s; }
      let u = 0; while (u === 0) u = uniform();
      const v = uniform(), r = Math.sqrt(-2 * Math.log(u)), th = 2 * Math.PI * v;
      spare = r * Math.sin(th);
      return r * Math.cos(th);
    };
    const gamma = function gamma(k) {                                   /* Marsaglia-Tsang; shapes below 1 use gamma(k + 1) * U^(1/k) */
      if (k < 1) return gamma(k + 1) * Math.pow(uniform(), 1 / k);
      const d = k - 1 / 3, c = 1 / Math.sqrt(9 * d);
      for (;;) {
        let x, v;
        do { x = normal(); v = 1 + c * x; } while (v <= 0);
        v = v * v * v;
        const u = uniform();
        if (u < 1 - 0.0331 * x * x * x * x) return d * v;
        if (Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
      }
    };
    return { uniform, normal, gamma };
  }

  function checkDist(d, path) {
    need(d && typeof d === 'object', 'DIST', 'The distribution is not filled in.', path);
    if (d.type === 'triangular' || d.type === 'pert') {
      need(isNum(d.min) && isNum(d.mode) && isNum(d.max), 'DIST', 'Give a minimum, a most likely value and a maximum.', path);
      need(d.min <= d.mode && d.mode <= d.max && d.min < d.max, 'DIST', 'The values must go minimum ≤ most likely ≤ maximum, and the minimum must be below the maximum.', path);
    } else if (d.type === 'normal' || d.type === 'lognormal') {
      need(isNum(d.mean) && isNum(d.sd) && d.sd >= 0, 'DIST', 'Give an average and a spread (standard deviation, zero or more).', path);
      if (d.type === 'lognormal') need(d.mean > 0, 'DIST', 'A lognormal distribution needs an average above zero.', path);
    } else fail('DIST', 'The distribution type must be triangular, pert, normal or lognormal.', `${path}.type`);
  }

  /* PERT mean and spread exactly as written on the equation sheet. */
  const pertSummary = (a, m, b) => ({ mean: (a + 4 * m + b) / 6, sd: (b - a) / 6 });

  function sampler(d, R) {
    if (d.type === 'triangular') {
      const { min: a, mode: m, max: b } = d, fc = (m - a) / (b - a);
      return () => { const u = R.uniform(); return u < fc ? a + Math.sqrt(u * (b - a) * (m - a)) : b - Math.sqrt((1 - u) * (b - a) * (b - m)); };
    }
    if (d.type === 'pert') {
      /* A Beta curve stretched over [a, b] whose mean is (a + 4m + b) / 6 and whose spread is (b - a) / 6, the two
         numbers on the equation sheet. A mean x and a variance v on the unit interval fix a Beta(alpha, beta) with
         alpha + beta = x(1 - x) / v - 1. Here v = 1/36, and x(1 - x) is at least 5/36, so this always exists. */
      const { min: a, mode: m, max: b } = d, x = ((a + 4 * m + b) / 6 - a) / (b - a), k = 36 * x * (1 - x) - 1, al = x * k, be = (1 - x) * k;
      return () => { const g1 = R.gamma(al), g2 = R.gamma(be), t = g1 + g2; return a + (b - a) * (t > 0 ? g1 / t : x); };
    }
    if (d.type === 'normal') return () => d.mean + d.sd * R.normal();
    const s2 = Math.log(1 + (d.sd * d.sd) / (d.mean * d.mean)), mu = Math.log(d.mean) - s2 / 2, s = Math.sqrt(s2);   /* lognormal with the given mean and sd */
    return () => Math.exp(mu + s * R.normal());
  }

  function monteCarlo(project, opts) {
    const o = Object.assign({ output: 'npv', n: 5000, seed: 12345, bins: 20 }, opts || {});
    checkOutput(o.output);
    need(Number.isInteger(o.n) && o.n >= 100 && o.n <= 200000, 'MC_N', 'The number of simulation runs must be a whole number from 100 to 200,000.', 'n');
    need(Number.isInteger(o.seed), 'MC_SEED', 'The random seed must be a whole number.', 'seed');
    const P = normalizeProject(project), R = makeRng(o.seed), warnings = [];
    const active = Object.entries(P.drivers).filter(([, d]) => d.dist).map(([k, d]) => {
      if (k !== 'rate') need(d.base !== 0, 'DRIVER_BASE', `Driver "${k}" has a base value of 0, so it cannot be varied. Use a nonzero base.`, `project.drivers.${k}.base`);
      return { key: k, label: k === 'rate' ? 'Discount rate' : (d.label || k), base: k === 'rate' ? P.rate : d.base, draw: sampler(d.dist, R), clamped: 0 };
    });
    if (active.length === 0) fail('MC_NO_DIST', 'No uncertain inputs are defined. Give at least one driver a distribution (minimum, most likely, maximum) to run a simulation.', 'project.drivers');
    const hasSalv = flowsOf(P).salv > 0, ys = [], ys2 = []; let skipped = 0, skipped2 = 0;
    for (let k = 0; k < o.n; k++) {
      const mult = {}; let rate = P.rate;
      for (const a of active) {
        let v = a.draw();
        if (a.key === 'rate') { const c = Math.min(1, Math.max(0, v)); if (c !== v) a.clamped++; rate = c; }
        else { if (v < 0) { v = 0; a.clamped++; } mult[a.key] = v / a.base; }
      }
      const y = metricOf(P, o.output, mult, rate, true);
      if (y === null) skipped++; else ys.push(y);
      if (hasSalv) {                                           /* the same draws, with salvage value left out */
        const y2 = metricOf(P, o.output, mult, rate, false);
        if (y2 === null) skipped2++; else ys2.push(y2);
      }
    }
    need(ys.length > 0, 'MC_EMPTY', `The ${o.output.toUpperCase()} could not be calculated in any run.`, 'output');
    const isPay = o.output === 'payback' || o.output === 'dpayback';
    const skipNote = (n, who) => n ? `${who}${isPay ? `${n} of ${o.n} runs never paid back within the project's life and were left out of the statistics. Read "probabilityOfPayback" with them.` : `${n} of ${o.n} runs had no ${o.output.toUpperCase()} (for example no IRR exists) and were left out of the statistics.`}` : null;
    if (skipped) warnings.push(skipNote(skipped, ''));
    for (const a of active) if (a.clamped) warnings.push(`"${a.label}" was drawn below its allowed range in ${a.clamped} runs and set to the limit. Check its minimum or spread.`);
    const stats = (v) => {
      const sorted = v.slice().sort((a, b) => a - b), N = v.length, mean = sum(v) / N;
      const sd = N > 1 ? Math.sqrt(sum(v.map((y) => (y - mean) ** 2)) / (N - 1)) : 0;
      const lo = sorted[0], hi = sorted[N - 1], width = (hi - lo) / o.bins || 1, counts = zeros(o.bins);
      for (const y of v) counts[Math.min(o.bins - 1, Math.floor((y - lo) / width))]++;
      const pProfit = o.output === 'npv' ? v.filter((y) => y > 0).length / N : null;
      return {
        runs: N, mean, sd, min: lo, max: hi,
        p10: percentile(sorted, 0.10), p50: percentile(sorted, 0.50), p90: percentile(sorted, 0.90),
        probabilityOfPayback: isPay ? N / o.n : null,
        probabilityOfProfit: pProfit, probabilityStdError: pProfit === null ? null : Math.sqrt(pProfit * (1 - pProfit) / N),
        histogram: { from: lo, to: hi, binWidth: (hi - lo) / o.bins, counts }
      };
    };
    let withoutS = null;
    if (hasSalv) {
      if (ys2.length > 0) { withoutS = stats(ys2); const w = skipNote(skipped2, 'Without salvage value: '); if (w) warnings.push(w); }
      else warnings.push(`Without salvage value, the ${o.output.toUpperCase()} could not be calculated in any run.`);
    }
    return Object.assign({ method: 'MonteCarlo', output: o.output, seed: o.seed }, stats(ys), { withoutSalvage: withoutS, uncertainInputs: active.map((a) => a.label), warnings });
  }

  /* ============================================================ STAGE 3: schedule risk (v0.5) */

  /* Will it finish on time? Activities have durations (a fixed number, or a minimum / most likely / maximum), and each
     can wait for others to finish first (finish-to-start). Every run draws a duration for every activity, works out
     when each can start and finish, and takes the latest finish as the project's finish time.
       planned finish   the finish time when every activity takes its most likely duration (the mean for a normal or
                        lognormal duration). It is what a plain plan says, and the simulation shows how often it holds.
       criticality      the share of runs in which an activity has no slack: any delay to it delays the whole project.
       correlation      how strongly an activity's own duration moves with the project's finish across the runs.
     Durations are independent of one another. The unit (days, weeks, months) is only a label: use one unit throughout.
     The random draws are taken activity by activity in the order listed, so the same seed gives the same result. */

  const SCHED_MAX_ACTIVITIES = 200;

  /* ---- weather seasons (v0.6) ------------------------------------------------------------------------------------
     Add a "calendar" to the schedule and the engine knows what month each activity happens in.
       calendar.start      the date the project starts, "2027-01-15". Day 0 begins at the start of that date.
       calendar.profiles   named work-rates by month, for example { earthworks: [1, 1, .9, .7, .5, .3, .25, .25, .25, .4, .7, .95] }.
                           Twelve numbers, January to December: 1 = a full day's work gets done, 0.5 = half, 0 = nothing.
       calendar.seasonShift  how many days later the seasons arrive than usual (negative = earlier), a number or a
                           minimum / most likely / maximum. 0 is the usual calendar.
       calendar.wetness    how wet the year is, a number or a minimum / most likely / maximum. It multiplies the work lost
                           to the weather: 1 is a normal year, 1.3 loses 30% more work, 0.7 loses 30% less, 0 loses none.
       activity.weather    the name of the profile an activity follows. An activity without one works at full rate.
     An activity's duration is then the days of work it needs at full rate. The engine works out how many calendar days
     that takes from the day it can start, month by month. Every run draws the seasonShift and the wetness once, and every
     activity in that run feels them: a late, wet year hurts the whole project, which independent durations cannot show.
     Results gain finish dates, the days the weather adds (the same run's finish minus its finish with no weather), and
     how strongly rain timing and wetness move the finish. Without a calendar nothing here applies and results are unchanged.
     A finish "date" is the last day of work: ten days starting 2027-01-01 finish on 2027-01-10. */

  const DAY_MS = 86400000, CAL_SHIFT_MAX = 120, CAL_WET_MAX = 5, CAL_PRE_MONTHS = 8, CAL_POST_MONTHS = 360, CAL_MAX_PROFILES = 50;

  function parseIsoDate(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
    const y = +s.slice(0, 4), m = +s.slice(5, 7), d = +s.slice(8, 10);
    if (y < 1990 || y > 2100) return null;
    const ms = Date.UTC(y, m - 1, d), t = new Date(ms);
    return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? ms : null;
  }
  const isoOf = (ms) => new Date(ms).toISOString().slice(0, 10);
  const distPlan = (d) => (d.type === 'pert' || d.type === 'triangular') ? d.mode : d.mean;

  function parseCalendar(c, unit) {
    need(c && typeof c === 'object' && !Array.isArray(c), 'CAL_START', 'The calendar must hold a start date, for example { "start": "2027-01-15" }.', 'schedule.calendar');
    need(unit === 'days', 'CAL_UNIT', 'A calendar counts in days, so the time unit must be "days".', 'schedule.unit');
    const startMs = parseIsoDate(c.start);
    need(startMs !== null, 'CAL_START', 'The start date must be a real date written year-month-day, for example 2027-01-15.', 'schedule.calendar.start');
    const profiles = new Map();
    if (c.profiles !== undefined && c.profiles !== null) {
      need(typeof c.profiles === 'object' && !Array.isArray(c.profiles), 'CAL_PROFILES', 'The season profiles must be a list of named profiles, each with 12 monthly work-rates.', 'schedule.calendar.profiles');
      const names = Object.keys(c.profiles);
      need(names.length <= CAL_MAX_PROFILES, 'CAL_PROFILES', `A calendar can have at most ${CAL_MAX_PROFILES} profiles.`, 'schedule.calendar.profiles');
      for (const name of names) {
        const path = `schedule.calendar.profiles.${name}`, r = c.profiles[name];
        need(name.trim() !== '' && name.length <= 40, 'CAL_PROFILES', 'A profile name must be 1 to 40 characters long.', path);
        need(Array.isArray(r) && r.length === 12, 'CAL_PROFILES', `The profile "${name}" needs exactly 12 numbers, one for each month from January to December.`, path);
        r.forEach((x, k) => need(isNum(x) && x >= 0 && x <= 1, 'CAL_PROFILES', `In the profile "${name}", month ${k + 1} must be a work-rate from 0 (no work gets done) to 1 (a full day's work).`, `${path}[${k}]`));
        need(r.some((x) => x > 0), 'CAL_PROFILES', `The profile "${name}" never allows any work. At least one month needs a work-rate above zero.`, path);
        profiles.set(name, r.slice());
      }
    }
    const weatherDraw = (v, path, lo, hi, dflt, code, what) => {
      if (v === undefined || v === null) return { planned: dflt, dist: null };
      if (isNum(v)) { need(v >= lo && v <= hi, code, `${what} must be between ${lo} and ${hi}.`, path); return { planned: v, dist: null }; }
      checkDist(v, path);
      const pl = distPlan(v);
      need(pl >= lo && pl <= hi, code, `The most likely (or average) value of ${what.charAt(0).toLowerCase()}${what.slice(1)} must be between ${lo} and ${hi}.`, path);
      return { planned: pl, dist: v };
    };
    const shift = weatherDraw(c.seasonShift, 'schedule.calendar.seasonShift', -CAL_SHIFT_MAX, CAL_SHIFT_MAX, 0, 'CAL_SHIFT', 'The season shift (days later than usual, negative for earlier)');
    const wet = weatherDraw(c.wetness, 'schedule.calendar.wetness', 0, CAL_WET_MAX, 1, 'CAL_WETNESS', 'The wetness of the year (1 is normal)');

    /* First day of every calendar month from a few before the start to thirty years after, as days from the start date. */
    const d0 = new Date(startMs), y0 = d0.getUTCFullYear(), m0 = d0.getUTCMonth(), B = [], MI = [];
    for (let j = -CAL_PRE_MONTHS; j <= CAL_POST_MONTHS; j++) { B.push((Date.UTC(y0, m0 + j, 1) - startMs) / DAY_MS); MI.push(((m0 + j) % 12 + 12) % 12); }
    const locate = (u) => { let lo = 0, hi = B.length - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (B[mid] <= u) lo = mid; else hi = mid - 1; } return lo; };
    const stall = { count: 0 };
    /* The day work finishes when it needs `work` days at full rate and starts on day t0. The seasons run `s` days late;
       in a month the rate is the profile's, or 1 - w * (1 - rate) in a year of wetness w (never below 0). */
    const advance = (t0, work, rates, s, w) => {
      if (!(work > 0)) return t0;
      let u = t0 - s, k = locate(u), rem = work;
      for (;;) {
        if (k + 1 >= B.length) { stall.count++; return B[B.length - 1] + s; }
        const base = rates[MI[k]], r = w === 1 ? base : Math.max(0, 1 - w * (1 - base)), cap = r * (B[k + 1] - u);
        if (cap >= rem) return u + rem / r + s;
        rem -= cap; u = B[k + 1]; k++;
      }
    };
    /* the work-rate in force just after time t (the rate of the month t falls in, so a month's first moment belongs to that month) */
    const rateAt = (t, rates, s, w) => { const base = rates[MI[locate(t - s)]]; return w === 1 ? base : Math.max(0, 1 - w * (1 - base)); };
    return { startMs, profiles, shift, wet, advance, rateAt, stall };
  }

  function schedule(inp, opts) {
    const o = Object.assign({ n: 5000, seed: 12345, bins: 20 }, opts || {});
    need(inp && typeof inp === 'object', 'SCHEDULE_MISSING', 'The schedule data is missing.', 'schedule');
    need(Number.isInteger(o.n) && o.n >= 100 && o.n <= 200000, 'SCHED_N', 'The number of simulation runs must be a whole number from 100 to 200,000.', 'n');
    need(Number.isInteger(o.seed), 'SCHED_SEED', 'The random seed must be a whole number.', 'seed');
    need(Number.isInteger(o.bins) && o.bins >= 2 && o.bins <= 200, 'SCHED_BINS', 'The number of histogram bars must be a whole number from 2 to 200.', 'bins');
    const unit = inp.unit === undefined ? 'days' : inp.unit;
    need(typeof unit === 'string' && unit.trim() !== '' && unit.length <= 20, 'SCHED_UNIT', 'The time unit must be a short word such as days, weeks or months.', 'schedule.unit');
    need(Array.isArray(inp.activities) && inp.activities.length >= 1, 'ACT_LIST', 'List at least one activity.', 'schedule.activities');
    need(inp.activities.length <= SCHED_MAX_ACTIVITIES, 'ACT_LIST', `A schedule can have at most ${SCHED_MAX_ACTIVITIES} activities.`, 'schedule.activities');
    if (inp.target !== undefined && inp.target !== null) need(isNum(inp.target) && inp.target > 0, 'SCHED_TARGET', `The target finish time must be a number above zero, in ${unit} from the start.`, 'schedule.target');
    if (inp.delayCostPerUnit !== undefined && inp.delayCostPerUnit !== null) need(isNum(inp.delayCostPerUnit) && inp.delayCostPerUnit >= 0, 'SCHED_DELAY_COST', `The cost of each ${unit.replace(/s$/, '')} of delay must be a number, zero or more.`, 'schedule.delayCostPerUnit');
    const cal = inp.calendar === undefined || inp.calendar === null ? null : parseCalendar(inp.calendar, unit);
    let targetDays = null, targetDate = null;
    if (inp.targetDate !== undefined && inp.targetDate !== null) {
      need(cal !== null, 'CAL_TARGET', 'A target date needs a calendar with a start date.', 'schedule.targetDate');
      need(inp.target === undefined || inp.target === null, 'CAL_TARGET', 'Give the target as a date or as days from the start, not both.', 'schedule.targetDate');
      const tm = parseIsoDate(inp.targetDate);
      need(tm !== null && tm >= cal.startMs, 'CAL_TARGET', 'The target date must be a real date written year-month-day, on or after the start date.', 'schedule.targetDate');
      targetDate = inp.targetDate; targetDays = (tm - cal.startMs) / DAY_MS + 1;      /* finishing by the target date means the last day of work is on or before it */
    }
    const target = isNum(inp.target) ? inp.target : targetDays, perUnit = isNum(inp.delayCostPerUnit) ? inp.delayCostPerUnit : null;

    /* ---- activities ---- */
    const index = new Map();
    inp.activities.forEach((a, i) => {
      const path = `schedule.activities[${i}]`;
      need(a && typeof a === 'object', 'ACT_ID', `Activity ${i + 1} is not filled in.`, path);
      need(typeof a.id === 'string' && a.id.trim() !== '', 'ACT_ID', `Activity ${i + 1} needs an id (a short unique name such as "A" or "Procurement").`, `${path}.id`);
      need(!index.has(a.id), 'ACT_ID', `Two activities share the id "${a.id}". Each id must be different.`, `${path}.id`);
      index.set(a.id, i);
    });
    const acts = inp.activities.map((a, i) => {
      const path = `schedule.activities[${i}]`, label = a.name === undefined || a.name === '' ? a.id : String(a.name);
      let dur;
      if (isNum(a.duration)) {
        need(a.duration >= 0, 'ACT_DURATION', `The duration of "${label}" cannot be negative.`, `${path}.duration`);
        dur = { fixed: a.duration };
      } else {
        need(a.duration && typeof a.duration === 'object', 'ACT_DURATION', `Give "${label}" a duration: a number, or a minimum, most likely and maximum.`, `${path}.duration`);
        checkDist(a.duration, `${path}.duration`);
        const d = a.duration;
        if (d.type === 'triangular' || d.type === 'pert') need(d.min >= 0, 'ACT_DURATION', `The minimum duration of "${label}" cannot be negative.`, `${path}.duration.min`);
        dur = { dist: d };
      }
      const raw = a.after === undefined || a.after === null ? [] : a.after;
      need(Array.isArray(raw), 'ACT_AFTER', `"after" for "${label}" must be a list of the ids it waits for.`, `${path}.after`);
      const preds = [];
      raw.forEach((p, k) => {
        need(typeof p === 'string' && index.has(p), 'ACT_AFTER', `"${label}" waits for "${p}", which is not in the list of activities.`, `${path}.after[${k}]`);
        need(p !== a.id, 'ACT_AFTER', `"${label}" cannot wait for itself.`, `${path}.after[${k}]`);
        const pi = index.get(p);
        if (!preds.includes(pi)) preds.push(pi);
      });
      let weather = null;
      if (a.weather !== undefined && a.weather !== null) {
        if (cal === null) fail('CAL_WEATHER', `"${label}" is marked weather-sensitive, but the schedule has no calendar. Add a calendar with a start date and season profiles.`, `${path}.weather`);
        if (typeof a.weather !== 'string' || !cal.profiles.has(a.weather)) fail('CAL_WEATHER', `"${label}" follows the weather profile "${a.weather}", which is not in the calendar. Profiles defined: ${cal.profiles.size ? [...cal.profiles.keys()].join(', ') : 'none'}.`, `${path}.weather`);
        weather = a.weather;
      }
      return { id: a.id, name: label, dur, preds, weather };
    });
    const N = acts.length, succs = acts.map(() => []);
    acts.forEach((a, i) => a.preds.forEach((p) => succs[p].push(i)));

    /* ---- order the activities so each comes after everything it waits for; a circle of waiting is an error ---- */
    const indeg = acts.map((a) => a.preds.length), order = [], queue = [];
    indeg.forEach((d, i) => { if (d === 0) queue.push(i); });
    for (let h = 0; h < queue.length; h++) {
      const i = queue[h]; order.push(i);
      for (const j of succs[i]) if (--indeg[j] === 0) queue.push(j);
    }
    if (order.length < N) {
      const stuck = new Set(); indeg.forEach((d, i) => { if (d > 0) stuck.add(i); });
      let cur = stuck.values().next().value; const seen = [];      /* every activity left over waits for another one that is also left over: follow that chain until it comes back round */
      while (!seen.includes(cur)) { seen.push(cur); cur = acts[cur].preds.find((p) => stuck.has(p)); }
      const loop = seen.slice(seen.indexOf(cur)), q = (i) => `"${acts[i].name}"`;
      const chain = loop.map((c, k) => `${k === 0 ? q(c) + ' ' : 'which '}waits for ${q(loop[(k + 1) % loop.length])}`).join(', ');
      fail('ACT_CYCLE', `These activities wait for each other in a circle: ${chain}. Remove one of these dependencies.`, `schedule.activities[${loop[0]}].after`);
    }

    /* ---- one pass forward (earliest times), one backward (latest times); slack is the difference ---- */
    const dArr = new Array(N), ES = new Array(N), EF = new Array(N), LF = new Array(N), slack = new Array(N);
    const passes = () => {
      let fin = 0;
      for (const i of order) {
        let es = 0; for (const p of acts[i].preds) if (EF[p] > es) es = EF[p];
        ES[i] = es; EF[i] = es + dArr[i]; if (EF[i] > fin) fin = EF[i];
      }
      for (let k = N - 1; k >= 0; k--) {
        const i = order[k]; let lf = fin; for (const s of succs[i]) { const ls = LF[s] - dArr[s]; if (ls < lf) lf = ls; }
        LF[i] = lf;
      }
      for (let i = 0; i < N; i++) slack[i] = LF[i] - dArr[i] - ES[i];
      return fin;
    };
    const plannedOf = (a) => a.dur.fixed !== undefined ? a.dur.fixed : (a.dur.dist.type === 'pert' || a.dur.dist.type === 'triangular' ? a.dur.dist.mode : a.dur.dist.mean);
    acts.forEach((a, i) => { dArr[i] = plannedOf(a); });
    /* With a calendar an activity's elapsed time depends on the month it starts in, so there is no single backward pass.
       Instead each run traces back from the activity that finishes last: whatever it waited on, and so on, is critical,
       unless the wait ended in a month with no work-rate (see trace). */
    const hasWx = cal !== null && acts.some((a) => a.weather !== null);
    const rates = acts.map((a) => (cal !== null && a.weather !== null) ? cal.profiles.get(a.weather) : null);
    const ES0 = new Array(N), EF0 = new Array(N), crit = new Array(N).fill(false);
    const fwd = (E_S, E_F, wx, s, w) => {
      let fin = 0;
      for (const i of order) {
        let es = 0; for (const p of acts[i].preds) if (E_F[p] > es) es = E_F[p];
        E_S[i] = es; E_F[i] = (wx && rates[i] !== null) ? cal.advance(es, dArr[i], rates[i], s, w) : es + dArr[i];
        if (E_F[i] > fin) fin = E_F[i];
      }
      return fin;
    };
    const trace = (fin, s, w) => {
      crit.fill(false); const tolC = 1e-9 * Math.max(1, fin), stack = [];
      for (let i = 0; i < N; i++) if (EF[i] >= fin - tolC) { crit[i] = true; stack.push(i); }
      while (stack.length) {
        const i = stack.pop();
        /* A delay to a predecessor only delays this activity if it can make progress the moment it starts. An activity that
           starts in a month with no work-rate idles until work is possible, so a short delay before it changes nothing. */
        const moves = rates[i] === null || !(dArr[i] > 0) || cal.rateAt(ES[i] + tolC, rates[i], s, w) > 0;
        if (moves) for (const p of acts[i].preds) if (!crit[p] && EF[p] >= ES[i] - tolC) { crit[p] = true; stack.push(p); }
      }
    };
    let plannedFinish, tol, plan, criticalPath, plannedNoWeather = null;
    if (cal === null) {
      plannedFinish = passes(); tol = 1e-9 * Math.max(1, plannedFinish);
      plan = acts.map((a, i) => ({ planned: dArr[i], start: ES[i], finish: EF[i], critical: slack[i] <= tol }));
    } else {
      plannedFinish = fwd(ES, EF, true, cal.shift.planned, cal.wet.planned); tol = 1e-9 * Math.max(1, plannedFinish);
      trace(plannedFinish, cal.shift.planned, cal.wet.planned);
      plan = acts.map((a, i) => ({ planned: dArr[i], start: ES[i], finish: EF[i], critical: crit[i] }));
      if (hasWx) plannedNoWeather = fwd(ES0, EF0, false, 0, 1);
    }
    criticalPath = order.filter((i) => plan[i].critical).map((i) => acts[i].id);

    /* ---- the simulation ---- */
    const R = makeRng(o.seed), warnings = [];
    const draws = acts.map((a) => a.dur.dist ? sampler(a.dur.dist, R) : null);
    const uncertain = acts.map((a) => !!a.dur.dist);
    const shiftDraw = hasWx && cal.shift.dist ? sampler(cal.shift.dist, R) : null, wetDraw = hasWx && cal.wet.dist ? sampler(cal.wet.dist, R) : null;
    if (cal !== null && cal.profiles.size > 0 && !hasWx) warnings.push('The calendar has season profiles, but no activity is marked weather-sensitive, so the seasons have no effect. Give an activity a "weather" profile.');
    if (!uncertain.some(Boolean) && !shiftDraw && !wetDraw) warnings.push('Every duration is a fixed number, so there is no uncertainty: the finish time is the same in every run. Give at least one activity a minimum, most likely and maximum.');
    const clamped = zeros(N), critCount = zeros(N);
    const sumD = zeros(N), sumDF = zeros(N), sumDD = zeros(N);   /* per activity: sums of (d - planned), (d - planned)(f - plannedFinish), (d - planned)^2; shifted so nothing large cancels */
    const finish = new Array(o.n), noWx = hasWx ? new Array(o.n) : null, impact = hasWx ? new Array(o.n) : null; let sf = 0, sff = 0;
    let shiftClamped = 0, wetClamped = 0, sS = 0, sSS = 0, sSF = 0, sW = 0, sWW = 0, sWF = 0;     /* weather draws: sums of (draw - planned), its square, and its product with (finish - plannedFinish) */
    for (let r = 0; r < o.n; r++) {
      for (let i = 0; i < N; i++) {
        if (uncertain[i]) { let v = draws[i](); if (v < 0) { v = 0; clamped[i]++; } dArr[i] = v; } else dArr[i] = acts[i].dur.fixed;
      }
      let f, s = 0, w = 1;
      if (cal === null) f = passes();
      else {
        s = cal.shift.planned; w = cal.wet.planned;
        if (shiftDraw) { s = shiftDraw(); if (s > CAL_SHIFT_MAX) { s = CAL_SHIFT_MAX; shiftClamped++; } else if (s < -CAL_SHIFT_MAX) { s = -CAL_SHIFT_MAX; shiftClamped++; } }
        if (wetDraw) { w = wetDraw(); if (w > CAL_WET_MAX) { w = CAL_WET_MAX; wetClamped++; } else if (w < 0) { w = 0; wetClamped++; } }
        f = fwd(ES, EF, true, s, w); trace(f, s, w);
        if (hasWx) { const f0 = fwd(ES0, EF0, false, 0, 1); noWx[r] = f0; impact[r] = Math.max(0, f - f0); }
      }
      finish[r] = f;
      const df = f - plannedFinish; sf += df; sff += df * df;
      if (cal !== null) { const ds = s - cal.shift.planned, dw = w - cal.wet.planned; sS += ds; sSS += ds * ds; sSF += ds * df; sW += dw; sWW += dw * dw; sWF += dw * df; }
      for (let i = 0; i < N; i++) {
        if (cal === null ? slack[i] <= tol : crit[i]) critCount[i]++;
        if (uncertain[i]) { const dd = dArr[i] - plan[i].planned; sumD[i] += dd; sumDD[i] += dd * dd; sumDF[i] += dd * df; }
      }
    }
    acts.forEach((a, i) => { if (clamped[i]) warnings.push(`"${a.name}" was drawn below zero in ${clamped[i]} runs and set to zero. Check its minimum or spread.`); });
    if (shiftClamped) warnings.push(`The season shift was drawn beyond ${CAL_SHIFT_MAX} days either way in ${shiftClamped} runs and set to the limit. Check its minimum, maximum or spread.`);
    if (wetClamped) warnings.push(`The wetness of the year was drawn outside 0 to ${CAL_WET_MAX} in ${wetClamped} runs and set to the limit. Check its minimum, maximum or spread.`);
    if (cal !== null && cal.stall.count) warnings.push(`In ${cal.stall.count} activity-runs the work-rate stayed at zero for thirty years, so the work could not finish. Check the profiles: some month needs a work-rate above zero even in a very wet year.`);

    const sorted = finish.slice().sort((a, b) => a - b), n = o.n, mean = sum(finish) / n;
    const sd = Math.sqrt(sum(finish.map((y) => (y - mean) ** 2)) / (n - 1));
    const lo = sorted[0], hi = sorted[n - 1], width = (hi - lo) / o.bins || 1, counts = zeros(o.bins);
    for (const y of finish) counts[Math.min(o.bins - 1, Math.floor((y - lo) / width))]++;
    const share = (pred) => finish.filter(pred).length / n, se = (p) => Math.sqrt(p * (1 - p) / n);
    const pPlan = share((y) => y <= plannedFinish + tol);
    const pTarget = target === null ? null : share((y) => y <= target + 1e-9 * Math.max(1, target));
    const base = target === null ? plannedFinish : target, baseTol = 1e-9 * Math.max(1, base);
    const delays = sorted.map((y) => (y > base + baseTol ? y - base : 0));          /* sorted ascending, because finish is sorted and the map is non-decreasing */
    const pDelay = share((y) => y > base + baseTol);
    const delay = { against: target === null ? 'plan' : 'target', baseValue: base, probabilityOfDelay: pDelay, mean: sum(delays) / n, p50: percentile(delays, 0.5), p80: percentile(delays, 0.8), p90: percentile(delays, 0.9) };
    const delayCost = perUnit === null ? null : { perUnit, mean: delay.mean * perUnit, p50: delay.p50 * perUnit, p80: delay.p80 * perUnit, p90: delay.p90 * perUnit };

    const dateOfEnd = (t) => isoOf(cal.startMs + Math.max(0, Math.ceil(t - 1e-7) - 1) * DAY_MS);        /* the last day of work */
    const dateOfStart = (t) => isoOf(cal.startMs + Math.floor(t + 1e-7) * DAY_MS);
    const activities = acts.map((a, i) => {
      let corr = null;
      if (uncertain[i]) {
        const vd = sumDD[i] / n - (sumD[i] / n) ** 2, vf = sff / n - (sf / n) ** 2, cv = sumDF[i] / n - (sumD[i] / n) * (sf / n);
        if (vd > 1e-18 && vf > 1e-18) corr = Math.max(-1, Math.min(1, cv / Math.sqrt(vd * vf)));
      }
      const row = { id: a.id, name: a.name, planned: plan[i].planned, plannedStart: plan[i].start, plannedFinish: plan[i].finish, plannedCritical: plan[i].critical,
        criticalityIndex: critCount[i] / n, correlation: corr, uncertain: uncertain[i] };
      if (cal !== null) Object.assign(row, { weather: a.weather, plannedElapsed: plan[i].finish - plan[i].start, plannedStartDate: dateOfStart(plan[i].start), plannedFinishDate: dateOfEnd(plan[i].finish) });
      return row;
    });
    const drivers = activities.filter((a) => a.correlation !== null)
      .map((a, k) => ({ id: a.id, name: a.name, correlation: a.correlation, criticalityIndex: a.criticalityIndex, k }))
      .sort((x, y) => Math.abs(y.correlation) - Math.abs(x.correlation) || y.criticalityIndex - x.criticalityIndex || x.k - y.k)
      .map((d) => ({ id: d.id, name: d.name, correlation: d.correlation, criticalityIndex: d.criticalityIndex }));

    const result = {
      method: 'ScheduleRisk', unit, seed: o.seed, runs: n,
      plannedFinish, criticalPath,
      mean, sd, min: lo, max: hi,
      p10: percentile(sorted, 0.10), p50: percentile(sorted, 0.50), p80: percentile(sorted, 0.80), p90: percentile(sorted, 0.90),
      expectedSlip: mean - plannedFinish,
      probabilityByPlan: pPlan, probabilityByPlanStdError: se(pPlan),
      target, probabilityOnTarget: pTarget, probabilityOnTargetStdError: pTarget === null ? null : se(pTarget),
      delay, delayCost,
      histogram: { from: lo, to: hi, binWidth: (hi - lo) / o.bins, counts },
      activities, drivers, warnings
    };
    if (cal !== null) {
      const stats = (v) => { const sv = v.slice().sort((x, y) => x - y); return { mean: sum(v) / n, p50: percentile(sv, 0.5), p80: percentile(sv, 0.8), p90: percentile(sv, 0.9) }; };
      const corrOf = (sx, sxx, sxf) => {
        const vx = sxx / n - (sx / n) ** 2, vf = sff / n - (sf / n) ** 2, cv = sxf / n - (sx / n) * (sf / n);
        return vx > 1e-18 && vf > 1e-18 ? Math.max(-1, Math.min(1, cv / Math.sqrt(vx * vf))) : null;
      };
      const wxDrivers = [];
      if (shiftDraw) { const c = corrOf(sS, sSS, sSF); if (c !== null) wxDrivers.push({ key: 'seasonShift', name: 'When the rains start', correlation: c }); }
      if (wetDraw) { const c = corrOf(sW, sWW, sWF); if (c !== null) wxDrivers.push({ key: 'wetness', name: 'How wet the year is', correlation: c }); }
      wxDrivers.sort((x, y) => Math.abs(y.correlation) - Math.abs(x.correlation));
      result.calendar = {
        start: inp.calendar.start, targetDate, profiles: [...cal.profiles.keys()],
        seasonShift: { planned: cal.shift.planned, uncertain: !!cal.shift.dist }, wetness: { planned: cal.wet.planned, uncertain: !!cal.wet.dist },
        dates: { planned: dateOfEnd(plannedFinish), p10: dateOfEnd(result.p10), p50: dateOfEnd(result.p50), p80: dateOfEnd(result.p80), p90: dateOfEnd(result.p90), target: targetDate },
        noWeather: hasWx ? Object.assign({ plannedFinish: plannedNoWeather, plannedFinishDate: dateOfEnd(plannedNoWeather) }, stats(noWx)) : null,
        weatherDays: hasWx ? Object.assign({ planned: plannedFinish - plannedNoWeather }, stats(impact)) : null,
        weatherDrivers: wxDrivers
      };
    }
    return result;
  }

  /* How does the start date change things? The same schedule run from several start dates (default: the same day of each
     of the next twelve months), every run using the same random seed so the differences come from the calendar, not from
     luck. Work continues in bad weather at the reduced rate, so starting earlier never finishes later: what changes with
     the start month is how many calendar days the job takes and how many the weather adds. The costs of working in bad
     weather (damage, rework, wear) are not modelled, so they are for the engineers to weigh against these days.
     With a target date, latestStart is the latest start date in the list that still meets it with the stated confidence
     (default 0.8), or null if none does. A start after the target date cannot meet it, so its probability is 0. */
  function scheduleStarts(inp, opts) {
    need(inp && typeof inp === 'object' && inp.calendar && typeof inp.calendar === 'object', 'CAL_START', 'Comparing start dates needs a calendar with a start date.', 'schedule.calendar');
    const first = parseIsoDate(inp.calendar.start);
    need(first !== null, 'CAL_START', 'The start date must be a real date written year-month-day, for example 2027-01-15.', 'schedule.calendar.start');
    const so = Object.assign({}, opts || {}); let starts = so.starts; const confidence = so.confidence === undefined ? 0.8 : so.confidence; delete so.starts; delete so.confidence;
    need(isNum(confidence) && confidence > 0 && confidence < 1, 'CAL_CONFIDENCE', 'The confidence must be a number between 0 and 1 exclusive, for example 0.8 for 80%.', 'confidence');
    if (starts === undefined || starts === null) {
      const f = new Date(first), y = f.getUTCFullYear(), m = f.getUTCMonth(), d = f.getUTCDate(); starts = [];
      for (let k = 0; k < 12; k++) starts.push(isoOf(Date.UTC(y, m + k, Math.min(d, new Date(Date.UTC(y, m + k + 1, 0)).getUTCDate()))));
    }
    need(Array.isArray(starts) && starts.length >= 1 && starts.length <= 36, 'CAL_STARTS', 'Give between 1 and 36 start dates.', 'starts');
    starts.forEach((d, k) => need(parseIsoDate(d) !== null, 'CAL_STARTS', `Start date ${k + 1} is not a real date written year-month-day.`, `starts[${k}]`));
    const tMs = inp.targetDate === undefined || inp.targetDate === null ? null : parseIsoDate(inp.targetDate);
    const rows = [], warnings = [];
    let seed = null, runs = null;
    starts.forEach((d) => {
      const late = tMs !== null && parseIsoDate(d) > tMs;
      const one = Object.assign({}, inp, { calendar: Object.assign({}, inp.calendar, { start: d }) });
      if (late) delete one.targetDate;
      const r = schedule(one, so), c = r.calendar;
      seed = r.seed; runs = r.runs;
      r.warnings.forEach((w) => { if (!warnings.includes(w)) warnings.push(w); });
      rows.push({
        start: d, plannedFinish: r.plannedFinish, plannedFinishDate: c.dates.planned,
        p50: r.p50, p80: r.p80, p90: r.p90, mean: r.mean, p50Date: c.dates.p50, p80Date: c.dates.p80, p90Date: c.dates.p90,
        weatherDaysMean: c.weatherDays ? c.weatherDays.mean : null,
        probabilityOnTarget: late ? 0 : r.probabilityOnTarget, afterTarget: late, delayMean: r.delay.mean
      });
    });
    let latestStart = null;
    if (rows[0].probabilityOnTarget !== null) {
      const meets = rows.filter((r) => r.probabilityOnTarget >= confidence).map((r) => r.start).sort();
      latestStart = { confidence, start: meets.length ? meets[meets.length - 1] : null };
    }
    return { method: 'ScheduleStarts', unit: 'days', seed, runs, targetDate: inp.targetDate === undefined ? null : inp.targetDate, starts: rows, latestStart, warnings };
  }

  /* By when must we start? Needs a target date. The chance of meeting it only falls as the start moves later (every start
     is run on the same random draws, and work never goes backwards in time), so the latest start that still reaches the
     stated confidence is found by halving the search, to the day. It looks from `earliest` (default three years before the
     start date given) up to the target date. start is null if even the earliest start falls short. */
  function latestStart(inp, opts) {
    const o = Object.assign({ confidence: 0.8, n: 5000, seed: 12345 }, opts || {});
    need(inp && typeof inp === 'object' && inp.calendar && typeof inp.calendar === 'object', 'CAL_START', 'Finding the latest start needs a calendar with a start date.', 'schedule.calendar');
    const startMs = parseIsoDate(inp.calendar.start);
    need(startMs !== null, 'CAL_START', 'The start date must be a real date written year-month-day, for example 2027-01-15.', 'schedule.calendar.start');
    const targetMs = parseIsoDate(inp.targetDate);
    need(targetMs !== null && targetMs >= startMs - 3 * 366 * DAY_MS, 'CAL_TARGET', 'Finding the latest start needs a target date, written year-month-day.', 'schedule.targetDate');
    need(isNum(o.confidence) && o.confidence > 0 && o.confidence < 1, 'CAL_CONFIDENCE', 'The confidence must be a number between 0 and 1 exclusive, for example 0.8 for 80%.', 'confidence');
    const floor = Date.UTC(1990, 0, 1);
    let loMs = o.earliest === undefined || o.earliest === null ? Math.max(floor, startMs - 1095 * DAY_MS) : parseIsoDate(o.earliest);
    need(loMs !== null && loMs <= targetMs, 'CAL_STARTS', 'The earliest start to look from must be a real date, on or before the target date.', 'earliest');
    const so = { n: o.n, seed: o.seed, bins: 2 };
    const prob = (ms) => schedule(Object.assign({}, inp, { calendar: Object.assign({}, inp.calendar, { start: isoOf(ms) }) }), so).probabilityOnTarget;
    let result, probability;
    const pLo = prob(loMs);
    if (pLo < o.confidence) { result = null; probability = pLo; }
    else {
      let l = loMs, pl = pLo; const pHi = prob(targetMs);
      if (pHi >= o.confidence) { l = targetMs; pl = pHi; }
      else {
        let h = targetMs;
        while (h - l > DAY_MS) { const m = l + Math.floor((h - l) / DAY_MS / 2) * DAY_MS, pm = prob(m); if (pm >= o.confidence) { l = m; pl = pm; } else h = m; }
      }
      result = l; probability = pl;
    }
    return {
      method: 'LatestStart', unit: 'days', seed: o.seed, runs: o.n, confidence: o.confidence, targetDate: inp.targetDate,
      start: result === null ? null : isoOf(result), probability, searchedFrom: isoOf(loMs), plannedStart: inp.calendar.start,
      daysAfterPlannedStart: result === null ? null : (result - startMs) / DAY_MS
    };
  }

  /* ================================================== STAGE 3: ranking counties (v0.4) */

  /* Needs come in two kinds.
       target:    a target and a done-so-far figure in the need's own unit (rice tonnes, households with power, ...).
                  gap = share of the target still to do. A county past its target counts as at target.
       condition: roads, rail, bridges. Segments are scored 0 to 1 against a brand-new one (0 = does not exist).
                  gap = 1 - condition, length-weighted. A spine segment's gap never counts for less than the spine floor.
     National gap G of a need: target -> 1 - sum(done) / sum(target); condition -> length-weighted mean of the raw gaps
     (the floor is about priority, so it does not inflate G). Weight of a need: importance x G, scaled to add up to 1.
     Need score of a county = weighted mean of its gaps over the needs it has; a need it has no figure for is left out. */

  const IMPACT_LABEL = {
    need: 'Need score', people: 'People affected', share: 'Share of the county reached',
    yearsOfBenefit: 'Years the benefits last', yearsToReplacement: 'Years before a major replacement',
    bcr: 'Benefit-cost ratio', environment: 'Environmental score', resources: 'County resources'
  };
  const CRITERION_KEYS = Object.keys(IMPACT_LABEL);

  /* Wraps an AHP failure so its path points at the ranking input, not at "pairwise". */
  function ahpFor(n, pairs, names, path) {
    need(Array.isArray(pairs), 'AHP_PAIR', 'Give each comparison as {i, j, value}.', path);
    try { return ahp(reciprocalMatrix(n, pairs), { names }); }
    catch (e) { if (e instanceof EngineError) fail(e.code, e.message, path, e.details); throw e; }
  }

  function ranking(inp) {
    need(inp && typeof inp === 'object', 'RANKING_MISSING', 'The ranking data is missing.', 'ranking');
    const warnings = [];

    /* ---- needs and their importance ---- */
    need(Array.isArray(inp.needs) && inp.needs.length >= 1, 'NEEDS', 'List the needs the counties are measured on.', 'ranking.needs');
    const seenNeed = new Set();
    const needs = inp.needs.map((n, i) => {
      const path = `ranking.needs[${i}]`;
      need(n && typeof n.id === 'string' && n.id !== '', 'NEED_ID', `Need ${i + 1} needs an id.`, `${path}.id`);
      need(!seenNeed.has(n.id), 'NEED_ID', `Two needs share the id "${n.id}".`, `${path}.id`);
      seenNeed.add(n.id);
      need(n.kind === 'target' || n.kind === 'condition', 'NEED_KIND',
        `"${n.name || n.id}" must be a "target" need (a target and a done-so-far figure) or a "condition" need (road, rail or bridge condition against a brand-new one).`, `${path}.kind`);
      return { id: n.id, name: n.name || n.id, kind: n.kind };
    });
    let s, importanceAHP = null;
    if (inp.importancePairs !== undefined) {
      importanceAHP = ahpFor(needs.length, inp.importancePairs, needs.map((n) => n.name), 'ranking.importancePairs');
      s = importanceAHP.weights;
    } else {
      need(inp.needs.every((n) => isNum(n.importance) && n.importance >= 0), 'IMPORTANCE',
        'Every need needs an importance of zero or more, or give the directors’ comparisons as "importancePairs".', 'ranking.needs');
      const t = sum(inp.needs.map((n) => n.importance));
      need(t > 0, 'IMPORTANCE', 'The importance values add up to zero.', 'ranking.needs');
      s = inp.needs.map((n) => n.importance / t);
    }

    /* ---- alternatives ---- */
    need(Array.isArray(inp.alternatives) && inp.alternatives.length >= 2, 'ALTERNATIVES', 'Add at least two counties to rank.', 'ranking.alternatives');
    const alts = inp.alternatives.map((a, i) => {
      need(a && typeof a.id === 'string' && a.id !== '', 'ALT_ID', `County ${i + 1} needs an id.`, `ranking.alternatives[${i}].id`);
      return a;
    });
    need(new Set(alts.map((a) => a.id)).size === alts.length, 'ALT_ID', 'Two counties share an id.', 'ranking.alternatives');
    const label = (a) => a.name || a.id;

    /* ---- spine floor ---- */
    const hasSpine = alts.some((a) => a.measures && Object.values(a.measures).some((m) => m && Array.isArray(m.segments) && m.segments.some((sg) => sg && sg.spine === true)));
    let floor = 0;
    if (inp.spineFloor !== undefined) {
      need(isNum(inp.spineFloor) && inp.spineFloor >= 0 && inp.spineFloor <= 1, 'SPINE_FLOOR', 'The spine floor must be a fraction between 0 and 1.', 'ranking.spineFloor');
      floor = inp.spineFloor;
    } else need(!hasSpine, 'SPINE_FLOOR', 'Some segments are marked as spine links, so the directors must set the spine floor (a fraction between 0 and 1).', 'ranking.spineFloor');

    /* ---- one county's measure of one need ---- */
    const measureOf = (nd, a, ai) => {
      const m = a.measures && a.measures[nd.id];
      if (m === undefined || m === null) return null;
      const path = `ranking.alternatives[${ai}].measures.${nd.id}`, who = `${label(a)} on "${nd.name}"`;
      need(typeof m === 'object', 'MEASURE', `The figures for ${who} are not filled in correctly.`, path);
      if (nd.kind === 'target') {
        need(isNum(m.target) && m.target > 0, 'TARGET', `The target for ${who} must be a number above 0.`, `${path}.target`);
        need(isNum(m.done) && m.done >= 0, 'DONE', `The done-so-far figure for ${who} must be a number, 0 or more.`, `${path}.done`);
        const done = Math.min(m.done, m.target);
        return { gap: (m.target - done) / m.target, T: m.target, D: done };
      }
      need(Array.isArray(m.segments) && m.segments.length >= 1, 'SEGMENTS', `List at least one segment for ${who}.`, `${path}.segments`);
      let len = 0, rawSum = 0, flooredSum = 0;
      m.segments.forEach((sg, k) => {
        const sp = `${path}.segments[${k}]`;
        need(sg && isNum(sg.length) && sg.length > 0, 'SEGMENT_LENGTH', `Segment ${k + 1} of ${who} needs a length above 0.`, `${sp}.length`);
        need(isNum(sg.condition) && sg.condition >= 0 && sg.condition <= 1, 'CONDITION',
          `The condition of segment ${k + 1} of ${who} must be a fraction between 0 and 1 (0.35 for 35% of a brand-new one, 0 if it does not exist).`, `${sp}.condition`);
        need(sg.spine === undefined || typeof sg.spine === 'boolean', 'SPINE', `"spine" on segment ${k + 1} of ${who} must be true or false.`, `${sp}.spine`);
        const raw = 1 - sg.condition;
        len += sg.length; rawSum += sg.length * raw; flooredSum += sg.length * (sg.spine === true ? Math.max(raw, floor) : raw);
      });
      return { gap: flooredSum / len, T: len, rawSum };
    };

    /* ---- national gap and weight of each need ---- */
    const per = needs.map((nd) => alts.map((a, ai) => measureOf(nd, a, ai)));
    const nationalGap = needs.map((nd, i) => {
      const ms = per[i].filter(Boolean);
      if (!ms.length) return null;
      if (nd.kind === 'target') return 1 - sum(ms.map((m) => m.D)) / sum(ms.map((m) => m.T));
      return sum(ms.map((m) => m.rawSum)) / sum(ms.map((m) => m.T));
    });
    needs.forEach((nd, i) => { if (nationalGap[i] === null) warnings.push(`No county has figures for "${nd.name}", so it was left out.`); });
    const used = needs.map((_, i) => i).filter((i) => nationalGap[i] !== null);
    need(used.length >= 1, 'NEED_NONE', 'No county has figures for any need.', 'ranking.alternatives');
    const sg = used.map((i) => s[i] * nationalGap[i]), sgTotal = sum(sg);
    const w = needs.map(() => 0);
    if (sgTotal > 0) used.forEach((i, k) => { w[i] = sg[k] / sgTotal; });
    else {
      const st = sum(used.map((i) => s[i]));
      used.forEach((i) => { w[i] = s[i] / st; });
      warnings.push('Nothing is left to do nationally on any need, so the need weights follow the importance ratings alone.');
    }

    /* ---- need score per county ---- */
    const gaps = alts.map((a, ai) => {
      const g = {};
      needs.forEach((nd, i) => { g[nd.id] = per[i][ai] && nationalGap[i] !== null ? per[i][ai].gap : null; });
      return g;
    });
    const needScore = alts.map((a, ai) => {
      const have = used.filter((i) => gaps[ai][needs[i].id] !== null);
      need(have.length >= 1, 'NEED_NONE', `${label(a)} has no figures for any need.`, `ranking.alternatives[${ai}].measures`);
      const wt = sum(have.map((i) => w[i]));
      if (wt > 0) return sum(have.map((i) => w[i] * gaps[ai][needs[i].id])) / wt;
      const st = sum(have.map((i) => s[i]));
      return sum(have.map((i) => s[i] * gaps[ai][needs[i].id])) / st;
    });

    /* ---- criteria and their weights ---- */
    const critIn = inp.criteria === undefined ? [{ key: 'need', weight: 1 }] : inp.criteria;
    need(Array.isArray(critIn) && critIn.length >= 1, 'CRITERIA', 'List the criteria the counties are ranked on.', 'ranking.criteria');
    const keys = critIn.map((c, j) => {
      need(c && CRITERION_KEYS.includes(c.key), 'CRITERION_KEY', `Criterion ${j + 1} must be one of: ${CRITERION_KEYS.join(', ')}.`, `ranking.criteria[${j}].key`);
      return c.key;
    });
    need(new Set(keys).size === keys.length, 'CRITERION_KEY', 'A criterion is listed twice.', 'ranking.criteria');
    need(keys.includes('need'), 'CRITERION_KEY', 'The need score must be one of the criteria.', 'ranking.criteria');
    let cw, criteriaAHP = null;
    if (inp.criteriaPairs !== undefined) {
      criteriaAHP = ahpFor(keys.length, inp.criteriaPairs, keys.map((k) => IMPACT_LABEL[k]), 'ranking.criteriaPairs');
      cw = criteriaAHP.weights;
    } else {
      need(critIn.every((c) => isNum(c.weight) && c.weight >= 0), 'CRITERION_WEIGHT', 'Every criterion needs a weight of zero or more, or give the directors’ comparisons as "criteriaPairs".', 'ranking.criteria');
      need(sum(critIn.map((c) => c.weight)) > 0, 'CRITERION_WEIGHT', 'The criterion weights add up to zero.', 'ranking.criteria');
      cw = critIn.map((c) => c.weight);
    }

    const impactValue = (key, a, ai) => {
      const im = a.impact || {}, path = `ranking.alternatives[${ai}].impact`;
      if (key === 'need') return needScore[ai];
      if (key === 'share' && im.share === undefined) {
        if (!isNum(im.people) || !isNum(im.population)) return undefined;
        need(im.population > 0, 'POPULATION', `The population of ${label(a)} must be above 0.`, `${path}.population`);
        need(im.people >= 0 && im.people <= im.population, 'PEOPLE', `People affected in ${label(a)} cannot be more than the county's population.`, `${path}.people`);
        return im.people / im.population;
      }
      const v = im[key];
      if (v === undefined || v === null) return undefined;
      const p = `${path}.${key}`;
      if (key === 'people') {
        need(isNum(v) && v >= 0, 'PEOPLE', `People affected in ${label(a)} must be a number, 0 or more.`, p);
        if (im.population !== undefined) { need(isNum(im.population) && im.population > 0, 'POPULATION', `The population of ${label(a)} must be above 0.`, `${path}.population`); need(v <= im.population, 'PEOPLE', `People affected in ${label(a)} cannot be more than the county's population.`, p); }
      } else if (key === 'share' || key === 'resources') need(isNum(v) && v >= 0 && v <= 1, key === 'share' ? 'SHARE' : 'RESOURCES', `${IMPACT_LABEL[key]} for ${label(a)} must be a fraction between 0 and 1.`, p);
      else if (key === 'environment') need(Number.isInteger(v) && v >= 1 && v <= 5, 'ENVIRONMENT', `The environmental score for ${label(a)} must be a whole number from 1 to 5.`, p);
      else need(isNum(v) && v >= 0, 'IMPACT_VALUE', `${IMPACT_LABEL[key]} for ${label(a)} must be a number, 0 or more.`, p);
      return v;
    };
    const cols = keys.map((k) => alts.map((a, ai) => impactValue(k, a, ai)));
    const keep = [];
    keys.forEach((k, j) => {
      const missing = cols[j].map((v, ai) => (v === undefined ? ai : -1)).filter((ai) => ai >= 0);
      if (missing.length === 0) keep.push(j);
      else if (missing.length === alts.length) warnings.push(`No county has a value for "${IMPACT_LABEL[k]}", so it was left out and the other weights were scaled up.`);
      else fail('CRITERION_PARTIAL', `"${IMPACT_LABEL[k]}" is missing for ${missing.map((ai) => label(alts[ai])).join(', ')}. Give it for every county or for none.`, `ranking.alternatives[${missing[0]}].impact.${k}`);
    });
    const usedKeys = keep.map((j) => keys[j]);
    const matrix = alts.map((_, ai) => keep.map((j) => cols[j][ai]));
    const t = topsis({
      alternatives: alts.map(label),
      criteria: keep.map((j) => ({ name: IMPACT_LABEL[keys[j]], type: 'benefit', weight: cw[j] })),
      matrix
    });
    t.warnings.forEach((x) => warnings.push(x));

    /* ---- priority bands: top third High, middle third Medium, bottom third Low (cut-offs can be changed) ---- */
    const n = alts.length, b = inp.bands;
    let hs = 1 / 3, ms = 2 / 3;
    if (b !== undefined) {
      need(b && isNum(b.high) && isNum(b.medium) && b.high > 0 && b.high < b.medium && b.medium <= 1, 'BANDS', 'Bands must be {high, medium} as fractions of the counties, with 0 < high < medium <= 1.', 'ranking.bands');
      hs = b.high; ms = b.medium;
    }
    const cutH = b === undefined ? Math.ceil(n / 3) : Math.ceil(n * hs - 1e-9), cutM = b === undefined ? Math.ceil(2 * n / 3) : Math.ceil(n * ms - 1e-9);
    const flat = Math.max(...t.closeness) - Math.min(...t.closeness) < 1e-12;
    const priority = flat ? t.ranks.map(() => null) : t.ranks.map((r) => (r <= cutH ? 'High' : r <= cutM ? 'Medium' : 'Low'));
    if (flat) warnings.push('The counties cannot be told apart on these figures, so no priority was set.');

    const impactOut = (ai) => { const o = {}; usedKeys.forEach((k, c) => { o[k] = matrix[ai][c]; }); return o; };
    return {
      method: 'Ranking',
      referenceVersion: inp.referenceVersion === undefined ? null : inp.referenceVersion,
      needs: needs.map((nd, i) => ({ id: nd.id, name: nd.name, kind: nd.kind, importance: s[i], nationalGap: nationalGap[i], weight: w[i], used: nationalGap[i] !== null })),
      importanceAHP,
      spineFloor: floor,
      criteria: keep.map((j, c) => ({ key: keys[j], name: IMPACT_LABEL[keys[j]], weight: t.weights[c] })),
      criteriaAHP,
      alternatives: alts.map((a, ai) => ({
        id: a.id, name: label(a), gaps: gaps[ai], needScore: needScore[ai], values: impactOut(ai),
        closeness: t.closeness[ai], rank: t.ranks[ai], priority: priority[ai]
      })),
      order: t.order,
      bands: { highUpToRank: cutH, mediumUpToRank: cutM },
      matrix,
      warnings
    };
  }

  /* ===================================================================== submissions */

  const ANALYSES = ['cba', 'lcca', 'ahp', 'saw', 'topsis', 'sensitivity', 'montecarlo', 'schedule', 'ranking'];

  /* Runs everything a submission asks for. One failing analysis never hides the others. */
  function runSubmission(sub) {
    const out = { schema: 'pasel.result/1', engine: { name: 'pasel-engine', version: VERSION }, meta: (sub && sub.meta) || null, results: {}, errors: [], warnings: [] };
    if (!sub || sub.schema !== 'pasel.submission/1') {
      out.errors.push({ analysis: null, code: 'SCHEMA', path: 'schema', message: 'This file is not a PASEL submission (expected schema "pasel.submission/1").' });
      return out;
    }
    const wanted = Array.isArray(sub.analyses) ? sub.analyses : [];
    const opt = sub.options || {};
    for (const a of wanted) if (!ANALYSES.includes(a)) out.errors.push({ analysis: a, code: 'ANALYSIS', path: 'analyses', message: `Unknown analysis "${a}". Choose from: ${ANALYSES.join(', ')}.` });
    let weights = null;
    const step = (name, fn) => {
      if (!wanted.includes(name)) return;
      try { const r = fn(); out.results[name] = r; if (r && r.warnings) r.warnings.forEach((w) => out.warnings.push(`${name}: ${w}`)); }
      catch (e) {
        if (e instanceof EngineError) out.errors.push({ analysis: name, code: e.code, path: e.path, message: e.message, details: e.details });
        else throw e;
      }
    };
    /* Comparisons may be given as the upper triangle only ("pairs", what the template asks for) or as a full matrix ("pairwise"). */
    const pairwiseOf = () => {
      const m = sub.mcda || {};
      if (m.pairs !== undefined) { need(Array.isArray(m.pairs) && Array.isArray(m.criteria), 'AHP_PAIR', 'List the criteria, and give each comparison as {i, j, value}.', 'mcda.pairs'); return reciprocalMatrix(m.criteria.length, m.pairs); }
      return m.pairwise;
    };
    step('ahp', () => { const r = ahp(pairwiseOf(), { names: ((sub.mcda && sub.mcda.criteria) || []).map((c) => c && c.name) }); weights = r.weights; return r; });
    const withWeights = () => {
      const m = sub.mcda || {};
      const crit = (m.criteria || []).map((c, j) => Object.assign({}, c, c.weight === undefined && weights ? { weight: weights[j] } : {}));
      return Object.assign({}, m, { criteria: crit });
    };
    step('saw', () => saw(withWeights()));
    step('topsis', () => topsis(withWeights()));
    step('cba', () => cba(sub.project));
    step('lcca', () => lcca(sub.project));
    step('sensitivity', () => oat(sub.project, opt.sensitivity));
    step('montecarlo', () => monteCarlo(sub.project, opt.montecarlo));
    step('schedule', () => schedule(sub.schedule, opt.schedule));
    step('ranking', () => ranking(sub.ranking));
    return out;
  }

  return {
    VERSION, EngineError, ANALYSES, KINDS, RI,
    ahp, reciprocalMatrix, saw, topsis, ranking,
    lcca, cba, irr, npv: npvOf, normalizeProject,
    oat, monteCarlo, schedule, scheduleStarts, latestStart, pertSummary, makeRng, percentile, rankDesc,
    runSubmission
  };
});
