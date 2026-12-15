// Connect, check and publish to Tableau Cloud over the REST API.
//
// Connection: the site URL (any page URL from the site works) plus a personal
// access token, saved to ~/.dataapp/connection.json (owner-only on macOS/Linux).
// Every check signs in fresh and signs out after, so a saved token is only
// ever used for the call in hand.
//
// What has to be true for a data app to publish and run, and how each is checked:
//   server version   GET  /api/{v}/serverinfo (no sign-in)          >= 2026.3.0
//   credentials      POST /api/{v}/auth/signin                       token + site
//   site role        GET  /sites/{site}/users/{me}                   Explorer (can publish) or higher
//   Packages on      GET  /api/exp/sites/{site}/packages/allowed-origins   200 only when on
//   allowed origins  same call                                       covers manifest requestedOrigins
//   destination      personalSpace / projects / project permissions  Write (publish) for you
//   same name        GET  /sites/{site}/workbooks?filter=name:eq:    replace, with a version bump
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pack } from './workspace.mjs';

const MIN_VERSION = '2026.3.0';
const CAN_PUBLISH = new Set(['Creator', 'ExplorerCanPublish', 'SiteAdministratorCreator', 'SiteAdministratorExplorer', 'ServerAdministrator', 'SiteAdministrator', 'Publisher']);
const ADMIN = new Set(['SiteAdministratorCreator', 'SiteAdministratorExplorer', 'ServerAdministrator', 'SiteAdministrator']);
const ROLE_LABEL = {
  Creator: 'Creator', ExplorerCanPublish: 'Explorer (can publish)', Explorer: 'Explorer', Viewer: 'Viewer', Unlicensed: 'Unlicensed',
  SiteAdministratorCreator: 'Site Administrator Creator', SiteAdministratorExplorer: 'Site Administrator Explorer', ServerAdministrator: 'Server Administrator',
};
const CHUNK = 64 * 1024 * 1024;

// ------------------------------------------------------------------ saved connection
const CONF_DIR = process.env.DATAAPP_HOME || path.join(os.homedir(), '.dataapp');
const CONF = path.join(CONF_DIR, 'connection.json');

export function loadConnection() {
  try { return JSON.parse(fs.readFileSync(CONF, 'utf8')); } catch { return null; }
}
export function saveConnection(c) {
  fs.mkdirSync(CONF_DIR, { recursive: true });
  fs.writeFileSync(CONF, JSON.stringify(c, null, 2), { mode: 0o600 });
  try { fs.chmodSync(CONF, 0o600); } catch { /* Windows: the file lives in the user's own profile */ }
}
export function forgetConnection() { fs.rmSync(CONF, { force: true }); }
/** The saved connection without its secret, for the page. */
export function publicConnection(c = loadConnection()) {
  return c ? { host: c.host, site: c.site, patName: c.patName, user: c.user || null, siteName: c.siteName || null } : null;
}

