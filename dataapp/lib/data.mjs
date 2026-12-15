// Rows for the simulator: the app's own data (CSV text files, or .hyper
// extracts, read through Tableau's Hyper API when Python has it), or a fixture
// CSV swapped in from a fixtures/ folder next to the app or .twbx, the current
// folder, or the ones dataapp ships with. Returned typed, so the stand-in API can hand the
// app native numbers and dates the way Tableau does.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BUILTIN_FIXTURES = path.resolve(HERE, '../fixtures');
const CACHE_DIR = path.join(os.tmpdir(), 'dataapp', 'hyper');

/** Fixture folders for an app, nearest first. */
function fixtureDirs(app) {
  const dirs = [path.join(app.dir, 'fixtures')];
  if (app.origin) dirs.push(path.join(path.dirname(app.origin), 'fixtures'));
  dirs.push(path.join(path.dirname(app.dir), 'fixtures'), path.join(process.cwd(), 'fixtures'), BUILTIN_FIXTURES);
  return [...new Set(dirs.map((d) => path.resolve(d)))].filter((d) => fs.existsSync(d));
}

/** Fixture CSV name -> absolute path; a nearer folder wins a name clash. */
export function listFixtures(app) {
  const out = new Map();
  for (const d of fixtureDirs(app)) {
    for (const f of fs.readdirSync(d).filter((x) => x.toLowerCase().endsWith('.csv')).sort()) if (!out.has(f)) out.set(f, path.join(d, f));
  }
  return out;
}

/** RFC 4180-ish CSV: quotes, doubled quotes, newlines inside quotes. */
export function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  if (rows.length && rows[0].length && rows[0][0].charCodeAt(0) === 0xfeff) rows[0][0] = rows[0][0].slice(1);
  return rows.filter((r) => r.length > 1 || r[0] !== '');
}

const RE_INT = /^-?\d{1,15}$/, RE_NUM = /^-?(\d+\.?\d*|\.\d+)(e-?\d+)?$/i;
const RE_DATE = /^\d{4}-\d{2}-\d{2}$/, RE_DT = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

/** Tableau-ish data types from the values: int, float, date, date-time, bool, string. */
function inferType(values) {
  let seen = 0; const ok = { int: true, float: true, date: true, 'date-time': true, bool: true };
  for (const v of values) {
    if (v === '' || v == null) continue;
    seen++;
    if (!RE_INT.test(v)) ok.int = false;
    if (!RE_NUM.test(v)) ok.float = false;
    if (!RE_DATE.test(v)) ok.date = false;
    if (!RE_DT.test(v)) ok['date-time'] = false;
    if (!/^(true|false)$/i.test(v)) ok.bool = false;
    if (seen > 2000) break;
  }
  if (!seen) return 'string';
  return ['bool', 'int', 'float', 'date', 'date-time'].find((t) => ok[t]) || 'string';
}

function typed(header, body, name, source) {
  const columns = header.map((h, i) => ({ name: h, type: inferType(body.map((r) => r[i])) }));
  const rows = body.map((r) => columns.map((c, i) => {
    const v = r[i];
    if (v === '' || v == null) return null;
    if (c.type === 'int' || c.type === 'float') return Number(v);
    if (c.type === 'bool') return /^true$/i.test(v);
    if (c.type === 'date-time') return v.replace(' ', 'T') + (/(Z|[+-]\d{2}:?\d{2})$/.test(v) ? '' : 'Z');
    return v;
  }));
  return { name, source, columns, rows };
}

function fromCsvFile(file, name, source) {
  const all = parseCsv(fs.readFileSync(file, 'utf8'));
  return typed(all[0] || [], all.slice(1), name, source);
}

/** Dumps a .hyper's first table to a cached CSV (python + tableauhyperapi). */
function hyperToCsv(file) {
  const st = fs.statSync(file);
  const key = crypto.createHash('sha1').update(file + st.size + st.mtimeMs).digest('hex').slice(0, 16);
  const out = path.join(CACHE_DIR, key + '.csv');
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  // Optional: Python with tableauhyperapi. Without it, a CSV fixture does the same job.
  let last = '';
  for (const py of process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']) {
    const r = spawnSync(py, [path.join(HERE, 'hyper-dump.py'), file, out], { encoding: 'utf8' });
    if (r.status === 0) return out;
    if (r.error) continue; // no such interpreter
    last = (r.stderr || r.stdout || '').trim().split('\n').pop();
    if (/No module named .tableauhyperapi/.test(last)) { last = ''; break; }
  }
  throw new Error(`${path.basename(file)} is a Hyper extract, which needs Tableau's Hyper API to read locally. `
    + `Export its rows to CSV (in Tableau: View Data, then Download) and put the file in a fixtures/ folder next to the app, `
    + `or install the reader once with: pip install tableauhyperapi` + (last ? ` (${last})` : ''));
}

/** Every table the app can be fed: its own data sources, then fixtures. */
export function sourcesFor(app) {
  // The data source the encodings use comes first: it is what the sheet reads.
  const used = new Set(app.encoded.map((e) => e.ds).filter(Boolean));
  const ordered = [...app.datasources].sort((a, b) => (used.has(b.name) ? 1 : 0) - (used.has(a.name) ? 1 : 0));
  const own = ordered.map((d) => ({
    id: 'ds:' + d.name, label: d.caption + (d.kind === 'published' ? ' (published, not local)' : ''), kind: d.kind, ds: d.name,
  }));
  return [...own, ...[...listFixtures(app).keys()].map((f) => ({ id: 'fx:' + f, label: f.replace(/\.csv$/i, '') + ' (fixture)', kind: 'fixture' }))];
}

export function loadTable(app, sourceId) {
  const list = sourcesFor(app);
  const s = list.find((x) => x.id === sourceId) || list.find((x) => x.kind === 'csv' || x.kind === 'hyper') || list[0];
  if (!s) throw new Error('this app has no data source in its .twb, and no fixture was picked');
  if (s.kind === 'fixture') return fromCsvFile(listFixtures(app).get(s.id.slice(3)), s.label, s.id);
  const d = app.datasources.find((x) => x.name === s.ds);
  if (d.kind === 'csv') return fromCsvFile(path.join(app.dir, d.csvs[0]), d.caption, s.id);
  if (d.kind === 'hyper') return fromCsvFile(hyperToCsv(path.join(app.dir, d.hypers[0])), d.caption, s.id);
  if (d.kind === 'published') throw new Error(`"${d.caption}" is a published data source on ${d.published.server}; pick a fixture with the same columns to run it locally`);
  throw new Error(`"${d.caption}" has no local rows the simulator can read`);
}
