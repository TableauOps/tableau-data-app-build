// dataapp doctor: the checks that would have caught each "it won't open" we hit,
// before anything is uploaded. Every finding names the file and the fix.
import fs from 'node:fs';
import path from 'node:path';

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

export function doctor(app) {
  const f = [];
  // tab: 'package' (will it load and run) or 'security' (what it talks to, ships and keeps)
  const add = (level, check, msg, fix, tab = 'package') => f.push({ level, check, msg, fix, tab });
  const id = app.manifest && app.manifest.id, ver = app.manifest && app.manifest.version;

  // --- package identity: the "add-in not declared" / version-mismatch family
  if (!app.twbFile) add('fail', 'workbook', 'No .twb in the app folder.', 'The workbook is what Tableau opens; package_twbx needs it.');
  if (!app.pkgDir) add('fail', 'package', 'No Packages/<id>/ folder.', 'Scaffold with scaffold-data-app or copy an existing app.');
  if (app.manifestError) add('fail', 'manifest', `manifest.json is not valid JSON: ${app.manifestError}`, 'Fix the JSON.');
  else if (app.pkgDir && !app.manifest) add('fail', 'manifest', 'manifest.json is missing.', 'Add {"id","version","name"}.');
  if (app.pkgDir && app.pkgName !== id && id) add('fail', 'manifest', `Package folder "${app.pkgName}" ≠ manifest id "${id}".`, 'Rename the folder or the id so they match.');
  const trexId = app.trex && (app.trex.match(/<worksheet-extension id="([^"]+)"/) || [])[1];
  const trexVer = app.trex && (app.trex.match(/<worksheet-extension [^>]*extension-version="([^"]+)"/) || [])[1];
  if (app.pkgDir && !app.trex) add('fail', 'trex', 'No extensions/*.trex in the package.', 'The .trex declares the viz extension; without it Tableau says the add-in is not declared.');
  if (trexId && id && trexId !== id) add('fail', 'trex', `.trex id "${trexId}" ≠ manifest id "${id}".`, 'Make them identical.');
  if (trexVer && ver && trexVer !== ver) add('fail', 'trex', `.trex version ${trexVer} ≠ manifest ${ver}.`, 'Bump both together.');
  for (const a of app.addIns) {
    if (id && a.id !== id) add('fail', 'twb', `Workbook add-in "${a.id}" ≠ package "${id}".`, 'The sheet points at a package that is not in this .twbx: "add-in is not declared".');
    if (ver && a.version !== ver) add('warn', 'twb', `Workbook add-in pinned to ${a.version}, package is ${ver}.`, 'Bump extension-version in the .twb so Cloud loads the new build.');
  }
  for (const w of app.wsExtensions) if (ver && w.version !== ver) add('warn', 'twb', `<worksheet-extension> says ${w.version}, package is ${ver}.`, 'Bump it with the manifest.');
  if (app.twb && !app.addIns.length) add('fail', 'twb', 'No sheet uses a data app (no <add-in> on any worksheet).', 'Put the viz extension on a sheet\'s Marks card.');

  // --- content
  const idx = app.contentDir && path.join(app.contentDir, 'index.html');
  const html = idx && fs.existsSync(idx) ? fs.readFileSync(idx, 'utf8') : null;
  if (app.pkgDir && !html) add('fail', 'content', 'content/index.html is missing.', 'The .trex source-location points at index.html.');
  if (html) {
    const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]).filter((r) => !/^(https?:|data:|#|\/\/)/.test(r));
    const lib = refs.find((r) => /tableau\.extensions[^/]*\.js$/.test(r));
    if (!lib) add('fail', 'content', 'index.html never loads the Tableau Extensions library.', 'Add <script src="src/tableau.extensions.1.latest.min.js"> before your app script.');
    const firstApp = refs.findIndex((r) => /\.js$/.test(r) && r !== lib);
    if (lib && firstApp >= 0 && firstApp < refs.indexOf(lib)) add('fail', 'content', `${refs[firstApp]} loads before the Extensions library.`, 'tableau is undefined at that point; move the library first.');
    for (const r of refs) {
      if (r === lib) continue;
      if (!fs.existsSync(path.join(app.contentDir, r.split('?')[0]))) add('fail', 'content', `index.html references ${r}, which is not in the package.`, 'It will 404 inside Tableau.');
    }
    if (lib && !fs.existsSync(path.join(app.contentDir, lib))) add('info', 'content', `${lib} is not in the workspace.`, 'Fine if your builder injects it (package_twbx does); dataapp dev serves its own.');
  }
  const files = walk(app.contentDir || '');
  const js = files.filter((p) => p.endsWith('.js') && !/tableau\.extensions/.test(p));
  const src = js.map((p) => ({ p, s: fs.readFileSync(p, 'utf8') }));

  // --- performance lints (the "takes forever to load" family)
  for (const { p, s } of src) {
    const rel = path.relative(app.contentDir, p).replace(/\\/g, '/');
    if (/getSummaryDataAsync\s*\(/.test(s)) add('warn', 'perf', `${rel}: getSummaryDataAsync reads everything in one call.`, 'Use getSummaryDataReaderAsync and page it.');
    if (/getLogicalTableDataAsync\s*\(/.test(s) && !/maxRows/.test(s)) add('warn', 'perf', `${rel}: getLogicalTableDataAsync with no maxRows.`, 'Use getLogicalTableDataReaderAsync for big tables.');
    for (const m of s.matchAll(/get(?:Summary|LogicalTable|UnderlyingTable)DataReaderAsync\s*\(([^)]*)\)/g)) {
      const n = (m[1].match(/\b(\d{2,6})\b/) || [])[1];
      if (n && Number(n) < 10000) add('info', 'perf', `${rel}: reader pages ${n} rows at a time.`, '10,000 is the max page size; fewer pages = fewer round trips.');
    }
    if (/getAllPagesAsync\s*\(\s*\)/.test(s) && /LogicalTable/.test(s)) add('info', 'perf', `${rel}: getAllPagesAsync() on a logical table fetches pages one by one.`, 'getPageAsync with a few pages in flight is several times faster on large sources.');
    if (/LogicalTableData/.test(s) && !/columnsToInclude/.test(s)) add('info', 'perf', `${rel}: reads every column of the logical table.`, 'Pass columnsToIncludeById with only the columns you use.');
    if (/DataReaderAsync|DataAsync/.test(s) && !/only-native-values|OnlyNativeValues/.test(s)) add('info', 'perf', `${rel}: asks for formatted values too.`, "includeDataValuesOption: 'only-native-values' halves the payload when you format yourself.");
    if (/saveAsync\s*\(/.test(s) && !/authoring/.test(s)) add('warn', 'settings', `${rel}: settings.saveAsync without an authoring-mode check.`, 'Viewers can\'t save settings; Tableau rejects it.');
  }

  const big = files.filter((p) => fs.statSync(p).size > 5e6);
  for (const b of big) add('warn', 'size', `${path.relative(app.contentDir, b)} is ${(fs.statSync(b).size / 1e6).toFixed(1)} MB.`, 'Every viewer downloads it on load.');

  // --- data
  for (const d of app.datasources) {
    for (const c of d.csvs) if (!fs.existsSync(path.join(app.dir, c))) add('fail', 'data', `Data source "${d.caption}" points at ${c}, which is missing.`, 'Package the file or repoint the connection.');
    for (const h of d.hypers) if (!fs.existsSync(path.join(app.dir, h))) add('fail', 'data', `Extract ${h} is missing.`, 'Rebuild the extract or repoint.');
    if (d.kind === 'published') add('info', 'data', `"${d.caption}" is published on ${d.published.server}.`, 'Cloud rebinds pod/site on upload; the content URL (' + d.published.dbname + ') must exist on the target site.');
  }
  const dsNames = new Set(app.datasources.map((d) => d.name));
  for (const e of app.encoded) if (e.ds && !dsNames.has(e.ds)) add('fail', 'encodings', `Encoding uses ${e.fieldName} from "${e.ds}", which isn't defined in the workbook.`, 'Re-add the field to the Marks card.');
  if (app.twb && !app.encoded.length) add('note', 'encodings', 'No fields on the data app\'s encodings.', 'Fine if it reads logical tables; summary data will be empty.');

  if (app.pkgDir) add('note', 'platform', 'Data apps run only on Tableau Cloud with the site\'s Packages setting on.', 'Desktop and Public can\'t open them yet; upload in the browser.');
  security(app, html, files, src, (level, check, msg, fix) => add(level, check, msg, fix, 'security'));

  const tally = (tab) => f.filter((x) => !tab || x.tab === tab).reduce((a, x) => (a[x.level] = (a[x.level] || 0) + 1, a), {});
  // --- version history (never blocks: an app with no log yet just hasn't been published from dataapp)
  const hf = app.pkgDir && path.join(app.pkgDir, 'history.json');
  if (hf && fs.existsSync(hf)) {
    let h = null;
    try { h = JSON.parse(fs.readFileSync(hf, 'utf8')); } catch (e) { add('warn', 'history', `history.json isn't valid JSON (${e.message}).`, 'Fix it by hand. dataapp won\'t add versions to a log it can\'t read, so Publish stops until then.'); }
    const top = h && Array.isArray(h.versions) && h.versions.length ? h.versions[h.versions.length - 1].version : null;
    if (top && ver && top !== ver) add('info', 'history', `The version list ends at ${top}, the package says ${ver}.`, 'Fine after a hand edit; the next Publish records the version it ships.');
  } else if (app.pkgDir) add('note', 'history', 'No version list yet.', 'The first Publish from the workbench starts Packages/<id>/history.json.');

  const counts = tally();
  return { app: app.name, version: ver || null, findings: f, counts, byTab: { package: tally('package'), security: tally('security') }, ok: !counts.fail };
}

// ------------------------------------------------------------------ privacy & security
// What a reviewer or site admin asks before letting a data app onto a site:
// what does it talk to, what data travels inside the workbook, what does it keep,
// and is anything in it that shouldn't be.

// Column names that usually mean a person. Area-level fields (postal code, city) alone are not.
const PERSONAL = /e-?mail|user ?name|full ?name|first ?name|last ?name|surname|(?:customer|contact|employee|person|patient|student|member|client|owner) ?name|phone|mobile|street|home ?address|mailing ?address|ip ?address|\bssn\b|social security|birth ?date|date of birth|\bdob\b|salary|wage|passport|driver.?s? licen|credit ?card|card ?number|iban|bank ?account|diagnos|medical/i;
const VENDORED = /(?:^|[\\/])(?:d3|three|chart|plotly|echarts|vega|lodash|jquery|react|vue|papaparse|moment|dayjs)[\w.-]*\.js$|\.min\.js$/i;
const SECRETS = [
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/, 'an API key (sk-…)'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'an AWS access key'],
  [/\bgh[pousr]_[A-Za-z0-9]{36,}\b/, 'a GitHub token'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'a Slack token'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'a Google API key'],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, 'a private key'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'a signed token (JWT)'],
  [/\b(?:api[_-]?key|apikey|secret|client[_-]?secret|access[_-]?token|auth[_-]?token|password|passwd)\b\s*[:=]\s*['"`][^'"`\s]{8,}['"`]/i, 'a hard-coded key, token or password'],
];

function security(app, html, files, src, add) {
  const rel = (p) => path.relative(app.contentDir, p).replace(/\\/g, '/');
  const text = [...src.map(({ p, s }) => ({ p, s })), ...files.filter((p) => /\.(css|html?)$/i.test(p)).map((p) => ({ p, s: fs.readFileSync(p, 'utf8') }))];

  // 1. Who it talks to. Requests in code, resources in markup and styles. Plain links
  //    (<a href>, window.open) only leave when someone clicks, so they're listed apart.
  const origins = new Map(), links = new Map();
  const host = (u) => u.replace(/^ws/, 'http').match(/^https?:\/\/[^/'"`\s)?#]+/)[0];
  const URL_ = `['"\`]((?:https?|wss?):\\/\\/[^'"\`\\s)]+)`;
  for (const { p, s } of text) {
    const isHtml = /\.html?$/i.test(p), isCss = /\.css$/i.test(p);
    const req = isHtml ? new RegExp(`<(?:script|img|iframe|link|source|audio|video|embed|object)\\b[^>]*?\\b(?:src|href|data)\\s*=\\s*${URL_}`, 'gi')
      : isCss ? new RegExp(`(?:url\\(|@import)\\s*['"]?((?:https?):\\/\\/[^'"\\s)]+)`, 'gi')
      : new RegExp(`(?:fetch|import|WebSocket|EventSource|sendBeacon|(?<!window)\\.open|\\.src\\s*=|url\\()\\s*\\(?\\s*${URL_}`, 'g');
    for (const m of s.matchAll(req)) { const o = host(m[1]); if (!origins.has(o)) origins.set(o, rel(p)); }
    const lk = isHtml ? new RegExp(`<a\\b[^>]*?\\bhref\\s*=\\s*${URL_}`, 'gi') : isCss ? null : new RegExp(`(?:window\\.open|location\\.href\\s*=|href\\s*[:=])\\s*\\(?\\s*${URL_}`, 'g');
    if (lk) for (const m of s.matchAll(lk)) { const o = host(m[1]); if (!origins.has(o) && !links.has(o)) links.set(o, rel(p)); }
  }
  for (const [o, where] of links) if (!origins.has(o)) add('info', 'links', `Links out to ${o} (${where}).`, 'Only a click leaves Tableau; no data is sent with it unless the link carries it in the address.');
  const req = String((app.manifest && app.manifest.requestedOrigins) || '').split(/\s+/).filter(Boolean).map((o) => o.replace(/\/+$/, ''));
  if (!origins.size && !req.length) add('ok', 'network', 'Talks to no outside sites. Data stays between the viewer\'s browser and Tableau.', '');
  for (const [o, where] of origins) {
    if (req.some((r) => r === o || o.endsWith(r.replace(/^\*\./, '.').replace(/^https?:\/\//, '')))) add('info', 'network', `Sends requests to ${o} (${where}), declared in requestedOrigins.`, 'Anything the app sends there leaves Tableau. Make sure no viewer data goes with it unless you mean it to.');
    else add('warn', 'network', `${where} calls ${o}, which isn't declared in requestedOrigins.`, 'Tableau blocks undeclared origins. Declare it (and have an admin allow it), or bundle the file into the package.');
  }
  for (const r of req) if (![...origins.keys()].some((o) => o === r || o.endsWith(r.replace(/^\*\./, '.').replace(/^https?:\/\//, '')))) add('info', 'network', `requestedOrigins lists ${r}, but no code calls it.`, 'Remove it so admins aren\'t asked to allow more than the app uses.');

  // 2. Secrets that would ship to every viewer.
  for (const { p, s } of text) {
    for (const [re, what] of SECRETS) {
      const m = s.match(re);
      if (m) { add('fail', 'secrets', `${rel(p)} contains what looks like ${what}: ${m[0].slice(0, 12)}…`, 'Everything in the package is readable by anyone who opens the workbook. Remove it and rotate it; a data app should read data through Tableau, not with its own keys.'); break; }
    }
  }

  // 3. Data that travels inside the workbook (anyone who can download the .twbx gets every row).
  for (const d of app.datasources) {
    if (d.kind !== 'csv' && d.kind !== 'hyper') {
      if (d.kind === 'published') add('ok', 'data', `"${d.caption}" is read live from a published data source.`, 'Viewers see only rows their Tableau permissions allow; nothing is copied into the workbook.');
      continue;
    }
    const filesIn = [...d.csvs, ...d.hypers].map((x) => path.join(app.dir, x)).filter((x) => fs.existsSync(x));
    const bytes = filesIn.reduce((a, x) => a + fs.statSync(x).size, 0);
    let rows = null;
    if (d.csvs.length && filesIn[0] && bytes < 200e6) rows = Math.max(0, fs.readFileSync(filesIn[0], 'utf8').split(/\r?\n/).filter(Boolean).length - 1);
    const personal = [...new Set(d.columns.map((c) => c.caption || c.name))].filter((n) => PERSONAL.test(n));
    const size = `${rows != null ? rows.toLocaleString('en-US') + ' rows, ' : ''}${(bytes / 1e6).toFixed(1)} MB`;
    if (personal.length) add('warn', 'data', `"${d.caption}" is embedded in the workbook (${size}) and has columns that look personal: ${personal.slice(0, 6).join(', ')}${personal.length > 6 ? '…' : ''}.`, 'Anyone who can download the workbook gets every row, whatever the view shows. Drop or mask those columns, or publish the data source with row-level security and connect to it instead.');
    else add('info', 'data', `"${d.caption}" is embedded in the workbook (${size}).`, 'Anyone who can download the workbook gets every row, whatever the view shows.');
  }

  // 4. What it keeps, and where.
  for (const { p, s } of src) {
    if (/\b(?:localStorage|sessionStorage|indexedDB)\b/.test(s)) add('info', 'storage', `${rel(p)} stores data in the viewer's browser.`, 'It stays on that device after they leave. Keep it to preferences, not rows from the data.');
    if (/settings\s*\.\s*set\s*\(/.test(s) && /saveAsync/.test(s)) add('info', 'storage', `${rel(p)} saves settings into the workbook.`, 'Saved settings travel with the workbook to everyone who opens or downloads it. Don\'t put data or anything personal there.');
    if (/\bconsole\.(?:log|info|debug|table)\s*\(/.test(s) && /\b(?:rows|data|records|table)\b/.test(s)) add('info', 'logging', `${rel(p)} logs to the browser console.`, 'Logged rows show up in any viewer\'s dev tools. Fine while building; trim before sharing.');
  }

  // 5. Code that's harder to trust.
  for (const { p, s } of src) {
    if (/\beval\s*\(|new\s+Function\s*\(/.test(s)) {
      if (VENDORED.test(p)) add('info', 'code', `${rel(p)} (a bundled library) builds code from strings internally.`, 'Common in libraries like D3. Fine unless your site enforces a strict Content Security Policy.');
      else add('warn', 'code', `${rel(p)} runs code from strings (eval or new Function).`, 'Reviewers flag it, and it fails under a strict Content Security Policy. Use plain functions.');
    }
    if (/window\.open\s*\(/.test(s)) add('info', 'code', `${rel(p)} opens new windows.`, 'Works only if an admin turns on "Allow Packaged Extensions to trigger popups" (Settings › Packages).');
  }
  if (html && /<script[^>]+src=["']https?:/i.test(html)) add('warn', 'code', 'index.html loads a script from another site.', 'That site can change what runs inside your viewers\' Tableau. Copy the library into the package.');

  // 6. Files that would ship but shouldn't.
  const leftovers = walk(app.dir).filter((p) => /[\\/](\.agents|node_modules|\.git)[\\/]|\.DS_Store$|\.map$|\.env(\.|$)/.test(p));
  if (leftovers.length) add('warn', 'shipping', `${leftovers.length} dev file${leftovers.length > 1 ? 's' : ''} would ship inside the workbook (e.g. ${path.relative(app.dir, leftovers[0]).replace(/\\/g, '/')}).`, 'Notes, source maps and .env files are readable by anyone with the workbook. dataapp pack leaves them out; other packagers may not.');
}
