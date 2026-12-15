#!/usr/bin/env node
// dataapp: a local dev loop for Tableau data apps. No dependencies, Node 22+.
//
//   dataapp dev [target]      workbench at http://localhost:45108 (PORT to override)
//   dataapp doctor [target] [--json] [--verbose]
//   dataapp shot [target] [--sizes strip,tile,wall,phone] [--themes light,dark] [--src fx:file.csv] [--out dir]
//   dataapp pack [folder] [--out file.twbx] [--force]
//   dataapp list [target]
//   dataapp versions [app]
//   dataapp back <app> <version>
//
// target: a .twbx, an app folder (a .twb next to Packages/), a folder of
// either, or an app's name in the current folder. Default: the current folder.
//
// dev serves the app's own package unmodified, swapping only the Tableau
// Extensions library for a simulator (public/sim.js) fed from the app's data
// or a fixture, and shows every API call it makes. Nothing leaves the machine.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { listApps, readApp } from './lib/twb.mjs';
import { discover, locate, isAppDir, pack } from './lib/workspace.mjs';
import { shoot } from './lib/shot.mjs';
import { runClaude, stopClaude, undoLast, undoDepth, claudeStatus, saveAttachment, ATTACH_DIR, ATTACH_MAX } from './lib/claude.mjs';
import crypto from 'node:crypto';
import { connect, forgetConnection, publicConnection, preflight, publish, bumpVersion, setVersion, cloudStatus } from './lib/tableau.mjs';
import { appendHistory, readHistory, patchLast, keepCopy, listVersions, goBack, changesSince, syncState, saveDetails, readDetails, detailFile, readWorking, clearWorking } from './lib/versions.mjs';
import { mountCopy } from './lib/workspace.mjs';
import { writeNote, plainNote } from './lib/notes.mjs';
import { loadTable, sourcesFor } from './lib/data.mjs';
import { doctor } from './lib/doctor.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(HERE, 'public');
const PORT = Number(process.env.PORT) || 45108;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.csv': 'text/csv', '.wav': 'audio/wav', '.mp3': 'audio/mpeg' };

export const SIZES = {
  strip: { w: 1100, h: 56, label: 'Dashboard strip' },
  tile: { w: 560, h: 260, label: 'Dashboard tile' },
  wall: { w: 1200, h: 780, label: 'Full sheet' },
  phone: { w: 390, h: 720, label: 'Phone layout' },
};

const tableCache = new Map();
function table(app, src) {
  const key = app.name + '|' + src;
  if (!tableCache.has(key)) tableCache.set(key, loadTable(app, src));
  return tableCache.get(key);
}

function send(res, code, body, type = 'application/json') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
function file(res, p) {
  if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return send(res, 404, 'not found: ' + path.basename(p), 'text/plain');
  send(res, 200, fs.readFileSync(p), TYPES[path.extname(p).toLowerCase()] || 'application/octet-stream');
}

// The Claude routes edit files, so they answer only the workbench page itself:
// a per-run token baked into that page, a localhost Host (no DNS rebinding),
// and no foreign Origin (no other site posting to localhost).
const TOKEN = crypto.randomBytes(18).toString('hex');
function trusted(req) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '');
  const origin = req.headers.origin;
  return req.headers['x-dataapp-token'] === TOKEN && ['localhost', '127.0.0.1', '[::1]'].includes(host)
    && (!origin || /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(origin));
}
function body(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.on('data', (d) => { s += d; if (s.length > 200000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(s || '{}')); } catch (e) { reject(e); } });
  });
}
/** Edits stay out of the read-only temp copies dataapp makes of a .twbx it was only asked to read. */
function canEdit(a) { return !a.origin || a.dir.startsWith(path.dirname(a.origin)); }

