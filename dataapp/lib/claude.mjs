// "Ask Claude" in the workbench: runs the Claude Code CLI already installed on
// this machine (`claude -p`) in the app's folder, streams what it does back to
// the workbench, and snapshots the app first so a change can be undone.
// File tools only (no shell, no web); edits are confined to the app folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { unzip } from './zip.mjs';

const WIN = process.platform === 'win32';
const running = new Map(); // app name -> child process
const undo = new Map();    // app name -> [{ dir, files }]

let status = null;
/** { ok, version } once per process: is the claude CLI on PATH? */
export function claudeStatus() {
  if (status) return Promise.resolve(status);
  return new Promise((resolve) => {
    let out = '';
    const p = spawn('claude', ['--version'], { shell: WIN, stdio: ['ignore', 'pipe', 'ignore'] });
    p.stdout.on('data', (d) => (out += d));
    p.on('error', () => resolve((status = { ok: false })));
    p.on('close', (c) => resolve((status = c === 0 ? { ok: true, version: out.trim() } : { ok: false })));
  });
}

// ------------------------------------------------------------------ undo snapshots
function walk(dir, base, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules' && e.name !== '.git') walk(p, base, out); }
    else out.push(path.relative(base, p));
  }
  return out;
}
/** The files Claude may touch: the .twb and everything under Packages/ (not Data/). */
function editable(app) {
  return [...fs.readdirSync(app.dir).filter((f) => f.endsWith('.twb')), ...walk(path.join(app.dir, 'Packages'), app.dir)];
}
function snapshot(app) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dataapp-undo-'));
  const files = editable(app);
  for (const f of files) { const to = path.join(dir, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(app.dir, f), to); }
  return { dir, files };
}
function changedSince(app, snap) {
  const now = editable(app), before = new Set(snap.files);
  const changed = now.filter((f) => !before.has(f) || !fs.readFileSync(path.join(app.dir, f)).equals(fs.readFileSync(path.join(snap.dir, f))));
  const removed = snap.files.filter((f) => !fs.existsSync(path.join(app.dir, f)));
  return [...changed, ...removed].map((f) => f.split(path.sep).join('/'));
}
export function undoDepth(name) { return (undo.get(name) || []).length; }
/** Puts the app's files back as they were before the last Claude run. */
export function undoLast(app) {
  const stack = undo.get(app.name) || [];
  const snap = stack.pop();
  if (!snap) throw new Error('nothing to undo');
  const keep = new Set(snap.files);
  for (const f of editable(app)) if (!keep.has(f)) fs.rmSync(path.join(app.dir, f), { force: true });
  for (const f of snap.files) { const to = path.join(app.dir, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(path.join(snap.dir, f), to); }
  fs.rmSync(snap.dir, { recursive: true, force: true });
  return { restored: snap.files.length, left: stack.length };
}

// ------------------------------------------------------------------ attachments
// Kept outside the app folder (so they never ship in a .twbx) and handed to
// Claude with --add-dir, read-only in practice: its Read tool opens text, images and PDFs.
export const ATTACH_DIR = path.join(os.tmpdir(), 'dataapp', 'attachments');
export const ATTACH_MAX = 20 * 1024 * 1024;
const ATTACH_OK = /\.(png|jpe?g|gif|webp|pdf|txt|md|markdown|csv|tsv|json|xml|html?|css|js|mjs|ts|tsx|jsx|svg|yaml|yml|sql|twb|tds|trex|log)$/i;

export function attachKinds() { return 'images, PDFs, text files (CSV, JSON, Markdown, HTML, JS, CSS, SQL, .twb, .trex…) and zips of them'; }

const ZIPLIKE = /\.(zip|twbx|tdsx)$/i;
const UNZIP_MAX = 200 * 1024 * 1024, UNZIP_FILES = 2000;
const JUNK = /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db|\.git)(\/|$)/;

