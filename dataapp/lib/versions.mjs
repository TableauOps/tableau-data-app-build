// Versions, for people who have never used git. Three ideas, nothing else:
//
//   Publish   makes a new version, with a note saying what changed
//   Versions  the list: number, when, who, what changed
//   Go back   puts an old version's files back; publishing it makes it the newest
//
// Where versions live:
//   Packages/<id>/history.json   the log, inside the app, so it travels in every
//                                .twbx (package root: packed, never served)
//   "<App> versions/"            a copy of every .twbx published from this
//                                computer, beside the app folder
// Nothing in either is ever deleted or trimmed. Going back saves the files it
// replaces first, so unpublished work is never lost either.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { unzip } from './zip.mjs';
import { pack, shipList, SKIP } from './workspace.mjs';
import { compare } from './diff.mjs';

export const HISTORY = 'history.json';
const isLog = (rel) => /^Packages\/[^/]+\/history\.json$/.test(rel);

const historyFile = (app) => app.pkgDir && path.join(app.pkgDir, HISTORY);
export const versionsDir = (app) => app.dir + ' versions';

function cmp(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); }
  return 0;
}

/** The log, oldest first. A missing file is an empty log; a broken one throws. */
export function readHistory(app) {
  const f = historyFile(app);
  if (!f || !fs.existsSync(f)) return [];
  let h;
  try { h = JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) { throw new Error(`${HISTORY} isn't valid JSON (${e.message}). Fix it by hand; dataapp never rewrites a log it can't read.`); }
  return Array.isArray(h.versions) ? h.versions : [];
}

/** Adds one entry. Returns an undo function, for when the publish it describes fails. */
export function appendHistory(app, entry) {
  const f = historyFile(app);
  if (!f) throw new Error('This app has no Packages/<id>/ folder to keep its history in.');
  const before = fs.existsSync(f) ? fs.readFileSync(f) : null;
  const versions = readHistory(app);
  versions.push(entry);
  const doc = { about: 'Every published version of this data app, oldest first. Written by dataapp on each Publish. Never trimmed.', app: app.manifest && app.manifest.id, versions };
  fs.writeFileSync(f, JSON.stringify(doc, null, 2) + '\n');
  return () => { if (before) fs.writeFileSync(f, before); else fs.rmSync(f, { force: true }); };
}