function rawBody(req, max) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (d) => { n += d.length; if (n > max) { reject(new Error('That file is over 20 MB.')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function claudeRoute(req, res, u) {
  if (req.method !== 'POST' || !trusted(req)) return send(res, 403, { error: 'forbidden' });
  if (u.pathname === '/api/claude/attach') {
    try {
      const name = decodeURIComponent(String(req.headers['x-file-name'] || 'file'));
      return send(res, 200, saveAttachment(name, await rawBody(req, ATTACH_MAX)));
    } catch (e) { return send(res, 200, { error: e.message }); }
  }
  const b = await body(req);
  if (u.pathname === '/api/claude/preview-shot') {
    // a screenshot of the app as the workbench shows it, so Claude can see what "this" means
    try {
      const a = readApp(b.app);
      const w = Math.max(60, Math.min(3000, b.w | 0)), h = Math.max(30, Math.min(3000, b.h | 0));
      const qs = new URLSearchParams({ mode: b.mode === 'viewing' ? 'viewing' : 'authoring', 'set.theme': b.theme === 'dark' ? 'dark' : 'light', src: String(b.src || '') });
      if (b.stress) qs.set('stress', String(b.stress).replace(/\W/g, ''));
      fs.mkdirSync(ATTACH_DIR, { recursive: true });
      const id = crypto.randomBytes(5).toString('hex') + `-preview-${w}x${h}.png`;
      const out = path.join(ATTACH_DIR, id);
      const port = req.socket.localPort;
      await shoot([{ app: a.name, size: `${w}x${h}`, theme: qs.get('set.theme'), w, h, url: `http://127.0.0.1:${port}/run/${encodeURIComponent(a.name)}/index.html?${qs}`, out }], { concurrency: 1, log: () => {} });
      if (!fs.existsSync(out)) throw new Error('The screenshot didn\'t come out. Is Chrome or Edge installed?');
      return send(res, 200, { id, name: `preview ${w}×${h}.png`, size: fs.statSync(out).size, shot: true });
    } catch (e) { return send(res, 200, { error: e.message }); }
  }
  if (u.pathname === '/api/claude/status') return send(res, 200, await claudeStatus());
  const a = readApp(b.app);
  if (u.pathname === '/api/claude/stop') return send(res, 200, { stopped: stopClaude(a.name) });
  if (u.pathname === '/api/claude/undo') {
    try { const r = undoLast(a); tableCache.clear(); return send(res, 200, r); } catch (e) { return send(res, 200, { error: e.message }); }
  }
  if (u.pathname !== '/api/claude') return send(res, 404, { error: 'not found' });
  if (!canEdit(a)) return send(res, 200, { error: `This is a read-only copy of ${path.basename(a.origin)}. Run: dataapp dev "${a.origin}" to unpack it into a folder you can edit.` });
  if (!String(b.prompt || '').trim()) return send(res, 400, { error: 'empty request' });
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
  let open = true;
  res.on('close', () => { if (open && !res.writableFinished) stopClaude(a.name); open = false; });
  const emit = (ev) => { if (open) res.write(JSON.stringify(ev) + '\n'); };
  let t = null;
  try { t = table(a, b.src || ''); } catch { /* no local rows; Claude works without them */ }
  try { await runClaude(a, { prompt: String(b.prompt).slice(0, 8000), session: b.session, ctx: b.ctx || {}, attachments: b.attachments }, t, emit); }
  catch (e) { emit({ t: 'error', msg: e.message }); }
  tableCache.clear();
  open = false;
  res.end();
}

async function tableauRoute(req, res, u) {
  if (req.method !== 'POST' || !trusted(req)) return send(res, 403, { error: 'forbidden' });
  const b = await body(req);
  try {
    if (u.pathname === '/api/tableau/status') return send(res, 200, { connection: publicConnection() });
    if (u.pathname === '/api/tableau/connect') return send(res, 200, { connection: await connect(b) });
    if (u.pathname === '/api/tableau/forget') { forgetConnection(); return send(res, 200, { connection: null }); }
    const a = readApp(b.app);
    if (u.pathname === '/api/tableau/check') return send(res, 200, await preflight(a, doctor(a), b.dest));
    if (u.pathname === '/api/tableau/publish') {
      // Every publish is a version, and every version says what changed.
      const note = String(b.note || '').trim().slice(0, 2000);
      if (!note) return send(res, 200, { error: 'Say what changed first. It goes in the app\'s version list.' });
      if (!canEdit(a)) return send(res, 200, { error: `This is a read-only copy of ${path.basename(a.origin)}. Run: dataapp dev "${a.origin}" to publish it with its history.` });
      readHistory(a); // throws on a broken log, before anything is bumped or uploaded
      // Never publish on stale checks: run them again, and stop on any failure.
      const pf = await preflight(a, doctor(a), b.dest);
      if (!pf.ok) return send(res, 200, { error: 'A check failed; nothing was published.', checks: pf });
      let bumped = null, app = a;
      if (pf.existing) { bumped = bumpVersion(a); app = readApp(b.app); }
      const dest = pf.dests.find((d) => d.id === pf.dest);
      // the exact changes: the draft the page showed if the files haven't moved since, else worked out now
      const changes = changesSince(app);
      let draft = drafts.get(app.name);
      if (draft && draft.hash !== changes.hash) draft = null;
      const details = String(b.details != null ? b.details : draft ? draft.note.details : plainNote(changes).details).trim().slice(0, 4000);
      const entry = {
        version: app.manifest.version, publishedAt: new Date().toISOString(),
        by: pf.user ? pf.user.fullName || pf.user.name : null, note,
        ...(details ? { details } : {}),
        files: changes.files.map((f) => ({ path: f.path, status: f.status, plus: f.plus, minus: f.minus })),
        contentHash: changes.hash,
        where: `${pf.connection.site} · ${dest ? dest.label : pf.dest}`, site: pf.connection.site,
        ...(pf.existing ? { workbookId: pf.existing.id } : {}),
        ...(draft && draft.note.by === 'claude' ? { noteBy: 'claude' } : {}),
        ...((b.wentBackTo || readWorking(app).basedOn) ? { wentBackTo: String(b.wentBackTo || readWorking(app).basedOn) } : {}),
      };
      const undo = appendHistory(app, entry); // before packing, so the log ships inside the .twbx
      const steps = [];
      let r;
      try { r = await publish(app, pf.dest, { overwrite: Boolean(pf.existing), log: (m) => steps.push(m), onPublished: (f) => keepCopy(app, f, entry.version) }); }
      catch (e) { undo(); throw e; } // nothing reached Tableau: the version number stays bumped, the log doesn't claim it
      try { if (r.id && r.id !== entry.workbookId) patchLast(app, { workbookId: r.id }); } catch { /* the list still works without it */ }
      // the full line-by-line changes and a picture, beside the kept copy
      try {
        let after = draft && draft.shots.after && draft.shots.after.file;
        if (!after) after = ((await shotsOf([{ name: app.name, label: 'after' }], req.socket.localPort)).after || {}).file;
        saveDetails(app, entry.version, { changes: { base: changes.base, totals: changes.totals, files: changes.files, summary: note, details }, shot: after });
      } catch (e) { steps.push(`couldn't keep the details: ${e.message}`); }
      drafts.delete(app.name);
      clearWorking(app);
      return send(res, 200, { published: r, bumped, steps, version: entry });
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, 200, { error: e.message });
  }
}

// ------------------------------------------------------------------ version notes and screenshots
const drafts = new Map(); // app name -> { hash, changes, note, shots: { before, after } } from the last draft

/** Renders apps through the simulator at the full-sheet size, light, viewing mode. jobs: [{ name, label }] -> { label: { id, file } } */
async function shotsOf(jobs, port) {
  fs.mkdirSync(ATTACH_DIR, { recursive: true });
  const plan = jobs.map((j) => {
    const id = crypto.randomBytes(5).toString('hex') + `-${j.label}.png`;
    const qs = new URLSearchParams({ mode: 'viewing', 'set.theme': 'light', src: '' });
    return { app: j.name, label: j.label, id, size: '1200x780', theme: 'light', w: 1200, h: 780, url: `http://127.0.0.1:${port}/run/${encodeURIComponent(j.name)}/index.html?${qs}`, out: path.join(ATTACH_DIR, id) };
  });
  if (plan.length) await shoot(plan, { concurrency: 2, log: () => {} });
  const out = {};
  for (const p of plan) if (fs.existsSync(p.out)) out[p.label] = { id: p.id, file: p.out };
  return out;
}

/** What changed since the last version, a note written from it, and before/after screenshots. */
async function draftFor(a, port) {
  const changes = changesSince(a);
  const shots = {};
  try {
    const jobs = [{ name: a.name, label: 'after' }];
    const base = changes.base && changes.base.version;
    const kept = base && readDetails(a, base).shot;
    if (kept) { const id = crypto.randomBytes(5).toString('hex') + '-before.png'; fs.mkdirSync(ATTACH_DIR, { recursive: true }); fs.copyFileSync(kept, path.join(ATTACH_DIR, id)); shots.before = { id, file: path.join(ATTACH_DIR, id) }; }
    else if (base && changes.base.local) {
      // no picture kept for the last version: render it from its own .twbx
      const row = listVersions(a).versions.find((r) => r.version === base && r.local);
      const name = `${a.name} @${base}`;
      mountCopy(name, row.local);
      jobs.push({ name, label: 'before' });
    }
    Object.assign(shots, await shotsOf(changes.files.length || !changes.base ? jobs : [], port));
  } catch (e) { shots.error = e.message; }
  const note = await writeNote(a, changes, { before: shots.before && shots.before.file, after: shots.after && shots.after.file });
  const d = { hash: changes.hash, changes, note, shots, at: Date.now() };
  drafts.set(a.name, d);
  return d;
}

/** The parts of a draft the page needs: no file paths, diffs summarized per file. */
function draftView(d) {
  return {
    hash: d.hash, base: d.changes.base, totals: d.changes.totals, note: d.note,
    files: d.changes.files.map((f) => ({ path: f.path, status: f.status, plus: f.plus, minus: f.minus, binary: f.binary, note: f.note, rows: f.rows, hunks: f.hunks, truncated: f.truncated })),
    shots: { before: d.shots.before ? d.shots.before.id : null, after: d.shots.after ? d.shots.after.id : null, error: d.shots.error || null },
  };
}

/** The Versions tab: list (read-only) and Go back (rewrites the app folder, so token-checked). */
async function versionsRoute(req, res, u) {
  if (req.method !== 'POST' || !trusted(req)) return send(res, 403, { error: 'forbidden' });
  const b = await body(req);
  try {
    if (u.pathname === '/api/versions/sync') {
      // online: is anything newer on Tableau than this computer's last publish?
      const items = listApps().map((n) => { try { const s = syncState(readApp(n)); return { app: n, workbookId: s.workbookId, lastAt: s.lastAt }; } catch { return null; } }).filter(Boolean);
      return send(res, 200, await cloudStatus(items));
    }
    const a = readApp(b.app);
    if (u.pathname === '/api/versions/list') return send(res, 200, { ...listVersions(a), editable: canEdit(a), sync: syncState(a) });
    if (u.pathname === '/api/versions/draft') return send(res, 200, draftView(await draftFor(a, req.socket.localPort)));
    if (u.pathname === '/api/versions/details') {
      const v = String(b.version || '');
      const entry = readHistory(a).find((e) => e.version === v);
      if (!entry) return send(res, 200, { error: `No version ${v} in the list.` });
      // what this version grew from: the one it went back to, else the one published before it
      const log = readHistory(a);
      const prev = (entry.wentBackTo && log.find((e) => e.version === entry.wentBackTo))
        || log.filter((e) => e.version !== v && Date.parse(e.publishedAt) < Date.parse(entry.publishedAt)).pop() || null;
      const d = readDetails(a, v);
      return send(res, 200, {
        entry, prev: prev ? { version: prev.version, shot: Boolean(readDetails(a, prev.version).shot) } : null,
        changes: d.changes, shot: Boolean(d.shot),
      });
    }
    if (u.pathname === '/api/versions/back') {
      if (!canEdit(a)) return send(res, 200, { error: `This is a read-only copy of ${path.basename(a.origin)}. Run: dataapp dev "${a.origin}" first.` });
      const r = goBack(a, String(b.version || ''), { reread: () => readApp(b.app), setVersion });
      tableCache.clear();
      return send(res, 200, r);
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) { return send(res, 200, { error: e.message }); }
}

/** Live reload: a server-sent event per burst of saves in the app folder (no polling, nothing touches a database). */
const IGNORE = /(^|[\\/])(\.git|node_modules|\.agents|\.cache)([\\/]|$)|\.(bak|tmp|swp|part-\w+)$|~$/i;
function watch(req, res, a) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write(': watching\n\n');
  let timer = null, w = null;
  const files = new Set();
  try {
    w = fs.watch(a.dir, { recursive: true }, (_ev, f) => {
      if (!f || IGNORE.test(String(f))) return;
      files.add(String(f).replace(/\\/g, '/').replace(/^Packages\/[^/]+\/content\//, ''));
      clearTimeout(timer);
      timer = setTimeout(() => { res.write(`data: ${JSON.stringify({ files: [...files] })}\n\n`); files.clear(); }, 250);
    });
  } catch (e) { res.write(`event: off\ndata: ${JSON.stringify({ error: e.message })}\n\n`); }
  req.on('close', () => { clearTimeout(timer); if (w) w.close(); });
}

export function serve(port = PORT) {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const q = Object.fromEntries(u.searchParams);
    try {
      if (u.pathname.startsWith('/api/tableau/')) {
        return void tableauRoute(req, res, u).catch((e) => { try { send(res, 500, { error: e.message }); } catch { res.end(); } });
      }
      if (u.pathname.startsWith('/api/versions/')) {
        return void versionsRoute(req, res, u).catch((e) => { try { send(res, 500, { error: e.message }); } catch { res.end(); } });
      }
      if (u.pathname.startsWith('/api/claude')) {
        return void claudeRoute(req, res, u).catch((e) => { try { send(res, 500, { error: e.message }); } catch { res.end(); } });
      }
      if (u.pathname === '/') return send(res, 200, fs.readFileSync(path.join(PUB, 'workbench.html'), 'utf8').replace('__DATAAPP_TOKEN__', TOKEN), 'text/html; charset=utf-8');
      if (u.pathname.startsWith('/wb/')) return file(res, path.join(PUB, path.normalize(u.pathname.slice(4)).replace(/^(\.\.[\\/])+/, '')));
      if (u.pathname === '/api/apps') return send(res, 200, listApps().map((n) => { const a = readApp(n); let sync; try { sync = syncState(a); } catch { sync = { state: 'unknown' }; } return { name: n, version: a.manifest && a.manifest.version, sync }; }));
      if (u.pathname === '/api/vshot') {
        // a kept version's picture; an <img> can't send headers, so the run key rides in the query
        const host = String(req.headers.host || '').replace(/:\d+$/, '');
        if (q.t !== TOKEN || !['localhost', '127.0.0.1', '[::1]'].includes(host) || !/^\d+(\.\d+)*$/.test(q.v || '')) return send(res, 403, 'no', 'text/plain');
        return file(res, detailFile(readApp(q.app), q.v, 'png'));
      }
      if (u.pathname === '/api/app') {
        const a = readApp(q.app);
        return send(res, 200, { name: a.name, version: a.manifest && a.manifest.version, id: a.manifest && a.manifest.id, sources: sourcesFor(a), encoded: a.encoded, datasources: a.datasources.map((d) => ({ name: d.name, caption: d.caption, kind: d.kind })), doctor: doctor(a), editable: canEdit(a), undo: undoDepth(a.name) });
      }
      if (u.pathname === '/api/watch') return watch(req, res, readApp(q.app));
      if (u.pathname === '/api/attachment') {
        // thumbnails for the chat; an <img> can't send headers, so the run key rides in the query
        const host = String(req.headers.host || '').replace(/:\d+$/, '');
        if (q.t !== TOKEN || !['localhost', '127.0.0.1', '[::1]'].includes(host) || !/^[0-9a-f]{10}-[\w.\- ()]+\.(png|jpe?g|gif|webp)$/i.test(q.id || '') || q.id.includes('..')) return send(res, 403, 'no', 'text/plain');
        return file(res, path.join(ATTACH_DIR, q.id));
      }
      if (u.pathname === '/api/spec') {
        const a = readApp(q.app);
        try { return send(res, 200, { encoded: a.encoded, table: table(a, q.src || '') }); }
        catch (e) { return send(res, 200, { error: e.message }); }
      }
      if (u.pathname.startsWith('/run/')) {
        const parts = u.pathname.split('/').slice(2).map(decodeURIComponent);
        const a = readApp(parts[0]);
        const rel = parts.slice(1).join('/') || 'index.html';
        if (/(^|\/)tableau\.extensions[^/]*\.js$/.test(rel)) return file(res, path.join(PUB, 'sim.js'));
        const p = path.resolve(a.contentDir, rel);
        if (!p.startsWith(path.resolve(a.contentDir))) return send(res, 403, 'no', 'text/plain');
        return file(res, p);
      }
      send(res, 404, 'not found', 'text/plain');
    } catch (e) {
      send(res, 500, { error: e.message });
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

// ------------------------------------------------------------------ CLI
const C = { fail: '\x1b[31m', warn: '\x1b[33m', info: '\x1b[36m', note: '\x1b[90m', ok: '\x1b[32m', dim: '\x1b[90m', b: '\x1b[1m', x: '\x1b[0m' };
const ICON = { fail: '✗', warn: '!', info: 'i', note: '·', ok: '✓' };

function printDoctor(r, verbose = true) {
  const c = r.counts, head = r.ok ? `${C.ok}✓${C.x}` : `${C.fail}✗${C.x}`;
  const tally = ['fail', 'warn', 'info'].filter((k) => c[k]).map((k) => `${C[k]}${c[k]} ${k}${C.x}`).join('  ') || `${C.ok}clean${C.x}`;
  console.log(`${head} ${C.b}${r.app}${C.x} ${C.dim}${r.version || ''}${C.x}   ${tally}`);
  if (!verbose) return;
  for (const [tab, title] of [['package', 'Will it load'], ['security', 'Privacy & security']]) {
    const rows = r.findings.filter((f) => (f.tab || 'package') === tab && f.level !== 'note');
    if (!rows.length) continue;
    console.log(`   ${C.dim}${title}${C.x}`);
    for (const f of rows) {
      console.log(`   ${C[f.level]}${ICON[f.level]} ${f.check.padEnd(9)}${C.x} ${f.msg}`);
      if (f.fix) console.log(`     ${C.dim}→ ${f.fix}${C.x}`);
    }
  }
}

/** A path (.twbx, app folder, folder of apps) is the target; anything else names an app in the current folder. */
function workspace(arg, { editable = false } = {}) {
  const isPath = arg && fs.existsSync(arg);
  const d = discover(isPath ? arg : process.cwd(), { editable: editable && isPath });
  for (const n of d.notes) console.log(`${C.dim}${n}${C.x}`);
  const filter = isPath ? null : arg || null;
  if (filter && !d.apps.includes(filter)) locate(filter); // throws with what is here
  if (!d.apps.length) {
    throw new Error(`no data app in ${path.resolve(isPath ? arg : '.')}\n  Run it in an app folder (a .twb next to a Packages/ folder), a folder of them, or point it at a .twbx:\n  dataapp dev "My App.twbx"`);
  }
  return filter ? [filter] : d.apps;
}

async function main() {
  const [cmd = 'help', ...rest] = process.argv.slice(2);
  const flags = {}, pos = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) { const k = rest[i].slice(2); flags[k] = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true; }
    else pos.push(rest[i]);
  }

  if (cmd === 'list') {
    const names = workspace(pos[0]);
    for (const n of names) { const a = readApp(n); console.log(`${C.b}${n}${C.x}  ${C.dim}${a.manifest ? a.manifest.version : ''}  ${a.origin || a.dir}${C.x}`); }
    return;
  }

  if (cmd === 'doctor') {
    const names = workspace(flags.all ? null : pos[0]);
    const results = names.map((n) => doctor(readApp(n)));
    if (flags.json) return console.log(JSON.stringify(results, null, 2));
    const many = names.length > 1;
    for (const r of results) printDoctor(r, Boolean(!many || !r.ok || flags.verbose));
    if (many) {
      const bad = results.filter((r) => !r.ok).length;
      console.log(`\n${results.length} apps · ${bad ? C.fail + bad + ' would fail to load' + C.x : C.ok + 'all load' + C.x} · ${results.reduce((a, r) => a + (r.counts.warn || 0), 0)} warnings`);
    }
    process.exitCode = results.some((r) => !r.ok) ? 1 : 0;
    return;
  }

  if (cmd === 'dev') {
    const names = workspace(pos[0], { editable: true });
    await serve();
    const url = `http://localhost:${PORT}/` + (names.length === 1 || pos[0] ? `#app=${encodeURIComponent(names[0])}` : '');
    console.log(`${C.b}dataapp workbench${C.x}  ${url}`);
    for (const n of names.slice(0, 12)) {
      const a = readApp(n);
      const where = a.origin && !a.dir.startsWith(path.dirname(a.origin)) ? `${C.dim}read-only copy of ${path.basename(a.origin)}; to edit: dataapp dev "${a.origin}"${C.x}` : `${C.dim}edit ${a.contentDir || a.dir}${C.x}`;
      console.log(`  ${n}  ${where}`);
    }
    if (names.length > 12) console.log(`  ${C.dim}…and ${names.length - 12} more${C.x}`);
    console.log(`${C.dim}The workbench reloads when you save a file. When it works: dataapp doctor, then dataapp pack. Ctrl+C to stop.${C.x}`);
    return;
  }

  if (cmd === 'pack') {
    const dir = path.resolve(pos[0] || '.');
    if (!isAppDir(dir)) throw new Error(`${dir} isn't an app folder (a .twb next to a Packages/ folder)`);
    discover(dir);
    const r = doctor(readApp(path.basename(dir)));
    printDoctor(r, !r.ok);
    if (!r.ok && !flags.force) throw new Error('not packed: fix the failures above first (or --force)');
    const out = path.resolve(flags.out || dir + '.twbx');
    const p = pack(dir, out);
    console.log(`${C.ok}✓${C.x} ${out}  ${C.dim}${p.files} files, ${(p.bytes / 1048576).toFixed(1)} MB${p.skipped.length ? `; left out ${p.skipped.join(', ')}` : ''}${fs.existsSync(out + '.bak') ? '; previous copy kept as .bak' : ''}${C.x}`);
    console.log(`${C.dim}Upload it in Tableau Cloud: Explore, New, Upload Workbook.${C.x}`);
    return;
  }

  if (cmd === 'versions' || cmd === 'back') {
    const names = workspace(pos[0], { editable: cmd === 'back' });
    if (names.length > 1) throw new Error(`which app? ${names.slice(0, 8).join(', ')}${names.length > 8 ? ', …' : ''}\n  dataapp ${cmd} "App Name"${cmd === 'back' ? ' 1.0.2' : ''}`);
    const a = readApp(names[0]);
    const mt = (iso) => iso ? new Date(iso).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' }) + ' MT' : '';
    if (cmd === 'versions') {
      const v = listVersions(a);
      console.log(`${C.b}${a.name}${C.x}  ${C.dim}now ${v.current || '?'}${C.x}`);
      if (!v.versions.length) console.log(`${C.dim}No versions yet. Each Publish from the workbench adds one.${C.x}`);
      for (const r of v.versions) {
        console.log(`  ${C.b}${r.version.padEnd(8)}${C.x} ${C.dim}${mt(r.publishedAt).padEnd(26)} ${(r.by || '').padEnd(18)}${C.x} ${r.note}${r.local ? '' : `  ${C.dim}(no copy on this computer)${C.x}`}`);
      }
      if (v.saved.length) console.log(`${C.dim}  + ${v.saved.length} ${v.saved.length > 1 ? 'copies' : 'copy'} saved before going back, in ${v.folder}${C.x}`);
      if (v.versions.some((r) => r.local)) console.log(`${C.dim}Go back: dataapp back "${a.name}" <version>${C.x}`);
      return;
    }
    const want = pos[1];
    if (!want) throw new Error(`which version? dataapp back "${a.name}" 1.0.2   (dataapp versions "${a.name}" lists them)`);
    const r = goBack(a, want, { reread: () => readApp(names[0]), setVersion });
    console.log(`${C.ok}✓${C.x} ${a.name} has ${r.restored}'s files again ${C.dim}(numbered ${r.from}, so the next publish moves forward)${C.x}`);
    console.log(`${C.dim}  What was there is saved as ${path.basename(r.saved)}. Publish from the workbench to make it the newest version.${C.x}`);
    return;
  }

  if (cmd === 'shot') {
    const names = workspace(flags.all ? null : pos[0]);
    const sizes = String(flags.sizes || 'strip,tile,wall,phone').split(',').filter((s) => SIZES[s]);
    const themes = String(flags.themes || 'light,dark').split(',');
    const outRoot = path.resolve(flags.out || 'dataapp-shots');
    const server = await serve(0);
    const port = server.address().port;
    const plan = [];
    for (const n of names) {
      const dir = path.join(outRoot, n.replace(/[^\w.-]+/g, '-'));
      fs.mkdirSync(dir, { recursive: true });
      for (const s of sizes) for (const t of themes) {
        const qs = new URLSearchParams({ mode: 'viewing', 'set.theme': t, src: flags.src || '' });
        plan.push({ app: n, size: s, theme: t, w: SIZES[s].w, h: SIZES[s].h, url: `http://127.0.0.1:${port}/run/${encodeURIComponent(n)}/index.html?${qs}`, out: path.join(dir, `${s}-${t}.png`) });
      }
    }
    try {
      const r = await shoot(plan);
      console.log(`${r.failed ? C.warn + '!' : C.ok + '✓'}${C.x} ${plan.length - r.failed} of ${plan.length} shots in ${outRoot}  ${C.dim}(${path.basename(r.browser)})${C.x}`);
    } finally { server.close(); }
    return;
  }

  console.log(`dataapp: a local dev loop for Tableau data apps

  dataapp dev [target]       run the app in a browser workbench, no Tableau needed
  dataapp doctor [target]    package, load and performance checks before upload
  dataapp shot [target]      screenshots at strip/tile/wall/phone, light and dark
  dataapp pack [folder]      zip an app folder back into a .twbx to upload
  dataapp list [target]      the apps dataapp can see
  dataapp versions [app]     every published version: when, who, what changed
  dataapp back <app> <ver>   put an old version's files back (what's there is saved first)

  target: a .twbx, an app folder, or a folder of them (default: this folder).
  dev on a .twbx unpacks it to a folder beside it, so you can edit and pack it.`);
}

main().catch((e) => { console.error(`${C.fail}✗${C.x} ${e.message}`); process.exitCode = 1; });