/** Saves one upload; returns its id (what the chat sends back) and a display name. Zips are unpacked into a folder. */
export function saveAttachment(name, buf) {
  const base = path.basename(String(name || 'file')).replace(/[^\w.\- ()]+/g, '_').slice(-120) || 'file';
  const zipped = ZIPLIKE.test(base);
  if (!zipped && !ATTACH_OK.test(base)) throw new Error(`Claude can read ${attachKinds()}. Save "${base}" as PDF or text first.`);
  if (buf.length > ATTACH_MAX) throw new Error(`"${base}" is over 20 MB.`);
  fs.mkdirSync(ATTACH_DIR, { recursive: true });
  const id = crypto.randomBytes(5).toString('hex') + '-' + base;
  const dest = path.join(ATTACH_DIR, id);
  if (!zipped) { fs.writeFileSync(dest, buf); return { id, name: base, size: buf.length }; }

  let entries;
  try { entries = unzip(buf, { maxTotal: UNZIP_MAX, maxFiles: UNZIP_FILES }); }
  catch (e) { throw new Error(`Couldn't open "${base}": ${e.message.replace(/ \(a \.twbx is a zip.*\)/, '')}.`); }
  entries = entries.filter((e) => !JUNK.test(e.name));
  if (!entries.length) throw new Error(`"${base}" is empty.`);
  const root = path.resolve(dest);
  let bytes = 0;
  for (const e of entries) {
    const p = path.resolve(root, e.name);
    if (!p.startsWith(root + path.sep)) { fs.rmSync(root, { recursive: true, force: true }); throw new Error(`"${base}" has an unsafe path in it (${e.name}); not unpacked.`); }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, e.data);
    bytes += e.data.length;
  }
  return { id, name: base, size: buf.length, files: entries.length, unpacked: bytes };
}

/** Relative paths inside an unpacked zip, for the prompt. */
function listTree(dir) {
  const out = [];
  const walk = (d) => { for (const n of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, n.name); if (n.isDirectory()) walk(p); else out.push(path.relative(dir, p).split(path.sep).join('/')); } };
  walk(dir);
  return out.sort();
}

function attachmentPaths(ids) {
  return (Array.isArray(ids) ? ids : []).slice(0, 12)
    .filter((id) => /^[0-9a-f]{10}-[\w.\- ()]+$/.test(String(id)) && !String(id).includes('..'))
    .map((id) => ({ id, name: id.slice(11), file: path.join(ATTACH_DIR, id) }))
    .filter((a) => fs.existsSync(a.file));
}