/** "https://10ax.online.tableau.com/#/site/acme/home" -> { host, site: 'acme' }. */
export function parseSiteUrl(input) {
  const s = String(input || '').trim();
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); } catch { throw new Error('That isn\'t a URL. Paste the address of any page on your Tableau site.'); }
  const m = (u.hash + u.pathname).match(/(?:#?\/site\/|\/t\/)([^/?#]+)/);
  if (!m) throw new Error('That URL has no site in it. Open any page on your Tableau Cloud site and paste its address (it contains /site/your-site/).');
  return { host: u.origin, site: decodeURIComponent(m[1]) };
}

/**
 * Pod and site typed separately. The pod can be "10ax", "10ax.online.tableau.com",
 * a full URL, or a Tableau Server host; the site is the name in /site/<name>/.
 * A full page address pasted into either one wins.
 */
export function parsePodSite(pod, site) {
  for (const v of [pod, site]) { if (/^\s*(https?:\/\/)?[\w-]+(\.[\w-]+)+[^#]*#?\/(site|t)\//i.test(String(v || ''))) return parseSiteUrl(v); }
  let p = String(pod || '').trim().replace(/\/+$/, '');
  if (!p) throw new Error('Enter your pod, the start of your Tableau Cloud address, like 10ax.online.tableau.com.');
  if (/^[\w-]+$/.test(p) && !/^localhost$/i.test(p)) p += '.online.tableau.com';
  let u;
  try { u = new URL(/^https?:\/\//i.test(p) ? p : 'https://' + p); } catch { throw new Error('That pod isn\'t a web address. It looks like 10ax.online.tableau.com.'); }
  const s = String(site || '').trim().replace(/^#?\/?(site|t)\//, '').replace(/[/?#].*$/, '');
  if (!s && /online\.tableau\.com$/i.test(u.hostname)) throw new Error('Enter your site name: it\'s the part after /site/ in your Tableau Cloud address.');
  return { host: u.origin, site: decodeURIComponent(s) };
}

// ------------------------------------------------------------------ REST plumbing
export class TableauError extends Error {
  constructor(status, body, what) {
    const e = (body && body.error) || {};
    super(`${what}: ${e.summary || 'HTTP ' + status}${e.detail ? ' (' + e.detail + ')' : ''}`);
    this.status = status; this.code = e.code; this.detail = e.detail || '';
  }
}

async function call(base, method, url, { token, json, body, headers = {}, what = url } = {}) {
  const h = { Accept: 'application/json', ...headers };
  if (token) h['X-Tableau-Auth'] = token;
  if (json) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  let r;
  try { r = await fetch(base + url, { method, headers: h, body, signal: AbortSignal.timeout(120000) }); }
  catch (e) { throw new Error(`Couldn't reach ${new URL(base).host}: ${e.cause ? e.cause.code || e.cause.message : e.message}`); }
  const text = await r.text();
  let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!r.ok) throw new TableauError(r.status, data, what);
  return data;
}

function multipart(parts) {
  const boundary = 'dataapp-' + crypto.randomBytes(12).toString('hex');
  const chunks = [];
  for (const p of parts) {
    // the form Tableau's publishing docs use: Content-Disposition: name="..."; filename="..."
    const fname = p.filename ? `; filename="${p.filename.replace(/["\r\n]/g, '_')}"` : '';
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: name="${p.name}"${fname}\r\nContent-Type: ${p.type}\r\n\r\n`));
    chunks.push(Buffer.isBuffer(p.data) ? p.data : Buffer.from(p.data));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), type: `multipart/mixed; boundary=${boundary}` };
}

const xmlAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function versionAtLeast(v, min) {
  const a = String(v).split('.').map(Number), b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0); }
  return true;
}

/** A signed-in session: { host, api, base, token, siteId, userId, version }. */
async function signIn(conn) {
  const info = await call(conn.host, 'GET', '/api/3.4/serverinfo', { what: 'Server info' });
  const si = info.serverInfo;
  const api = si.restApiVersion;
  const base = `${conn.host}/api/${api}`;
  const r = await call(base, 'POST', '/auth/signin', {
    what: 'Sign in',
    json: { credentials: { personalAccessTokenName: conn.patName, personalAccessTokenSecret: conn.patSecret, site: { contentUrl: conn.site } } },
  });
  return { host: conn.host, site: conn.site, api, base, token: r.credentials.token, siteId: r.credentials.site.id, userId: r.credentials.user.id, version: si.productVersion.value };
}
async function signOut(s) { try { await call(s.base, 'POST', '/auth/signout', { token: s.token }); } catch { /* best effort */ } }
const get = (s, url, what) => call(s.base, 'GET', url, { token: s.token, what });

async function allPages(s, url, key, inner) {
  const out = [];
  for (let page = 1; page < 50; page++) {
    const r = await get(s, `${url}${url.includes('?') ? '&' : '?'}pageSize=1000&pageNumber=${page}`, key);
    const rows = (r[key] && r[key][inner]) || [];
    out.push(...rows);
    if (out.length >= Number(r.pagination ? r.pagination.totalAvailable : 0) || !rows.length) break;
  }
  return out;
}

/** Checks the token works and remembers it. Returns the public connection. */
export async function connect({ url, pod, site: siteIn, patName, patSecret }) {
  const { host, site } = pod != null || siteIn != null ? parsePodSite(pod, siteIn) : parseSiteUrl(url);
  if (!patName || !patSecret) throw new Error('Enter the token name and its secret.');
  const conn = { host, site, patName: String(patName).trim(), patSecret: String(patSecret).trim() };
  let s;
  try { s = await signIn(conn); }
  catch (e) {
    if (e.status === 401) throw new Error('Tableau didn\'t accept that token for this site. Check the token name and secret, and that the token was made on this site (tokens are per site, and expire after 15 days unused).');
    throw e;
  }
  try {
    const me = (await get(s, `/sites/${s.siteId}/users/${s.userId}`, 'Your user')).user;
    conn.user = { name: me.name, fullName: me.fullName || null, siteRole: me.siteRole };
  } finally { await signOut(s); }
  conn.savedAt = new Date().toISOString();
  saveConnection(conn);
  return publicConnection(conn);
}

// ------------------------------------------------------------------ the checks
function pathFor(p, byId) {
  const names = []; let cur = p, guard = 0;
  while (cur && guard++ < 20) { names.unshift(cur.name); cur = cur.parentProjectId ? byId.get(cur.parentProjectId) : null; }
  return names.join(' › ');
}

/** Can this user publish into this project? 'yes' | 'no' | 'unknown', with why. */
async function projectAccess(s, project, me, groupIds) {
  if (ADMIN.has(me.siteRole)) return { can: 'yes', why: 'you\'re a site administrator' };
  if (project.owner && project.owner.id === s.userId) return { can: 'yes', why: 'you own this project' };
  let caps;
  try { caps = ((await get(s, `/sites/${s.siteId}/projects/${project.id}/permissions`, 'Project permissions')).permissions.granteeCapabilities) || []; }
  catch (e) { return { can: 'unknown', why: 'only the project\'s leader or an admin can read its permissions; Tableau will confirm when you publish' }; }
  let allow = false, deny = false;
  for (const g of caps) {
    const mine = (g.user && g.user.id === s.userId) || (g.group && groupIds.has(g.group.id));
    if (!mine) continue;
    for (const c of (g.capabilities && g.capabilities.capability) || []) {
      if (c.name === 'Write') { if (c.mode === 'Deny') deny = true; else if (c.mode === 'Allow') allow = true; }
      if (c.name === 'ProjectLeader' && c.mode === 'Allow') allow = true;
    }
  }
  if (deny) return { can: 'no', why: 'a rule on this project denies you Publish' };
  if (allow) return { can: 'yes', why: 'you have Publish on this project' };
  return { can: 'no', why: 'no permission rule on this project gives you Publish' };
}

/**
 * Everything that must be true before publishing `app`. `dest` is 'personal' or a project id.
 * Returns { ok, checks: [{ id, label, status: ok|fail|warn, detail, fix }], dests, dest, existing, user, site, version }.
 */
export async function preflight(app, doctorResult, dest) {
  const conn = loadConnection();
  if (!conn) return { connected: false };
  const checks = [];
  const add = (id, label, status, detail, fix) => checks.push({ id, label, status, detail: detail || '', fix: fix || '' });
  const out = { connected: true, connection: publicConnection(conn), checks, dests: [], dest: null, existing: null };

  // server version, no sign-in needed
  let info;
  try { info = (await call(conn.host, 'GET', '/api/3.4/serverinfo', { what: 'Server info' })).serverInfo; }
  catch (e) { add('server', 'Tableau is reachable', 'fail', e.message, 'Check your network and the site URL.'); return finish(out); }
  const pv = info.productVersion.value;
  if (versionAtLeast(pv, MIN_VERSION)) add('server', 'Tableau version hosts data apps', 'ok', `${new URL(conn.host).host} runs ${pv}`);
  else { add('server', 'Tableau version hosts data apps', 'fail', `This server runs ${pv}; data apps need ${MIN_VERSION} or newer.`, 'Data apps run on Tableau Cloud, or Tableau Server 2026.3 and later.'); return finish(out); }

  let s;
  try { s = await signIn(conn); }
  catch (e) {
    add('signin', 'Signed in', 'fail', e.status === 401 ? 'The saved token was rejected. It may have expired (15 days unused) or been revoked.' : e.message, 'Reconnect with a new personal access token.');
    return finish(out);
  }
  try {
    const me = (await get(s, `/sites/${s.siteId}/users/${s.userId}`, 'Your user')).user;
    out.user = { name: me.name, fullName: me.fullName, siteRole: me.siteRole };
    add('signin', 'Signed in', 'ok', `${me.fullName || me.name} on ${conn.site}`);
    if (CAN_PUBLISH.has(me.siteRole)) add('role', 'Your site role can publish', 'ok', ROLE_LABEL[me.siteRole] || me.siteRole);
    else add('role', 'Your site role can publish', 'fail', `You're ${ROLE_LABEL[me.siteRole] || me.siteRole}. Publishing needs Explorer (can publish) or Creator.`, 'Ask a site administrator to change your site role.');

    // Packages: the experimental endpoint only answers when the site's Packages feature is on.
    let origins = null;
    try {
      const r = await call(conn.host, 'GET', `/api/exp/sites/${s.siteId}/packages/allowed-origins`, { token: s.token, what: 'Packages' });
      origins = ((r && r.extensionPackageAllowedOrigins && r.extensionPackageAllowedOrigins.origin) || []).map((o) => o.replace(/\/+$/, ''));
      add('packages', 'Packages are allowed on this site', 'ok', origins.length ? `${origins.length} allowed origin${origins.length > 1 ? 's' : ''}` : 'no outside origins allowed');
    } catch (e) {
      if ([401, 403, 404].includes(e.status)) add('packages', 'Packages are allowed on this site', 'fail', 'This site doesn\'t allow packaged extensions, so a data app can\'t load here.', 'A site administrator turns it on: Settings › Packages › "Allow Packages on this Site", then Save.');
      else add('packages', 'Packages are allowed on this site', 'warn', `Couldn't confirm (${e.message}).`, 'If the app shows "extension not allowed" after publishing, ask an admin to check Settings › Packages.');
    }

    // The app's outside network calls must be on the site's allow-list.
    const requested = String((app.manifest && app.manifest.requestedOrigins) || '').split(/\s+/).filter(Boolean).map((o) => o.replace(/\/+$/, ''));
    if (!requested.length) add('origins', 'Outside sites the app calls are allowed', 'ok', 'The app calls no outside sites.');
    else if (origins) {
      const missing = requested.filter((o) => !origins.some((a) => a === o || a === '*' || (a.startsWith('*.') && o.endsWith(a.slice(1)))));
      if (missing.length) add('origins', 'Outside sites the app calls are allowed', 'fail', `Not on the site's allow-list: ${missing.join(', ')}`, 'An admin adds them in Settings › Packages › Extension Package Allowed Origins; or remove them from the app.');
      else add('origins', 'Outside sites the app calls are allowed', 'ok', requested.join(', '));
    }

    // The package itself.
    const tabs = doctorResult.byTab || { package: doctorResult.counts, security: {} };
    const c = tabs.package;
    if (c.fail) add('doctor', 'The package loads', 'fail', `${c.fail} problem${c.fail > 1 ? 's' : ''} would stop it loading in Tableau.`, 'See the Doctor tab, or ask Claude to fix them.');
    else add('doctor', 'The package loads', 'ok', `${app.manifest ? app.manifest.id + ' ' + app.manifest.version : ''}${c.warn ? ` · ${c.warn} warning${c.warn > 1 ? 's' : ''}` : ''}`);
    // Privacy & security: a secret in the package blocks publishing; warnings are shown, not blocking.
    const sec = doctorResult.findings.filter((x) => x.tab === 'security');
    const secFail = sec.filter((x) => x.level === 'fail'), secWarn = sec.filter((x) => x.level === 'warn');
    if (secFail.length) add('security', 'Nothing secret ships in it', 'fail', secFail[0].msg, secFail[0].fix);
    else if (secWarn.length) add('security', 'Privacy & security reviewed', 'warn', secWarn.map((x) => x.msg).slice(0, 2).join(' '), 'See the Security tab. These don\'t block publishing.');
    else add('security', 'Privacy & security reviewed', 'ok', (sec.find((x) => x.check === 'network') || {}).msg || 'Nothing flagged.');

    // Where it can go: Personal Space, then projects with your access.
    let ps = null;
    try { ps = (await get(s, `/sites/${s.siteId}/personalSpace`, 'Personal Space')).personalSpace; } catch { ps = null; }
    if (ps && String(ps.readOnly) !== 'true' && ps.readOnly !== true) out.dests.push({ id: 'personal', label: 'Personal Space', can: 'yes', why: 'your own space', luid: ps.luid });
    const projects = await allPages(s, `/sites/${s.siteId}/projects`, 'projects', 'project');
    const byId = new Map(projects.map((p) => [p.id, p]));
    for (const p of projects) out.dests.push({ id: p.id, label: pathFor(p, byId), project: p });
    out.dests.sort((a, b) => (a.id === 'personal' ? -1 : b.id === 'personal' ? 1 : a.label.localeCompare(b.label)));
    const chosen = out.dests.find((d) => d.id === dest) || out.dests[0];
    if (!chosen) add('dest', 'You can publish to the destination', 'fail', 'No Personal Space and no projects are visible to you.', 'Ask a site administrator for a project you can publish to.');
    else {
      out.dest = chosen.id;
      if (chosen.project) {
        const groups = await allPages(s, `/sites/${s.siteId}/users/${s.userId}/groups`, 'groups', 'group').catch(() => []);
        Object.assign(chosen, await projectAccess(s, chosen.project, me, new Set(groups.map((g) => g.id))));
      }
      add('dest', 'You can publish to the destination', chosen.can === 'yes' ? 'ok' : chosen.can === 'no' ? 'fail' : 'warn', `${chosen.label}: ${chosen.why}`,
        chosen.can === 'no' ? 'Pick another destination, or ask the project leader for Publish.' : '');

      // Same name already there: it will be replaced, and the version must move or Cloud serves the cached build.
      const name = app.name;
      const same = await allPages(s, `/sites/${s.siteId}/workbooks?filter=name:eq:${encodeURIComponent(name)}`, 'workbooks', 'workbook').catch(() => []);
      const here = same.find((w) => (chosen.id === 'personal' ? (w.location && w.location.type === 'PersonalSpace') || (w.owner && w.owner.id === s.userId && !w.project) : w.project && w.project.id === chosen.id));
      if (here) {
        out.existing = { id: here.id, name: here.name, updatedAt: here.updatedAt, webpageUrl: here.webpageUrl };
        add('existing', 'Workbook name', 'warn', `"${name}" is already there (updated ${here.updatedAt ? new Date(here.updatedAt).toLocaleString('en-US', { timeZone: 'America/Denver', dateStyle: 'medium', timeStyle: 'short' }) + ' MT' : 'earlier'}). Publishing replaces it.`,
          `The version is bumped to ${nextVersion(app.manifest && app.manifest.version)} first, or Tableau keeps serving the cached build.`);
      } else add('existing', 'Workbook name', 'ok', `Publishes as "${name}"`);
    }
  } catch (e) {
    add('error', 'Checks finished', 'fail', e.message, '');
  } finally { await signOut(s); }
  out.version = pv;
  return finish(out);
}
function finish(out) { out.ok = out.checks.length > 0 && !out.checks.some((c) => c.status === 'fail'); return out; }

// ------------------------------------------------------------------ newer on Tableau?
/**
 * For each { app, workbookId, lastAt }: has Tableau got a publish newer than the last one
 * this computer made (a teammate, or another computer)? One sign-in for the lot, one read
 * per workbook, only when asked (the workbench asks when it opens and after a publish).
 * Returns { connected, apps: { [app]: { state: 'same' | 'newer' | 'gone' | 'unknown', at, by, revision } } }.
 */
export async function cloudStatus(items) {
  const conn = loadConnection();
  if (!conn) return { connected: false, apps: {} };
  const out = { connected: true, apps: {} };
  const todo = items.filter((i) => i.workbookId && /^[0-9a-f-]{36}$/i.test(i.workbookId));
  if (!todo.length) return out;
  let s;
  try { s = await signIn(conn); } catch (e) { return { connected: true, error: e.message, apps: {} }; }
  try {
    for (const it of todo) {
      let at = null, by = null, revision = null;
      try {
        const r = await get(s, `/sites/${s.siteId}/workbooks/${it.workbookId}/revisions?pageSize=1000`, 'Revisions');
        const revs = ((r.revisions && r.revisions.revision) || []).filter((x) => String(x.deleted) !== 'true');
        const cur = revs.find((x) => String(x.current) === 'true') || revs.sort((a, b) => Number(b.revisionNumber) - Number(a.revisionNumber))[0];
        if (cur) { at = cur.publishedAt; by = cur.publisher ? cur.publisher.name : null; revision = Number(cur.revisionNumber); }
      } catch (e) {
        if (e.status === 404 && /workbook/i.test(e.detail || e.message)) { out.apps[it.app] = { state: 'gone' }; continue; }
        try { const w = (await get(s, `/sites/${s.siteId}/workbooks/${it.workbookId}`, 'Workbook')).workbook; at = w.updatedAt; }
        catch (e2) { out.apps[it.app] = { state: e2.status === 404 ? 'gone' : 'unknown', error: e2.message }; continue; }
      }
      // a publish from here lands a few seconds after the time we logged; anything well after is someone else's
      const newer = at && it.lastAt && Date.parse(at) - Date.parse(it.lastAt) > 120000;
      out.apps[it.app] = { state: !at ? 'unknown' : newer ? 'newer' : 'same', at, by, revision };
    }
  } finally { await signOut(s); }
  return out;
}

// ------------------------------------------------------------------ version bump
export function nextVersion(v) {
  const p = String(v || '1.0.0').split('.').map((x) => parseInt(x, 10) || 0);
  while (p.length < 3) p.push(0);
  p[2] += 1;
  return p.slice(0, 3).join('.');
}
/** Moves manifest, .trex and .twb from one version to the next, together. */
export function bumpVersion(app) {
  const from = app.manifest && app.manifest.version;
  if (!from) throw new Error('manifest.json has no version to bump');
  return setVersion(app, from, nextVersion(from));
}
/** Moves manifest, .trex and .twb from `from` to `to`, together (going back uses it to keep numbers rising). */
export function setVersion(app, from, to) {
  const esc = from.replace(/\./g, '\\.');
  const mf = path.join(app.pkgDir, 'manifest.json');
  const m = JSON.parse(fs.readFileSync(mf, 'utf8')); m.version = to;
  fs.writeFileSync(mf, JSON.stringify(m, null, 2) + '\n');
  if (app.trexFile) {
    const tf = path.join(app.pkgDir, 'extensions', app.trexFile);
    fs.writeFileSync(tf, fs.readFileSync(tf, 'utf8').replace(new RegExp(`(extension-version=["'])${esc}(["'])`, 'g'), `$1${to}$2`));
  }
  const wf = path.join(app.dir, app.twbFile);
  fs.writeFileSync(wf, fs.readFileSync(wf, 'utf8').replace(new RegExp(`(extension-version=["'])${esc}(["'])`, 'g'), `$1${to}$2`));
  return { from, to };
}

// ------------------------------------------------------------------ publish
/**
 * Packs the app and publishes it to `dest` ('personal' or a project id), replacing a
 * workbook of the same name there. `log(step)` gets progress lines.
 */
export async function publish(app, dest, { overwrite = false, log = () => {}, onPublished = null } = {}) {
  const conn = loadConnection();
  if (!conn) throw new Error('Not connected to Tableau.');
  const s = await signIn(conn);
  try {
    let location = null;
    if (dest === 'personal') {
      const ps = (await get(s, `/sites/${s.siteId}/personalSpace`, 'Personal Space')).personalSpace;
      location = ps.luid;
    }
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dataapp-publish-')), `${app.name}.twbx`);
    const p = pack(app.dir, out);
    log(`packed ${p.files} files, ${(p.bytes / 1048576).toFixed(1)} MB`);
    const data = fs.readFileSync(out);

    const up = await call(s.base, 'POST', `/sites/${s.siteId}/fileUploads`, { token: s.token, what: 'Start upload' });
    const uploadId = up.fileUpload.uploadSessionId;
    for (let off = 0; off < data.length; off += CHUNK) {
      const mp = multipart([
        { name: 'request_payload', type: 'text/xml', data: '' },
        { name: 'tableau_file', filename: `${app.name}.twbx`, type: 'application/octet-stream', data: data.subarray(off, off + CHUNK) },
      ]);
      await call(s.base, 'PUT', `/sites/${s.siteId}/fileUploads/${uploadId}`, { token: s.token, body: mp.body, headers: { 'Content-Type': mp.type }, what: 'Upload' });
    }
    log('uploaded');
    const where = location ? `<location id="${xmlAttr(location)}" type="PersonalSpace"/>` : `<project id="${xmlAttr(dest)}"/>`;
    const mp = multipart([{ name: 'request_payload', type: 'text/xml', data: `<tsRequest><workbook name="${xmlAttr(app.name)}" showTabs="false">${where}</workbook></tsRequest>` }]);
    let wb;
    try {
      wb = (await call(s.base, 'POST', `/sites/${s.siteId}/workbooks?uploadSessionId=${uploadId}&workbookType=twbx&overwrite=${overwrite ? 'true' : 'false'}`,
        { token: s.token, body: mp.body, headers: { 'Content-Type': mp.type }, what: 'Publish' })).workbook;
    } catch (e) {
      if (e.status === 403) throw new Error(`Tableau refused: you don't have Publish on that destination. ${e.detail}`.trim());
      if (e.status === 409) throw new Error(`A workbook named "${app.name}" is already there. Run the checks again to replace it.`);
      throw e;
    }
    // the exact file Tableau now has, kept before the temp copy goes
    if (onPublished) { try { log(`kept a copy: ${path.basename(onPublished(out))}`); } catch (e) { log(`couldn't keep a copy: ${e.message}`); } }
    fs.rmSync(path.dirname(out), { recursive: true, force: true });
    log('published');
    let url = wb.webpageUrl || null;
    try {
      const views = (await get(s, `/sites/${s.siteId}/workbooks/${wb.id}/views`, 'Views')).views.view || [];
      if (views[0] && views[0].contentUrl) url = `${conn.host}/#/site/${encodeURIComponent(conn.site)}/views/${views[0].contentUrl.replace('/sheets/', '/')}`;
    } catch { /* the workbook URL will do */ }
    return { id: wb.id, name: wb.name, url, where: location ? 'Personal Space' : (wb.project && wb.project.name) || 'project' };
  } finally { await signOut(s); }
}
