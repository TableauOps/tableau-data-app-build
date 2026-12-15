"""Localhost test for a data app when the full `dataapp` tool isn't available (e.g. claude.ai chat).

Serves the app's own package on localhost with tableau.extensions.*.js swapped for a small simulator that answers
the sheet reads from the app's embedded CSV (aggregated the way the sheet's Data encoding asks), then screenshots it.

  python preview.py "<App>"                      serve + screenshot (tile 560x260 and phone 390x720), then exit
  python preview.py "<App>" --serve              keep serving at http://localhost:38511 (PORT overrides)
  python preview.py "<App>" --csv data.csv       use this CSV instead of the one in Data/ (e.g. a published source export)
  python preview.py "<App>" --theme both         shoot light and dark (dark shots are <size>-dark.png); light|dark|both
  python preview.py "<App>" --inject drive.js    also load drive.js in the page (a test driver: types, clicks; any
                                                 console.error it logs is an error like any other)

Errors (uncaught, rejected promises, console.error, calls the simulator doesn't know) are drawn in a red bar on the
page so they show up in the screenshot, and printed by this script. Exit 1 if any appear.
"""
import csv, glob, http.server, json, os, re, shutil, socket, socketserver, subprocess, sys, tempfile, threading, time
import urllib.request, uuid

PORT = int(os.environ.get('PORT', '38511'))

