// dataapp shot without dependencies: drives the Chrome or Edge already on the
// machine over the DevTools protocol (Node's built-in WebSocket). Each job
// loads an app through the simulator, waits until its API calls go quiet,
// and saves a 2x PNG.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

function findBrowser() {
  if (process.env.DATAAPP_BROWSER) return process.env.DATAAPP_BROWSER;
  const env = (k) => process.env[k] || '';
  const candidates = {
    win32: [
      path.join(env('PROGRAMFILES'), 'Google/Chrome/Application/chrome.exe'),
      path.join(env('PROGRAMFILES(X86)'), 'Google/Chrome/Application/chrome.exe'),
      path.join(env('LOCALAPPDATA'), 'Google/Chrome/Application/chrome.exe'),
      path.join(env('PROGRAMFILES(X86)'), 'Microsoft/Edge/Application/msedge.exe'),
      path.join(env('PROGRAMFILES'), 'Microsoft/Edge/Application/msedge.exe'),
    ],
    darwin: [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ],
  }[process.platform];
  if (candidates) return candidates.find((p) => p && fs.existsSync(p)) || null;
  for (const n of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge']) {
    const r = spawnSync('which', [n], { encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  }
  return null;
}

function launch(exe) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dataapp-browser-'));
  const proc = spawn(exe, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', '--mute-audio', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  return new Promise((resolve, reject) => {
    let err = '';
    const t = setTimeout(() => reject(new Error(`${path.basename(exe)} did not start in 20s`)), 20000);
    proc.stderr.on('data', (d) => {
      err += d;
      const m = err.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(t); resolve({ proc, ws: m[1], profile }); }
    });
    proc.on('error', (e) => { clearTimeout(t); reject(e); });
    proc.on('exit', (c) => { clearTimeout(t); reject(new Error(`${path.basename(exe)} exited (${c}): ${err.trim().split('\n').pop()}`)); });
  });
}

function connect(url) {
  const ws = new WebSocket(url);
  let id = 0;
  const pending = new Map(), handlers = new Set();
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
    } else for (const h of handlers) h(m);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const n = ++id;
    pending.set(n, { resolve, reject });
    ws.send(JSON.stringify({ id: n, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve({ send, on: (h) => handlers.add(h), off: (h) => handlers.delete(h), close: () => ws.close() });
    ws.onerror = () => reject(new Error('could not connect to the browser'));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function one(cdp, job) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => cdp.send(m, p, sessionId);
  const errors = [];
  const onEvent = (m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      errors.push((d.exception && d.exception.description) || d.text);
    }
  };
  cdp.on(onEvent);
  try {
    await s('Runtime.enable');
    await s('Page.enable');
    await s('Emulation.setDeviceMetricsOverride', { width: job.w, height: job.h, deviceScaleFactor: 2, mobile: false });
    await s('Page.navigate', { url: job.url });
    const until = Date.now() + 20000;
    let idle = false;
    while (Date.now() < until) {
      const r = await s('Runtime.evaluate', { expression: "document.documentElement.hasAttribute('data-dataapp-idle')", returnByValue: true }).catch(() => null);
      if (r && r.result && r.result.value) { idle = true; break; }
      await sleep(150);
    }
    if (!idle) errors.push('never went idle in 20s');
    await sleep(900); // a beat for transitions and fonts
    const { data } = await s('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(job.out, Buffer.from(data, 'base64'));
  } finally {
    cdp.off(onEvent);
    await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
  }
  return errors;
}

/** Renders every job ({ app, size, theme, w, h, url, out }); prints one line each. */
export async function shoot(plan, { concurrency = 4, log = console.log } = {}) {
  if (typeof WebSocket === 'undefined') throw new Error(`shot needs Node 22 or newer (this is ${process.version})`);
  const exe = findBrowser();
  if (!exe) throw new Error('shot needs Chrome, Edge or Chromium installed; or set DATAAPP_BROWSER to a Chromium-based browser');
  const b = await launch(exe);
  let failed = 0;
  try {
    const cdp = await connect(b.ws);
    const queue = [...plan];
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let job; (job = queue.shift());) {
        let errors;
        try { errors = await one(cdp, job); } catch (e) { errors = [e.message]; failed++; }
        log(`  ${job.app} · ${job.size} · ${job.theme}` + (errors.length ? `  ! ${String(errors[0]).split('\n')[0].slice(0, 100)}` : ''));
      }
    }));
    cdp.close();
  } finally {
    b.proc.kill();
    await sleep(300);
    fs.rmSync(b.profile, { recursive: true, force: true, maxRetries: 3 });
  }
  return { failed, browser: exe };
}
