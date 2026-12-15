// Where the apps are. A target can be a .twbx, one app folder (an unzipped
// .twbx: a .twb plus Packages/), or a folder holding app folders, an apps/
// folder, or .twbx files. Run with no target, the current folder is the target.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { unzip, zip } from './zip.mjs';

let REG = new Map(); // name -> { dir, origin }

export function isAppDir(d) {
  try {
    return fs.statSync(d).isDirectory() && fs.existsSync(path.join(d, 'Packages')) && fs.readdirSync(d).some((f) => f.endsWith('.twb'));
  } catch { return false; }
}

function extract(twbx, dir) {
  const entries = unzip(fs.readFileSync(twbx));
  if (!entries.some((e) => !e.name.includes('/') && e.name.endsWith('.twb'))) throw new Error(`${path.basename(twbx)} has no .twb at its top level`);
  if (!entries.some((e) => e.name.startsWith('Packages/'))) {
    throw new Error(`${path.basename(twbx)} has no Packages/ folder, so it holds no data app (a dashboard extension or plain workbook isn't one)`);
  }
  const tmp = dir + '.part-' + process.pid;
  fs.rmSync(tmp, { recursive: true, force: true });
  for (const e of entries) {
    const p = path.resolve(tmp, e.name);
    if (!p.startsWith(path.resolve(tmp) + path.sep)) throw new Error(`refusing unsafe path in archive: ${e.name}`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, e.data);
  }
  fs.renameSync(tmp, dir);
}

/** Read-only copy in the temp folder, keyed by the file's path, size and time. */
function unpackCached(twbx) {
  const st = fs.statSync(twbx);
  const key = crypto.createHash('sha1').update(path.resolve(twbx) + '|' + st.size + '|' + st.mtimeMs).digest('hex').slice(0, 16);
  const dir = path.join(os.tmpdir(), 'dataapp', 'twbx', key);
  if (!isAppDir(dir)) { fs.mkdirSync(path.dirname(dir), { recursive: true }); extract(twbx, dir); }
  return dir;
}

/** Editable copy in a folder next to the .twbx, named after it. Never overwrites. */
function unpackBeside(twbx) {
  const dir = twbx.replace(/\.twbx$/i, '');
  if (fs.existsSync(dir)) {
    if (!isAppDir(dir)) throw new Error(`${dir} already exists and isn't an app folder; move it, then run again`);
    const twbMtime = Math.max(...fs.readdirSync(dir).filter((f) => f.endsWith('.twb')).map((f) => fs.statSync(path.join(dir, f)).mtimeMs));
    const stale = fs.statSync(twbx).mtimeMs > twbMtime;
    return { dir, note: `using the existing folder ${dir}` + (stale ? ` (the .twbx is newer; delete the folder to unpack it again)` : '') };
  }
  extract(twbx, dir);
  return { dir, note: `unpacked to ${dir}` };
}

/** Finds the apps under `target` and makes them the ones listApps/readApp see. */
export function discover(target = process.cwd(), { editable = false } = {}) {
  const reg = new Map(), notes = [];
  const add = (name, dir, origin = null) => {
    let n = name, i = 2;
    while (reg.has(n)) n = `${name} (${i++})`;
    reg.set(n, { dir, origin });
  };
  const abs = path.resolve(target);
  if (!fs.existsSync(abs)) throw new Error(`nothing at ${abs}`);
  if (fs.statSync(abs).isFile()) {
    if (!/\.twbx$/i.test(abs)) throw new Error(`${path.basename(abs)} isn't a .twbx (data apps are packaged workbooks)`);
    const name = path.basename(abs).replace(/\.twbx$/i, '');
    if (editable) { const u = unpackBeside(abs); notes.push(u.note); add(name, u.dir, abs); }
    else add(name, unpackCached(abs), abs);
  } else if (isAppDir(abs)) {
    add(path.basename(abs), abs);
  } else {
    const scan = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.isDirectory() && isAppDir(path.join(d, e.name))) add(e.name, path.join(d, e.name));
      }
    };
    scan(abs);
    if (fs.existsSync(path.join(abs, 'apps'))) scan(path.join(abs, 'apps'));
    for (const f of fs.readdirSync(abs).filter((x) => /\.twbx$/i.test(x)).sort()) {
      const name = f.replace(/\.twbx$/i, '');
      if (reg.has(name)) continue; // its unpacked folder is here already
      try { add(name, unpackCached(path.join(abs, f)), path.join(abs, f)); }
      catch (e) { notes.push(`skipped ${f}: ${e.message}`); }
    }
  }
  REG = reg;
  return { apps: [...reg.keys()], notes };
}

export function listApps() { return [...REG.keys()]; }

/** { dir, origin } for an app name from the last discover(), or an app folder path. */
export function locate(name) {
  if (REG.has(name)) return REG.get(name);
  if (MOUNTED.has(name)) return MOUNTED.get(name);
  if (isAppDir(name)) return { dir: path.resolve(name), origin: null };
  const known = listApps();
  throw new Error(`no app "${name}" here` + (known.length ? ` (found: ${known.slice(0, 8).join(', ')}${known.length > 8 ? ', …' : ''})` : ''));
}

// ------------------------------------------------------------------ pack

export const SKIP = [/(^|\/)\.agents(\/|$)/, /(^|\/)node_modules(\/|$)/, /\.map$/, /(^|\/)\.DS_Store$/, /(^|\/)Thumbs\.db$/, /^fixtures\//, /(^|\/)\.git(\/|$)/, /\.part-\d+/, /(^|\/)\.env(\.[^/]*)?$/];

/** The files pack would ship (relative, forward slashes), and what it would leave out. */
export function shipList(dir) {
  const files = [], skipped = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), rel = path.relative(dir, p).split(path.sep).join('/');
      if (SKIP.some((re) => re.test(rel))) { skipped.push(rel); continue; }
      if (e.isDirectory()) walk(p); else files.push(rel);
    }
  };
  walk(dir);
  return { files, skipped };
}

// Old versions mounted read-only so the screenshot browser can render them; never listed.
const MOUNTED = new Map();
/** Unpacks a .twbx to a cached temp folder and makes it reachable at /run/<name>/. */
export function mountCopy(name, twbx) { const dir = unpackCached(twbx); MOUNTED.set(name, { dir, origin: twbx }); return dir; }

/** Zips an app folder into a .twbx, leaving out dev files. Returns what it skipped. */
export function pack(dir, out) {
  const { files, skipped } = shipList(dir);
  // the workbook first, the way Tableau writes them
  files.sort((a, b) => (b.endsWith('.twb') && !b.includes('/')) - (a.endsWith('.twb') && !a.includes('/')) || a.localeCompare(b));
  // folder entries too, as Tableau writes them
  const dirs = [...new Set(files.flatMap((f) => f.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/') + '/')))].sort();
  const entries = [
    ...files.filter((f) => !f.includes('/')),
    ...[...dirs, ...files.filter((f) => f.includes('/'))].sort(),
  ].map((name) => ({ name, data: name.endsWith('/') ? Buffer.alloc(0) : fs.readFileSync(path.join(dir, name)) }));
  const buf = zip(entries);
  // one .bak of the last pack, unless the app keeps every version in "<App> versions/"
  if (fs.existsSync(out) && !fs.existsSync(dir + ' versions')) fs.copyFileSync(out, out + '.bak');
  const tmp = out + '.part-' + process.pid;
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, out);
  return { files: files.length, bytes: buf.length, skipped };
}