SIM = r"""
(function () {
  var D = __DATA__;
  var errs = [];
  function bar(msg) {
    errs.push(msg); console.log('[preview-error] ' + msg);
    var b = document.getElementById('__pv_err');
    if (!b) { b = document.createElement('div'); b.id = '__pv_err';
      b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:#b00020;color:#fff;font:12px/1.4 monospace;padding:6px 10px;white-space:pre-wrap;max-height:40%;overflow:auto';
      (document.body || document.documentElement).appendChild(b); }
    b.textContent = errs.join('\n');
  }
  window.__previewErrors = errs;
  window.addEventListener('error', function (e) { bar('error: ' + (e.message || e)); });
  window.addEventListener('unhandledrejection', function (e) { bar('unhandled rejection: ' + ((e.reason && (e.reason.message || e.reason._errorCode)) || e.reason)); });
  var ce = console.error; console.error = function () { bar('console.error: ' + Array.prototype.map.call(arguments, function (a) { return a && a.message || String(a); }).join(' ')); ce.apply(console, arguments); };
  function cell(v) { return { value: v, nativeValue: v, formattedValue: v == null ? 'Null' : (typeof v === 'number' ? v.toLocaleString('en-US', { maximumFractionDigits: 2 }) : String(v)) }; }
  function table(t) { return { name: t.name || 'Summary', columns: t.columns.map(function (c, i) { return { fieldName: c, index: i, dataType: typeof (t.rows[0] || [])[i] === 'number' ? 'float' : 'string' }; }), data: t.rows.map(function (r) { return r.map(cell); }), totalRowCount: t.rows.length, isTotalRowCountLimited: false, isSummary: !!t.summary }; }
  function reader(t) { var tb = table(t); return { totalRowCount: tb.totalRowCount, pageCount: 1,
    getAllPagesAsync: function () { return Promise.resolve(tb); }, getPageAsync: function () { return Promise.resolve(tb); },
    releaseAsync: function () { return Promise.resolve(); } }; }
  function vds(name) { return function () { var m = name + ' goes through the VizQL Data Service: in a published data app this is the 429 / internal-error path'; bar(m); return Promise.reject({ _errorCode: 'internal-error', message: m }); }; }
  var ds = { name: D.source, id: 'preview-ds', isExtract: false, queryAsync: vds('queryAsync'), readMetadataAsync: vds('readMetadataAsync'),
    getLogicalTablesAsync: function () { return Promise.resolve([{ id: 'raw', caption: D.source }]); } };
  var listeners = {};
  var ws = { name: D.sheet, sheetType: 'worksheet',
    getSummaryDataReaderAsync: function () { return Promise.resolve(reader(D.summary)); },
    getSummaryDataAsync: function () { return Promise.resolve(table(D.summary)); },
    getSummaryColumnsInfoAsync: function () { return Promise.resolve(table(D.summary).columns); },
    getLogicalTablesAsync: function () { return Promise.resolve([{ id: 'raw', caption: D.source }]); },
    getLogicalTableDataReaderAsync: function () { return Promise.resolve(reader(D.raw)); },
    getLogicalTableDataAsync: function () { return Promise.resolve(table(D.raw)); },
    getUnderlyingTablesAsync: function () { return Promise.resolve([{ id: 'raw', caption: D.source }]); },
    getUnderlyingTableDataReaderAsync: function () { return Promise.resolve(reader(D.raw)); },
    getUnderlyingTableDataAsync: function () { return Promise.resolve(table(D.raw)); },
    getDataSourcesAsync: function () { return Promise.resolve([ds]); },
    getFiltersAsync: function () { return Promise.resolve([]); },
    getParametersAsync: function () { return Promise.resolve([]); },
    getVisualSpecificationAsync: function () { return Promise.resolve({ marksSpecifications: [{ encodings: D.encoded.map(function (f) { return { id: 'field', field: { name: f } }; }) }], activeMarksSpecificationIndex: 0 }); },
    selectMarksByValueAsync: function () { return Promise.resolve(); }, clearSelectedMarksAsync: function () { return Promise.resolve(); },
    addEventListener: function (t, f) { (listeners[t] = listeners[t] || []).push(f); return function () {}; },
    removeEventListener: function () { return true; } };
  function strict(o, path) { return typeof Proxy === 'undefined' ? o : new Proxy(o, { get: function (t, k) {
    if (k in t || typeof k === 'symbol' || k === 'then' || k === 'toJSON') return t[k];
    bar('the simulator has no ' + path + '.' + String(k) + ' (real Tableau may; check the Extensions API)'); return undefined; } }); }
  var settings = {}, ext = {
    initializeAsync: function () { return Promise.resolve(); },
    environment: { mode: 'viewing', context: 'cloud', apiVersion: '1.19.0', tableauVersion: '2026.3.0', locale: 'en-us', language: 'en', operatingSystem: 'linux', workbookFormatting: { formattingSheets: [] } },
    settings: { get: function (k) { return settings[k]; }, set: function (k, v) { settings[k] = v; }, erase: function (k) { delete settings[k]; }, getAll: function () { return settings; }, saveAsync: function () { return Promise.resolve(settings); } },
    worksheetContent: { worksheet: strict(ws, 'worksheet') },
    workbook: { getAllDataSourcesAsync: function () { return Promise.resolve([ds]); } },
    ui: { displayDialogAsync: function () { return Promise.reject(new Error('dialogs are not simulated')); } },
    setClickThroughAsync: function () { return Promise.resolve(); } };
  window.tableau = { extensions: strict(ext, 'tableau.extensions'),
    TableauEventType: { SummaryDataChanged: 'summary-data-changed', FilterChanged: 'filter-changed', MarkSelectionChanged: 'mark-selection-changed', ParameterChanged: 'parameter-changed', SettingsChanged: 'settings-changed', WorkbookFormattingChanged: 'workbook-formatting-changed' },
    ExtensionContext: { Cloud: 'cloud', Server: 'server', Desktop: 'desktop' }, ExtensionMode: { Viewing: 'viewing', Authoring: 'authoring' },
    IncludeDataValuesOption: { AllValues: 'all-values', OnlyNativeValues: 'only-native-values', OnlyFormattedValues: 'only-formatted-values' } };
})();
"""


def die(m):
    print('x ' + m)
    sys.exit(1)


def num(v):
    try:
        return float(v.replace(',', '')) if v not in ('', None) else None
    except ValueError:
        return None


_cache = {}


