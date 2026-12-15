// Reads what the workbench and doctor need out of a data app folder: the .twb's
// data sources and encoded fields, the package (manifest, .trex, index.html).
// Regex over the XML on purpose: these files are machine-written and stable,
// and a DOM parser would be the tool's only dependency.
import fs from 'node:fs';
import path from 'node:path';
import { locate } from './workspace.mjs';

export { listApps } from './workspace.mjs';

const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\s${name}='([^']*)'`)) || tag.match(new RegExp(`\\s${name}="([^"]*)"`));
  return m ? m[1].replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&') : null;
};

/** Everything dataapp needs from one app: by name from the last discover(), or a folder path. */
export function readApp(name) {
  const { dir, origin } = locate(name);
  if (path.isAbsolute(name)) name = path.basename(dir);
  const twbFile = fs.readdirSync(dir).find((f) => f.endsWith('.twb'));
  const twb = twbFile ? fs.readFileSync(path.join(dir, twbFile), 'utf8') : '';
  const pkgRoot = path.join(dir, 'Packages');
  const pkgName = fs.existsSync(pkgRoot) ? fs.readdirSync(pkgRoot).find((f) => fs.statSync(path.join(pkgRoot, f)).isDirectory()) : null;
  const pkgDir = pkgName ? path.join(pkgRoot, pkgName) : null;
  const read = (p) => (p && fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null);
  let manifest = null, manifestError = null;
  const mraw = pkgDir && read(path.join(pkgDir, 'manifest.json'));
  if (mraw) { try { manifest = JSON.parse(mraw); } catch (e) { manifestError = e.message; } }
  const trexDir = pkgDir && path.join(pkgDir, 'extensions');
  const trexFile = trexDir && fs.existsSync(trexDir) ? fs.readdirSync(trexDir).find((f) => f.endsWith('.trex')) : null;
  const trex = trexFile ? read(path.join(trexDir, trexFile)) : null;

  return {
    name, dir, origin, twbFile, twb, pkgName, pkgDir,
    contentDir: pkgDir && path.join(pkgDir, 'content'),
    manifest, manifestError, trex, trexFile,
    datasources: twb ? datasources(twb) : [],
    encoded: twb ? encodedFields(twb) : [],
    addIns: twb ? [...twb.matchAll(/<add-in [^>]*>/g)].map((m) => ({ id: attr(m[0], 'add-in-id'), version: attr(m[0], 'extension-version') })) : [],
    wsExtensions: twb ? [...twb.matchAll(/<worksheet-extension [^>]*>/g)].map((m) => ({ id: attr(m[0], 'id'), version: attr(m[0], 'extension-version') })) : [],
  };
}

/** Top-level <datasource> definitions: name, caption, and where the rows live. */
function datasources(twb) {
  const top = twb.split('<worksheets>')[0];
  const out = [];
  for (const m of top.matchAll(/<datasource (?=[^>]*inline=)[^>]*>[\s\S]*?\n    <\/datasource>/g)) {
    const block = m[0], open = block.match(/<datasource [^>]*>/)[0];
    const name = attr(open, 'name'), caption = attr(open, 'caption') || name;
    if (name === 'Parameters') continue;
    const csvs = [...block.matchAll(/<connection class='textscan'[^>]*>/g)].map((c) => path.posix.join(attr(c[0], 'directory') || '', attr(c[0], 'filename') || ''));
    const hypers = [...block.matchAll(/<connection [^>]*class='hyper'[^>]*>/g)].map((c) => attr(c[0], 'dbname')).filter(Boolean);
    const proxy = block.match(/<connection [^>]*class='sqlproxy'[^>]*>/);
    const cols = [...block.matchAll(/<column [^>]*>/g)].map((c) => ({ name: (attr(c[0], 'name') || '').replace(/^\[|\]$/g, ''), caption: attr(c[0], 'caption'), datatype: attr(c[0], 'datatype') }))
      .filter((c) => c.name && !c.name.startsWith(':'));
    out.push({
      name, caption,
      kind: csvs.length ? 'csv' : hypers.length ? 'hyper' : proxy ? 'published' : 'other',
      csvs, hypers,
      published: proxy ? { server: attr(proxy[0], 'server'), dbname: attr(proxy[0], 'dbname') } : null,
      columns: cols,
    });
  }
  return out;
}

const AGG = { sum: 'SUM', avg: 'AVG', cnt: 'COUNT', ctd: 'COUNTD', min: 'MIN', max: 'MAX', med: 'MEDIAN', attr: 'ATTR' };

/** Fields on the data app's encodings, in order: [ds].[deriv:Field:kind]. */
function encodedFields(twb) {
  const enc = twb.match(/<encodings>[\s\S]*?<\/encodings>/);
  if (!enc) return [];
  return [...enc[0].matchAll(/<custom [^>]*>/g)].map((m) => {
    const col = attr(m[0], 'column') || '';
    const mm = col.match(/^\[([^\]]+)\]\.\[([a-z]+):(.+):([a-z]+)\]$/);
    if (!mm) return { raw: col, encodingId: attr(m[0], 'encoding-id') };
    const [, ds, deriv, field] = mm;
    const agg = AGG[deriv] || null;
    return {
      ds, field, deriv, encodingId: attr(m[0], 'encoding-id'),
      agg,
      fieldName: agg ? `${agg}(${field})` : deriv === 'none' ? field : `${deriv.toUpperCase()}(${field})`,
    };
  });
}
