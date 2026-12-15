// Line diffs between two versions of an app, small enough to read in a side panel
// and to hand to Claude. Myers' algorithm on the part between the common prefix and
// suffix, with a cap so a rewritten 50,000-line file reports counts instead of hanging.

const TEXT = /\.(js|mjs|cjs|css|html?|json|trex|twb|tds|md|txt|csv|tsv|svg|xml|ya?ml|sql)$/i;
const MAX_D = 1500;          // edit distance beyond which we stop diffing line by line
const MAX_LINES = 40000;     // per side, after trimming the common ends
const MAX_LINE_LEN = 3000;   // minified files: report, don't diff
export const CONTEXT = 3;

export function isText(name, buf) {
  if (!TEXT.test(name)) return false;
  const head = buf.subarray(0, 8192);
  return !head.includes(0);
}

/** [{ t: ' ' | '-' | '+', a, b, s }] for the whole file, or null when it is too big to diff. */
export function diffLines(a, b) {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length, eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
  const A = a.slice(s, ea), B = b.slice(s, eb);
  if (A.length > MAX_LINES || B.length > MAX_LINES) return null;
  const ops = myers(A, B);
  if (!ops) return null;
  const out = [];
  for (let i = 0; i < s; i++) out.push({ t: ' ', a: i + 1, b: i + 1, s: a[i] });
  let ia = s, ib = s;
  for (const op of ops) {
    if (op === '=') { out.push({ t: ' ', a: ia + 1, b: ib + 1, s: a[ia] }); ia++; ib++; }
    else if (op === '-') { out.push({ t: '-', a: ia + 1, b: null, s: a[ia] }); ia++; }
    else { out.push({ t: '+', a: null, b: ib + 1, s: b[ib] }); ib++; }
  }
  for (; ia < a.length; ia++, ib++) out.push({ t: ' ', a: ia + 1, b: ib + 1, s: a[ia] });
  return out;
}

/** Edit script ('=', '-', '+') turning A into B, or null past MAX_D. */
function myers(A, B) {
  const N = A.length, M = B.length;
  if (!N && !M) return [];
  const max = Math.min(N + M, MAX_D);
  const off = max + 1;
  const V = new Int32Array(2 * max + 3);
  const trace = [];
  let found = -1;
  outer: for (let d = 0; d <= max; d++) {
    trace.push(V.slice(off - d - 1, off + d + 2)); // V before step d, indices -(d+1)..d+1
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && V[off + k - 1] < V[off + k + 1]) ? V[off + k + 1] : V[off + k - 1] + 1;
      let y = x - k;
      while (x < N && y < M && A[x] === B[y]) { x++; y++; }
      V[off + k] = x;
      if (x >= N && y >= M) { found = d; break outer; }
    }
  }
  if (found < 0) return null;
  const ops = [];
  let x = N, y = M;
  for (let d = found; d >= 0; d--) {
    const v = trace[d], at = (k) => v[k + d + 1];
    const k = x - y;
    const pk = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const px = at(pk), py = px - pk;
    while (x > px && y > py) { ops.push('='); x--; y--; }
    if (d > 0) { if (x === px) { ops.push('+'); y--; } else { ops.push('-'); x--; } }
  }
  return ops.reverse();
}

/** Groups a full diff into hunks with CONTEXT lines around each change. */
export function hunks(lines, context = CONTEXT) {
  const out = [];
  let cur = null, lastChange = -Infinity;
  lines.forEach((l, i) => {
    if (l.t === ' ') return;
    const from = Math.max(0, i - context);
    if (cur && from <= lastChange + context + 1) {
      for (let j = lastChange + 1; j <= i; j++) cur.lines.push(lines[j]);
    } else {
      if (cur) close(cur, lines, lastChange, context);
      cur = { lines: lines.slice(from, i + 1) };
      out.push(cur);
    }
    lastChange = i;
  });
  if (cur) close(cur, lines, lastChange, context);
  for (const h of out) {
    const first = h.lines[0];
    h.a = first.a || (h.lines.find((l) => l.a) || {}).a || 0;
    h.b = first.b || (h.lines.find((l) => l.b) || {}).b || 0;
  }
  return out;
}
function close(h, lines, last, context) { for (let j = last + 1; j < Math.min(lines.length, last + 1 + context); j++) h.lines.push(lines[j]); }

/** Compares two file maps (rel path -> Buffer). Returns per-file changes, newest content on the right. */
export function compare(before, after, { maxDiffLines = 600 } = {}) {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  const files = [];
  for (const n of names) {
    const a = before.get(n), b = after.get(n);
    if (a && b && a.equals(b)) continue;
    const f = { path: n, status: !a ? 'added' : !b ? 'removed' : 'changed', size: [a ? a.length : 0, b ? b.length : 0], plus: 0, minus: 0 };
    const text = (a ? isText(n, a) : true) && (b ? isText(n, b) : true) && TEXT.test(n);
    if (!text) { f.binary = true; files.push(f); continue; }
    if (/tableau\.extensions[^/]*\.js$/.test(n)) { f.note = 'Tableau Extensions library'; files.push(f); continue; }
    const la = a ? a.toString('utf8').split(/\r?\n/) : [], lb = b ? b.toString('utf8').split(/\r?\n/) : [];
    if (la.some((l) => l.length > MAX_LINE_LEN) || lb.some((l) => l.length > MAX_LINE_LEN)) {
      f.note = 'minified or very long lines; not shown line by line';
      files.push(f); continue;
    }
    if (/\.(csv|tsv)$/i.test(n)) f.rows = [Math.max(0, la.filter(Boolean).length - 1), Math.max(0, lb.filter(Boolean).length - 1)];
    const d = diffLines(la, lb);
    if (!d) { f.note = 'too many changes to show line by line'; f.plus = lb.length; f.minus = la.length; files.push(f); continue; }
    for (const l of d) { if (l.t === '+') f.plus++; else if (l.t === '-') f.minus++; }
    let hs = hunks(d), shown = 0;
    const kept = [];
    for (const h of hs) { if (shown >= maxDiffLines) { f.truncated = true; break; } kept.push(h); shown += h.lines.length; }
    f.hunks = kept.map((h) => ({ a: h.a, b: h.b, lines: h.lines.map((l) => l.t + l.s) }));
    files.push(f);
  }
  const totals = files.reduce((t, f) => (t[f.status]++, t.plus += f.plus, t.minus += f.minus, t), { added: 0, removed: 0, changed: 0, plus: 0, minus: 0 });
  return { files, totals };
}

/** Plain unified-diff text, capped, for a prompt. */
export function asText(files, cap = 40000) {
  let s = '';
  for (const f of files) {
    s += `\n=== ${f.status.toUpperCase()} ${f.path}` + (f.rows ? ` (rows ${f.rows[0]} -> ${f.rows[1]})` : '') + (f.binary ? ` (binary, ${f.size[0]} -> ${f.size[1]} bytes)` : '') + (f.note ? ` (${f.note})` : '') + '\n';
    for (const h of f.hunks || []) {
      s += `@@ -${h.a} +${h.b} @@\n` + h.lines.join('\n') + '\n';
      if (s.length > cap) return s.slice(0, cap) + '\n[diff cut here: too long]';
    }
  }
  return s;
}