def load_table(path, want):
    """(header, rows as lists of strings) from a CSV/TXT, or from the Excel sheet whose header best matches `want`."""
    if path in _cache:
        return _cache[path]
    head, body = [], []
    if path.lower().endswith('.hyper'):
        try:
            from tableauhyperapi import HyperProcess, Telemetry, Connection, CreateMode
            with HyperProcess(Telemetry.DO_NOT_SEND_USAGE_DATA_TO_TABLEAU, parameters={'log_config': ''}) as hp:
                with Connection(hp.endpoint, path, CreateMode.NONE) as cx:
                    tables = [t for s in cx.catalog.get_schema_names() for t in cx.catalog.get_table_names(s)]
                    cols = {t: [c.name.unescaped for c in cx.catalog.get_table_definition(t).columns] for t in tables}
                    if tables:
                        best = max(tables, key=lambda t: len(want & set(cols[t])))
                        head = cols[best]
                        cv = lambda v: '' if v is None else (v.to_datetime().isoformat(sep=' ') if hasattr(v, 'to_datetime')
                                                             else v.to_date().isoformat() if hasattr(v, 'to_date') else str(v))
                        with cx.execute_query('SELECT * FROM %s' % best) as rs:
                            body = [[cv(v) for v in r] for r in rs]
        except Exception as e:  # no tableauhyperapi
            print('! cannot read %s (%s): pip install tableauhyperapi, or export the rows to CSV and pass --csv'
                  % (os.path.basename(path), e))
    elif path.lower().endswith(('.xls', '.xlsx')):
        try:
            import pandas as pd
            sheets = pd.read_excel(path, sheet_name=None, dtype=object)
        except Exception as e:  # no pandas / openpyxl / xlrd
            print('! cannot read %s (%s): save the sheet as CSV and pass --csv' % (os.path.basename(path), e))
            sheets = {}
        if sheets:
            df = max(sheets.values(), key=lambda d: len(want & {str(c) for c in d.columns}))
            head = [str(c) for c in df.columns]
            fmt = lambda v: '' if v is None or (isinstance(v, float) and v != v) else (v.isoformat(sep=' ') if hasattr(v, 'isoformat') else str(v))
            body = [[fmt(v) for v in r] for r in df.itertuples(index=False)]
    else:
        with open(path, encoding='utf-8-sig', errors='replace') as f:
            sample = f.read(4096)
            f.seek(0)
            try:
                dialect = csv.Sniffer().sniff(sample, delimiters=',\t;|')
            except csv.Error:
                dialect = csv.excel
            rows = list(csv.reader(f, dialect))
        if rows:
            head, body = rows[0], [r for r in rows[1:] if any(r)]
    _cache[path] = (head, body)
    return head, body


def build_data(ws, csv_path):
    twb = glob.glob(os.path.join(ws, '*.twb'))
    if len(twb) != 1:
        die('need one <App>.twb in ' + ws)
    x = open(twb[0], encoding='utf-8').read()
    sheet = next((m for m in re.findall(r'<worksheet [^>]*>.*?</worksheet>', x, re.S) if '<add-in ' in m), None)
    if not sheet:
        die('no worksheet hosts the app (no <add-in>)')
    name = re.search(r"<worksheet [^>]*name='([^']*)'", sheet).group(1)
    enc = re.findall(r"<custom [^>]*column='\[[^\]]+\]\.\[([a-z]+):(.+?):([a-z]+)\]'[^>]*custom-type-name='field'", sheet)
    want = {f for _, f, _ in enc}
    if not csv_path:
        par = os.path.dirname(os.path.abspath(ws))
        cands = [p for pat in ('*.csv', '*.xlsx', '*.xls', '*.txt', '*.hyper') for p in
                 glob.glob(os.path.join(ws, 'Data', '**', pat), recursive=True) + glob.glob(os.path.join(ws, 'fixtures', pat))
                 + glob.glob(os.path.join(par, 'fixtures', pat))]
        if not cands:
            die('no data file in Data/ or fixtures/. For a published data source, export its rows to CSV and pass --csv.')
        csv_path = max(cands, key=lambda p: len(want & set(load_table(p, want)[0])))
    head, body = load_table(csv_path, want)
    if not head:
        die('could not read ' + csv_path)
    idx = {h: i for i, h in enumerate(head)}
    numeric = {h: all(num(r[i]) is not None for r in body[:500] if i < len(r) and r[i] != '') for h, i in idx.items()}
    raw = [[(num(r[i]) if numeric[h] else r[i]) if i < len(r) else None for h, i in idx.items()] for r in body]

    dims, meas, missing = [], [], []
    for deriv, field, _ in enc:
        if field not in idx:
            missing.append(field)
            continue
        (meas if deriv in ('sum', 'avg', 'cnt', 'ctd', 'min', 'max', 'usr') else dims).append((deriv, field))
    groups = {}
    for r in body:
        key = tuple(r[idx[f]] if idx[f] < len(r) else '' for _, f in dims)
        groups.setdefault(key, []).append(r)
    LABEL = {'sum': 'SUM', 'avg': 'AVG', 'cnt': 'CNT', 'ctd': 'CNTD', 'min': 'MIN', 'max': 'MAX', 'usr': 'AGG'}
    cols = [f for _, f in dims] + ['%s(%s)' % (LABEL[d], f) for d, f in meas]
    out = []
    for key, rs in groups.items():
        row = [num(k) if numeric.get(f) else k for k, (_, f) in zip(key, dims)]
        for d, f in meas:
            vals = [r[idx[f]] for r in rs if idx[f] < len(r) and r[idx[f]] != '']
            nv = [n for n in map(num, vals) if n is not None]
            row.append({'sum': sum(nv), 'avg': sum(nv) / len(nv) if nv else None, 'cnt': len(vals), 'ctd': len(set(vals)),
                        'min': min(nv) if nv else None, 'max': max(nv) if nv else None, 'usr': sum(nv)}[d])
        out.append(row)
    if not enc:
        print('! no fields on the Data encoding: the summary read will be empty (run wire_encodings.py)')
    if missing:
        print('! encoded fields not in %s: %s' % (os.path.basename(csv_path), ', '.join(missing)))
    print('= data: %s (%d rows) -> summary %d rows x %s' % (os.path.basename(csv_path), len(raw), len(out), cols))
    return {'sheet': name, 'source': os.path.splitext(os.path.basename(csv_path))[0], 'encoded': [f for _, f, _ in enc],
            'summary': {'columns': cols, 'rows': out, 'summary': True},
            'raw': {'columns': head, 'rows': raw, 'name': os.path.basename(csv_path)}}