const safe = (s) => String(s).replace(/[<>:"/\\|?*\x00-\x1f]+/g, '-').trim();

/** Copies a .twbx into the versions folder. Never overwrites: a second copy of a version gets " (2)". */
export function keepCopy(app, twbx, label) {
  const dir = versionsDir(app);
  fs.mkdirSync(dir, { recursive: true });
  const base = `${safe(app.name)} ${safe(label)}`;
  let out = path.join(dir, base + '.twbx'), i = 2;
  while (fs.existsSync(out)) out = path.join(dir, `${base} (${i++}).twbx`);
  fs.copyFileSync(twbx, out);
  return out;
}

/** Local copies: { file, version, kind: 'published' | 'saved' } from the file names. */
function localCopies(app) {
  const dir = versionsDir(app);
  if (!fs.existsSync(dir)) return [];
  const pre = safe(app.name) + ' ';
  return fs.readdirSync(dir).filter((f) => f.endsWith('.twbx') && f.startsWith(pre)).map((f) => {
    const rest = f.slice(pre.length, -5);
    const m = rest.match(/^(\d+(?:\.\d+)*)( \(\d+\))?$/);
    return { file: path.join(dir, f), name: f, version: m ? m[1] : null, kind: m ? 'published' : 'saved', label: rest, mtime: fs.statSync(path.join(dir, f)).mtime.toISOString() };
  });
}

/**
 * Every version, newest first: what the log says, plus where a copy of it is.
 * [{ version, publishedAt, by, note, where, wentBackTo, local: file|null }]
 * Saved-before-going-back copies come back separately as `saved`.
 */
export function listVersions(app) {
  const log = readHistory(app);
  const copies = localCopies(app);
  const pub = copies.filter((c) => c.kind === 'published');
  const rows = log.map((e) => ({ ...e, local: (pub.find((c) => c.version === e.version) || {}).file || null, shot: fs.existsSync(detailFile(app, e.version, 'png')) }));
  // copies the log doesn't know about (older than history.json, or published from a copy of the folder)
  for (const c of pub) if (!log.some((e) => e.version === c.version)) rows.push({ version: c.version, publishedAt: c.mtime, by: null, note: '(not in the log: a copy from this computer)', local: c.file });
  rows.sort((a, b) => cmp(b.version, a.version) || String(b.publishedAt).localeCompare(String(a.publishedAt)));
  return {
    current: app.manifest && app.manifest.version,
    basedOn: readWorking(app).basedOn || null,
    versions: rows,
    saved: copies.filter((c) => c.kind === 'saved').sort((a, b) => b.mtime.localeCompare(a.mtime)),
    folder: versionsDir(app),
  };
}

// After Go back, the folder holds an old version's files: remember which, so the version list
// can draw the unpublished work coming off that version, and the next publish says "went back to".
const workingFile = (app) => path.join(versionsDir(app), '.working.json');
export function readWorking(app) { try { return JSON.parse(fs.readFileSync(workingFile(app), 'utf8')); } catch { return {}; } }
export function clearWorking(app) { fs.rmSync(workingFile(app), { force: true }); }

/** Merges fields into the newest log entry (the workbook id Tableau only hands back after publishing). */
export function patchLast(app, fields) {
  const f = historyFile(app);
  const versions = readHistory(app);
  if (!versions.length) return;
  Object.assign(versions[versions.length - 1], fields);
  const doc = JSON.parse(fs.readFileSync(f, 'utf8'));
  doc.versions = versions;
  fs.writeFileSync(f, JSON.stringify(doc, null, 2) + '\n');
}

// ------------------------------------------------------------------ what changed

/** What would ship now: rel path -> bytes (the log itself left out, it always differs). */
export function currentFiles(app) {
  const m = new Map();
  for (const rel of shipList(app.dir).files) if (!isLog(rel)) m.set(rel, fs.readFileSync(path.join(app.dir, rel)));
  return m;
}
/** The same for a kept .twbx. */
export function copyFiles(twbx) {
  const m = new Map();
  for (const e of unzip(fs.readFileSync(twbx))) if (!isLog(e.name)) m.set(e.name, e.data);
  return m;
}
/** One fingerprint for a set of files: equal means nothing that ships has changed. */
export function contentHash(files) {
  const h = crypto.createHash('sha256');
  for (const k of [...files.keys()].sort()) h.update(k + '\0' + crypto.createHash('sha256').update(files.get(k)).digest('hex') + '\n');
  return h.digest('hex').slice(0, 24);
}

/** The newest version in the log that has a copy on this computer. */
function baseVersion(app) {
  const v = listVersions(app);
  const log = readHistory(app);
  const last = log[log.length - 1];
  const row = last && v.versions.find((r) => r.version === last.version && r.local);
  return { last, row: row || null };
}

/**
 * Everything that changed since the last published version, file by file and line by line.
 * { base: { version, note } | null, files, totals, hash }
 */
export function changesSince(app) {
  const now = currentFiles(app);
  const { last, row } = baseVersion(app);
  const before = row ? copyFiles(row.local) : new Map();
  const c = compare(before, now);
  return { base: last ? { version: last.version, note: last.note, publishedAt: last.publishedAt, local: Boolean(row) } : null, ...c, hash: contentHash(now) };
}

/**
 * Where this folder stands against its last publish, from this computer's point of view.
 * never: no versions yet · synced: same files as the last version · changed: edited since.
 * (Whether Tableau has something newer is a separate, online check: cloudStatus in tableau.mjs.)
 */
export function syncState(app) {
  let log;
  try { log = readHistory(app); } catch (e) { return { state: 'broken', error: e.message }; }
  const last = log[log.length - 1];
  if (!last) return { state: 'never' };
  let hash;
  try { hash = contentHash(currentFiles(app)); } catch { return { state: 'unknown', last: last.version }; }
  let then = last.contentHash;
  if (!then) { const { row } = baseVersion(app); if (row) then = contentHash(copyFiles(row.local)); }
  return {
    state: !then ? 'unknown' : then === hash ? 'synced' : 'changed',
    last: last.version, lastAt: last.publishedAt, lastBy: last.by || null,
    workbookId: last.workbookId || null, site: last.site || null,
  };
}

// ------------------------------------------------------------------ details kept beside each copy
// "<App> <version>.changes.json" (the full line-by-line changes and the long note) and
// "<App> <version>.png" (how it looked). Next to the .twbx, never inside it.
export function detailFile(app, version, ext) { return path.join(versionsDir(app), `${safe(app.name)} ${safe(version)}.${ext}`); }
export function saveDetails(app, version, { changes, shot }) {
  fs.mkdirSync(versionsDir(app), { recursive: true });
  if (changes) fs.writeFileSync(detailFile(app, version, 'changes.json'), JSON.stringify(changes, null, 1));
  if (shot && fs.existsSync(shot)) fs.copyFileSync(shot, detailFile(app, version, 'png'));
}
export function readDetails(app, version) {
  const f = detailFile(app, version, 'changes.json');
  const shot = detailFile(app, version, 'png');
  let changes = null;
  try { changes = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { /* none kept */ }
  return { changes, shot: fs.existsSync(shot) ? shot : null };
}

/** Keeps (does not touch): the log, notes, fixtures, git. Everything pack would ship is replaced. */
const keep = (rel) => SKIP.some((re) => re.test(rel));

/**
 * Puts the files of `version` back in the app folder. First saves what is there now
 * into the versions folder, so nothing is lost. The log stays as it is, and the version
 * number stays the current one, so the next Publish moves forward from there.
 * Returns { from, restored, saved, files }.
 */
export function goBack(app, version, { reread, setVersion }) {
  const row = listVersions(app).versions.find((v) => v.version === version && v.local);
  if (!row) throw new Error(`No copy of ${version} on this computer. Versions published from here are in "${path.basename(versionsDir(app))}".`);
  const entries = unzip(fs.readFileSync(row.local));
  if (!entries.some((e) => !e.name.includes('/') && e.name.endsWith('.twb'))) throw new Error(`${path.basename(row.local)} has no workbook in it.`);
  const current = app.manifest && app.manifest.version;
  const histFile = historyFile(app);
  const histNow = histFile && fs.existsSync(histFile) ? fs.readFileSync(histFile) : null;

  // 1. save what is here now (it may hold unpublished work)
  const stamp = new Date().toLocaleString('sv-SE', { timeZone: 'America/Denver' }).replace(/:/g, '.').slice(0, 16);
  const tmp = path.join(versionsDir(app), `.part-${process.pid}.twbx`);
  fs.mkdirSync(versionsDir(app), { recursive: true });
  pack(app.dir, tmp);
  const saved = keepCopy(app, tmp, `${current} before going back to ${version} ${stamp} MT`);
  fs.rmSync(tmp, { force: true });

  // 2. remove every file pack would ship, then write the old version's files
  const root = path.resolve(app.dir);
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), rel = path.relative(root, p).split(path.sep).join('/');
      if (keep(rel) || (histFile && path.resolve(p) === path.resolve(histFile))) continue;
      if (e.isDirectory()) { walk(p); if (!fs.readdirSync(p).length) fs.rmdirSync(p); } else fs.rmSync(p);
    }
  };
  walk(root);
  for (const e of entries) {
    const p = path.resolve(root, e.name);
    if (!p.startsWith(root + path.sep)) throw new Error(`refusing unsafe path in ${path.basename(row.local)}: ${e.name}`);
    if (e.name.split('/').pop() === HISTORY && e.name.startsWith('Packages/')) continue; // the log moves forward, never back
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, e.data);
  }
  if (histNow && histFile) { fs.mkdirSync(path.dirname(histFile), { recursive: true }); fs.writeFileSync(histFile, histNow); }

  // 3. keep numbers moving forward: the old files carry the current version number
  fs.writeFileSync(workingFile(app), JSON.stringify({ basedOn: version, at: new Date().toISOString() }) + '\n');
  const back = reread();
  const old = back.manifest && back.manifest.version;
  if (current && old && old !== current) setVersion(back, old, current);
  return { from: current, restored: version, saved, files: entries.length };
}