// ------------------------------------------------------------------ the prompt
function brief(app, table, ctx, request, files = []) {
  const rel = (p) => path.relative(app.dir, p).split(path.sep).join('/');
  const lines = [
    `You're editing a Tableau data app (a viz extension packaged in a workbook) in this folder. The user is watching it in the dataapp workbench, a local preview that runs the app against a simulated Tableau Extensions API; it reloads the moment you finish.`,
    ``,
    `Layout:`,
    `- ${app.twbFile}: the workbook. Touch it only to change the data app's encodings or its extension-version.`,
    app.contentDir ? `- ${rel(app.contentDir)}/: the app itself (index.html, src/*.js, src/*.css). Almost every change goes here.` : `- (no Packages/<id>/content folder found)`,
    app.pkgDir ? `- ${rel(app.pkgDir)}/manifest.json and extensions/*.trex: the id and version there must match the <add-in> in the .twb.` : '',
    ``,
    `Rules:`,
    `- Never edit, replace or remove tableau.extensions*.js.`,
    `- Read data only through the Extensions API; the app runs inside Tableau Cloud, which blocks undeclared network calls.`,
    `- Keep the change focused on the request. Don't reformat or rewrite code you aren't changing.`,
    `- Finish with one to three plain sentences: what you changed and what the user should look at. If the request is a question, just answer it.`,
    `- Publishing, packing and uploading are not your job here: the workbench's orange Publish button (top right) checks the user's Tableau site, packs the .twbx and publishes it. If asked to publish, upload, pack or deploy, say exactly that in one or two sentences and stop. Don't suggest scripts, curl or other tools.`,
    ``,
    `What the workbench shows right now:`,
    `- App: ${app.name} ${app.manifest ? app.manifest.version : ''}`,
    ctx.size ? `- Size: ${ctx.size}, ${ctx.theme || 'light'} theme, ${ctx.mode || 'authoring'} mode` : '',
    table ? `- Data: "${table.name}", ${table.rows.length} rows. Columns: ${table.columns.map((c) => `${c.name} (${c.type})`).join(', ')}` : '',
    app.encoded.length ? `- On the encodings: ${app.encoded.map((e) => e.fieldName || e.raw).join(', ')}` : '',
    ctx.ready ? `- ${ctx.ready}` : '',
    ctx.calls ? `- API calls: ${ctx.calls}` : '',
    ctx.console && ctx.console.length ? `- Console:\n${ctx.console.map((c) => `  ${c}`).join('\n')}` : '- Console: no errors or warnings',
    ctx.doctor && ctx.doctor.length ? `- Package check (dataapp doctor):\n${ctx.doctor.map((c) => `  ${c}`).join('\n')}` : '',
    files.length ? `` : '',
    files.length ? `The user attached ${files.length === 1 ? 'a file' : files.length + ' files'} for this request. Read ${files.length === 1 ? 'it' : 'them'} with the Read tool before you start (they're references, not part of the app; don't copy them into it unless asked):\n${files.map((f) => {
      if (f.shot) return `- ${f.file}  (a screenshot of the preview as it looks right now)`;
      if (!fs.statSync(f.file).isDirectory()) return `- ${f.file}`;
      const all = listTree(f.file);
      return `- ${f.file}${path.sep}  (the unpacked contents of ${f.name}, ${all.length} file${all.length === 1 ? '' : 's'}; Glob and Read what's relevant)\n${all.slice(0, 60).map((x) => `    ${x}`).join('\n')}${all.length > 60 ? `\n    …and ${all.length - 60} more` : ''}`;
    }).join('\n')}` : '',
    ``,
    `Request: ${request}`,
  ];
  return lines.filter((l) => l !== '').join('\n').replace(/\nRules:/, '\n\nRules:').replace(/\nWhat the workbench/, '\n\nWhat the workbench').replace(/\nRequest:/, '\n\nRequest:');
}

const short = (app, input = {}) => {
  const p = input.file_path || input.path || input.notebook_path;
  if (p && path.resolve(app.dir, p).startsWith(ATTACH_DIR)) return 'attachment ' + path.basename(p).replace(/^[0-9a-f]{10}-/, '');
  if (p) return path.relative(app.dir, path.resolve(app.dir, p)).split(path.sep).join('/');
  return String(input.pattern || input.query || input.description || '').slice(0, 80);
};

/**
 * Runs one request. `emit` gets { t: 'start' | 'text' | 'tool' | 'done' | 'error', ... }.
 * Resolves when the CLI exits.
 */
export async function runClaude(app, { prompt, session, ctx = {}, attachments = [] }, table, emit) {
  const files = attachmentPaths(attachments).map((f) => ({ ...f, shot: /^[0-9a-f]{10}-preview-/.test(f.id) }));
  if (running.has(app.name)) throw new Error('Claude is already working on this app');
  const st = await claudeStatus();
  if (!st.ok) throw new Error('The Claude Code CLI isn\'t installed or isn\'t on PATH. Install it with: npm install -g @anthropic-ai/claude-code, run `claude` once to sign in, then try again.');
  if (session && !/^[0-9a-f-]{36}$/i.test(session)) session = null;

  const snap = snapshot(app);
  const args = ['-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Glob,Grep,MultiEdit',
    '--disallowedTools', 'Bash,WebFetch,WebSearch,Task,NotebookEdit'];
  if (session) args.push('--resume', session);
  // The attachments folder is os.tmpdir() + constants, never user text; quoted for the
  // Windows shell because a profile path can contain spaces (it can't contain quotes).
  if (files.length) args.push('--add-dir', WIN ? `"${ATTACH_DIR}"` : ATTACH_DIR);
  // Every other argument is a constant or a validated id: safe with the Windows shell, which
  // `claude` (a .cmd shim there) needs. The request itself goes in on stdin.
  const child = spawn('claude', args, { cwd: app.dir, shell: WIN, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  running.set(app.name, child);
  child.stdin.end(brief(app, table, ctx, prompt, files));
  emit({ t: 'start', version: st.version });

  let buf = '', err = '', said = false, final = null;
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let m; try { m = JSON.parse(line); } catch { continue; }
      if (m.type === 'system' && m.subtype === 'init') emit({ t: 'session', id: m.session_id, model: m.model });
      else if (m.type === 'assistant' && m.message && Array.isArray(m.message.content)) {
        for (const b of m.message.content) {
          if (b.type === 'text' && b.text.trim()) { said = true; emit({ t: 'text', text: b.text }); }
          else if (b.type === 'tool_use') emit({ t: 'tool', name: b.name, detail: short(app, b.input) });
        }
      } else if (m.type === 'result') final = m;
    }
  });
  child.stderr.on('data', (d) => (err += d));

  const code = await new Promise((resolve) => { child.on('close', resolve); child.on('error', (e) => { err += e.message; resolve(-1); }); });
  running.delete(app.name);

  const changed = changedSince(app, snap);
  if (changed.length) { const s = undo.get(app.name) || []; s.push(snap); undo.set(app.name, s); }
  else fs.rmSync(snap.dir, { recursive: true, force: true });

  if (final && !said && final.result) emit({ t: 'text', text: final.result });
  if (final) {
    emit({ t: 'done', ok: !final.is_error, session: final.session_id, cost: final.total_cost_usd, ms: final.duration_ms, changed, undo: undoDepth(app.name) });
  } else {
    emit({ t: 'error', msg: child.dataappStopped ? 'Stopped.' : (err.trim().split('\n').slice(-3).join(' ') || `claude exited with code ${code}`), changed, undo: undoDepth(app.name) });
  }
}

export function stopClaude(name) {
  const c = running.get(name);
  if (!c) return false;
  c.dataappStopped = true;
  if (WIN) spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { windowsHide: true });
  else c.kill('SIGTERM');
  return true;
}