def browser():
    if os.environ.get('DATAAPP_BROWSER'):
        return os.environ['DATAAPP_BROWSER']
    for n in ('chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge', 'chrome', 'msedge'):
        p = shutil.which(n)
        if p:
            return p
    for p in [os.path.expandvars(r'%PROGRAMFILES%\Google\Chrome\Application\chrome.exe'),
              os.path.expandvars(r'%PROGRAMFILES(X86)%\Microsoft\Edge\Application\msedge.exe'),
              os.path.expandvars(r'%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe'),
              '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome']:
        if os.path.exists(p):
            return p
    return None


def shoot(url, outdir, themes=('light',)):
    os.makedirs(outdir, exist_ok=True)
    sizes = [('tile', 560, 260), ('phone', 390, 720), ('full', 1200, 780)]
    errors, shots = [], []
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            b = p.chromium.launch()
            for theme in themes:
                for n, w, h in sizes:
                    pg = b.new_page(viewport={'width': w, 'height': h}, device_scale_factor=2, color_scheme=theme)
                    pg.on('console', lambda m: m.text.startswith('[preview-error]') and errors.append(m.text[16:]))
                    pg.goto(url)
                    pg.wait_for_timeout(2500)
                    out = os.path.join(outdir, n + ('-dark' if theme == 'dark' else '') + '.png')
                    pg.screenshot(path=out)
                    shots.append(out)
            b.close()
        return shots, sorted(set(errors))
    except ImportError:
        pass
    exe = browser()
    if not exe:
        return [], None
    for theme in themes:
        for n, w, h in sizes:
            out = os.path.join(outdir, n + ('-dark' if theme == 'dark' else '') + '.png')
            prof = tempfile.mkdtemp()
            subprocess.run([exe, '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars', '--user-data-dir=' + prof,
                            '--virtual-time-budget=4000', '--force-device-scale-factor=2', '--window-size=%d,%d' % (w, h)]
                           + (['--force-dark-mode'] if theme == 'dark' else []) + ['--screenshot=' + out, url],
                           capture_output=True, timeout=90)
            shutil.rmtree(prof, ignore_errors=True)
            if os.path.exists(out):
                shots.append(out)
    return shots, None  # errors only visible in the red bar on the shots


def main():
    a = sys.argv[1:]
    if not a:
        die(__doc__)
    ws = a[0]
    csv_path = a[a.index('--csv') + 1] if '--csv' in a else None
    content = glob.glob(os.path.join(ws, 'Packages', '*', 'content'))
    if len(content) != 1:
        die('need one Packages/<id>/content in ' + ws)
    content = content[0]
    sim = SIM.replace('__DATA__', json.dumps(build_data(ws, csv_path)))
    theme = a[a.index('--theme') + 1] if '--theme' in a else 'light'
    if theme not in ('light', 'dark', 'both'):
        die('--theme is light, dark or both')
    themes = ('light', 'dark') if theme == 'both' else (theme,)
    inject = a[a.index('--inject') + 1] if '--inject' in a else None
    if inject and not os.path.isfile(inject):
        die('--inject: no such file ' + inject)
    inject_js = open(inject, encoding='utf-8').read().encode('utf-8') if inject else None
    with open(os.path.join(content, 'index.html'), 'rb') as f:
        page = f.read()
    if inject_js:   # served copy only; the package itself is never changed
        tag = b'<script src="__preview_inject.js"></script>'
        page = page.replace(b'</body>', tag + b'</body>') if b'</body>' in page else page + tag
    token = uuid.uuid4().hex   # every response carries it, so we can prove the page is ours

    class H(http.server.SimpleHTTPRequestHandler):
        def __init__(s, *k, **kw):
            super().__init__(*k, directory=content, **kw)

        def log_message(s, *k):
            pass

        def end_headers(s):
            s.send_header('X-Preview-Token', token)
            super().end_headers()

        def do_GET(s):
            path = s.path.split('?')[0]
            if path in ('/', '/index.html') or (inject_js and path == '/__preview_inject.js'):
                b = page if path != '/__preview_inject.js' else inject_js
                s.send_response(200)
                s.send_header('Content-Type', 'text/html; charset=utf-8' if path != '/__preview_inject.js' else 'application/javascript')
                s.send_header('Content-Length', str(len(b)))
                s.end_headers()
                s.wfile.write(b)
                return
            if re.search(r'tableau\.extensions[^/]*\.js', s.path):
                b = sim.encode()
                s.send_response(200)
                s.send_header('Content-Type', 'application/javascript')
                s.send_header('Content-Length', str(len(b)))
                s.end_headers()
                s.wfile.write(b)
                return
            return super().do_GET()

    if not os.path.exists(os.path.join(content, 'index.html')):
        die('no content/index.html')

    # Bind the port exclusively. With reuse on, Windows lets a second server share a busy port and the browser
    # gets the OTHER server's page. Busy default port -> a free one; busy PORT you set -> stop.
    class Srv(socketserver.ThreadingTCPServer):
        allow_reuse_address = False
        daemon_threads = True

        def server_bind(s):
            if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                s.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            super().server_bind()

    try:
        srv = Srv(('127.0.0.1', PORT), H)
    except OSError:
        if 'PORT' in os.environ:
            die('port %d is already in use by another server. Set PORT to a free port, or unset it.' % PORT)
        srv = Srv(('127.0.0.1', 0), H)
        print('= port %d is busy; using %d' % (PORT, srv.server_address[1]))
    port = srv.server_address[1]
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = 'http://127.0.0.1:%d/index.html' % port

    # Prove the page is this app before any screenshot: 200, our token, and this app's own index.html.
    try:
        r = urllib.request.urlopen(url, timeout=10)
        body, status, got = r.read(), r.status, r.headers.get('X-Preview-Token')
    except Exception as e:
        die('could not load %s: %s' % (url, e))
    if status != 200 or got != token or body != page:
        die('%s is not serving this app (status %s, token %s). Nothing was checked.' % (url, status, 'ok' if got == token else 'wrong'))
    if '--serve' in a:
        print('serving %s  (Ctrl+C to stop)' % url)
        try:
            while True:
                time.sleep(3600)
        except KeyboardInterrupt:
            return
    outdir = os.path.join(os.path.dirname(os.path.abspath(ws)), 'preview-shots', os.path.basename(os.path.abspath(ws)))
    shots, errors = shoot(url, outdir, themes)
    srv.shutdown()
    if not shots:
        die('no browser for screenshots (install playwright + chromium, or set DATAAPP_BROWSER). Tell the user the '
            'app was not seen before packaging.')
    for s in shots:
        print('shot', s)
    if errors:
        for e in errors:
            print('x ' + e)
        sys.exit(1)
    print('ok now LOOK at the shots: real data drawn, no red error bar, no blank panel' if errors is not None else
          'ok now LOOK at the shots: real data drawn, no red error bar (errors are only visible there), no blank panel')


if __name__ == '__main__':
    main()
