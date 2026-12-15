// dataapp sim: a stand-in for tableau.extensions, served in place of
// src/tableau.extensions.*.js so a data app runs unmodified in a browser.
// It feeds the app rows from the workbench (the app's own data or a fixture),
// and reports every API call, row count, timing and error to the workbench.
// Anything it doesn't simulate rejects loudly instead of pretending.
(function () {
  'use strict';
  var q = new URLSearchParams(location.search);
  var APP = decodeURIComponent(location.pathname.split('/')[2] || '');
  var SRC = q.get('src') || '';
  var MODE = q.get('mode') || 'authoring';
  var STRESS = q.get('stress') || '';
  var SLOW = Math.min(+q.get('slow') || 0, 10000);
  var parentWb = (function () { try { return window.parent !== window && window.parent.dataappWorkbench; } catch (e) { return null; } })();
  var seq = 0, pending = 0, idleTimer = null;

  function post(msg) {
    msg.t = performance.now();
    try { window.parent.postMessage(Object.assign({ dataapp: true }, msg), '*'); } catch (e) {}
  }
  function idleSoon() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () { if (!pending) { document.documentElement.setAttribute('data-dataapp-idle', '1'); post({ type: 'idle' }); } }, 400);
  }
  function brief(a) {
    try { return JSON.stringify(a, function (k, v) { return Array.isArray(v) && v.length > 6 ? v.slice(0, 6).concat(['…' + (v.length - 6)]) : v; }).slice(0, 160); }
    catch (e) { return String(a); }
  }
  /** Wraps an API method: logs call, args, rows, ms, and errors. */
  function api(name, fn) {
    return function () {
      var id = ++seq, t0 = performance.now(), args = [].slice.call(arguments);
      pending++; document.documentElement.removeAttribute('data-dataapp-idle');
      post({ type: 'call', id: id, api: name, args: brief(args) });
      var p;
      try { p = Promise.resolve(fn.apply(this, args)); } catch (e) { p = Promise.reject(e); }
      // "slow site": every call answers late, the way a busy Tableau Cloud pod does
      if (SLOW) p = p.then(function (r) { return new Promise(function (res) { setTimeout(function () { res(r); }, SLOW); }); });
      return p.then(function (r) {
        pending--; idleSoon();
        var rows = r && (r.totalRowCount != null ? r.totalRowCount : r.data && r.data.length);
        post({ type: 'done', id: id, ms: performance.now() - t0, rows: rows });
        return r;
      }, function (e) {
        pending--; idleSoon();
        post({ type: 'done', id: id, ms: performance.now() - t0, error: String(e && e.message || e) });
        throw e;
      });
    };
  }
  function notSimulated(owner) {
    return new Proxy(owner, {
      get: function (o, k) {
        if (k in o || typeof k === 'symbol' || k === 'then' || k === 'toJSON') return o[k];
        return function () {
          var msg = owner.__name + '.' + String(k) + ' is not simulated by dataapp yet';
          post({ type: 'unsupported', api: owner.__name + '.' + String(k) });
          return Promise.reject(new Error(msg));
        };
      }
    });
  }

  // ---------------------------------------------------------------- data
  var specP = fetch('/api/spec?app=' + encodeURIComponent(APP) + '&src=' + encodeURIComponent(SRC))
    .then(function (r) { return r.json(); })
    .then(function (s) { if (s.error) throw new Error(s.error); stress(s); s.allRows = s.table.rows; return s; });

  // ---------------------------------------------------------------- stress: the data real dashboards hand you
  function prng(seed) { return function () { seed |= 0; seed = seed + 0x6D2B79F5 | 0; var t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function stress(s) {
    if (!STRESS) return;
    var cols = s.table.columns, rows = s.table.rows, rnd = prng(42);
    var num = function (t) { return t === 'int' || t === 'float'; };
    if (STRESS === 'empty') rows = [];
    else if (STRESS === 'one') rows = rows.slice(0, 1);
    else if (STRESS === 'nulls') {
      rows = rows.map(function (r, i) { return r.map(function (v) { return i === 0 || rnd() < 0.25 ? null : v; }); });
    } else if (STRESS === 'long') {
      var tail = ' · Ünïcödé 数据分析 مرحبا بالعالم 📊🚀 ';
      rows = rows.map(function (r, i) { return r.map(function (v, j) { return cols[j].type === 'string' && v != null ? (i === 0 ? String(v) + tail.repeat(8) : String(v) + tail) : v; }); });
    } else if (STRESS === 'extreme') {
      var big = [0, -1, -987654.321, 1e9, 0.000123, -0.5, 2147483647];
      rows = rows.map(function (r, i) {
        return r.map(function (v, j) {
          var t = cols[j].type;
          if (num(t)) { var x = big[i % big.length]; return t === 'int' ? Math.round(x) : x; }
          if (t === 'date') return i % 2 ? '1900-01-01' : '2099-12-31';
          if (t === 'date-time') return i % 2 ? '1900-01-01T00:00:00Z' : '2099-12-31T23:59:59Z';
          return v;
        });
      });
    } else if (STRESS === 'big') {
      // 100,000 rows and ~1,000 values per text column: what an enterprise extract looks like
      var src = rows.length ? rows : [cols.map(function () { return null; })], out = new Array(100000);
      for (var i = 0; i < out.length; i++) {
        var r = src[i % src.length];
        out[i] = r.map(function (v, j) {
          var t = cols[j].type;
          if (v == null) return v;
          if (t === 'int') return Math.round(v * (0.5 + rnd()));
          if (t === 'float') return v * (0.5 + rnd());
          if (t === 'string') return v + ' ' + (i % 1000);
          return v;
        });
      }
      rows = out;
    }
    s.table.rows = rows;
    post({ type: 'note', text: 'Stress data: ' + STRESS + ' (' + rows.length.toLocaleString('en-US') + ' rows)' });
  }

  function nativeOf(type, v) {
    if (v == null) return null;
    if (type === 'date-time' || type === 'date') return new Date(type === 'date' ? v + 'T00:00:00Z' : v);
    return v;
  }
  function fmt(type, v) {
    if (v == null) return 'Null';
    if (type === 'float') return (Math.round(v * 100) / 100).toLocaleString('en-US');
    if (type === 'int') return v.toLocaleString('en-US');
    if (type === 'date-time') return new Date(v).toLocaleString('en-US');
    return String(v);
  }
  function cell(type, v, nativeOnly) {
    var n = nativeOf(type, v);
    return nativeOnly ? { value: n, nativeValue: n } : { value: n, nativeValue: n, formattedValue: fmt(type, v) };
  }
  function makeTable(name, cols, rows, opts, isSummary) {
    opts = opts || {};
    var pick = opts.columnsToIncludeById || opts.columnsToInclude;
    var idx = cols.map(function (c, i) { return i; });
    if (pick && pick.length) idx = idx.filter(function (i) { return pick.indexOf(cols[i].fieldId) >= 0 || pick.indexOf(cols[i].fieldName) >= 0; });
    var nativeOnly = opts.includeDataValuesOption === 'only-native-values';
    var columns = idx.map(function (i, j) { return { fieldName: cols[i].fieldName, fieldId: cols[i].fieldId, dataType: cols[i].dataType, index: j, isReferenced: true }; });
    var data = rows.map(function (r) { return idx.map(function (i) { return cell(cols[i].dataType, r[i], nativeOnly); }); });
    return { name: name, columns: columns, data: data, totalRowCount: data.length, isSummaryData: !!isSummary, isTotalRowCountLimited: false };
  }
  function reader(name, cols, rows, pageRows, opts, isSummary) {
    pageRows = Math.min(pageRows || 10000, 10000);
    var pageCount = Math.max(1, Math.ceil(rows.length / pageRows));
    return {
      totalRowCount: rows.length, pageCount: pageCount,
      getPageAsync: api('DataTableReader.getPageAsync', function (i) {
        if (i < 0 || i >= pageCount) throw new Error('page ' + i + ' out of range (0..' + (pageCount - 1) + ')');
        return makeTable(name, cols, rows.slice(i * pageRows, (i + 1) * pageRows), opts, isSummary);
      }),
      getAllPagesAsync: api('DataTableReader.getAllPagesAsync', function (max) {
        return makeTable(name, cols, max ? rows.slice(0, max) : rows, opts, isSummary);
      }),
      releaseAsync: function () { return Promise.resolve(); }
    };
  }
  function logicalCols(s) {
    return s.table.columns.map(function (c, i) { return { fieldName: c.name, fieldId: '[' + c.name + ']', dataType: c.type, i: i }; });
  }
  /** Summary data: encoded dimensions grouped, encoded measures aggregated, like the sheet would. */
  function summary(s) {
    var tcols = s.table.columns, at = {};
    tcols.forEach(function (c, i) { at[c.name] = i; });
    var enc = s.encoded.filter(function (e) { return e.field; });
    var missing = enc.filter(function (e) { return at[e.field] == null; });
    if (missing.length) post({ type: 'warn', text: 'Encoded fields not in this data: ' + missing.map(function (e) { return e.field; }).join(', ') });
    enc = enc.filter(function (e) { return at[e.field] != null; });
    if (!enc.length) enc = tcols.map(function (c) { return { field: c.name, fieldName: c.name }; });
    var dims = enc.filter(function (e) { return !e.agg; }), meas = enc.filter(function (e) { return e.agg; });
    var groups = new Map();
    s.table.rows.forEach(function (r) {
      var key = dims.map(function (d) { return r[at[d.field]]; });
      var k = JSON.stringify(key), g = groups.get(k);
      if (!g) { g = { key: key, acc: meas.map(function () { return { sum: 0, n: 0, min: null, max: null, set: new Set() }; }) }; groups.set(k, g); }
      meas.forEach(function (m, j) {
        var v = r[at[m.field]], a = g.acc[j];
        if (v == null) return;
        a.n++; a.set.add(v);
        if (typeof v === 'number') { a.sum += v; a.min = a.min == null ? v : Math.min(a.min, v); a.max = a.max == null ? v : Math.max(a.max, v); }
      });
    });
    var cols = dims.map(function (d) { return { fieldName: d.fieldName, fieldId: '[' + d.field + ']', dataType: tcols[at[d.field]].type }; })
      .concat(meas.map(function (m) { return { fieldName: m.fieldName, fieldId: '[' + m.fieldName + ']', dataType: m.agg === 'COUNT' || m.agg === 'COUNTD' ? 'int' : 'float' }; }));
    var rows = [];
    groups.forEach(function (g) {
      rows.push(g.key.concat(meas.map(function (m, j) {
        var a = g.acc[j];
        return { SUM: a.sum, AVG: a.n ? a.sum / a.n : null, COUNT: a.n, COUNTD: a.set.size, MIN: a.min, MAX: a.max, ATTR: a.set.size === 1 ? [...a.set][0] : null, MEDIAN: null }[m.agg];
      })));
    });
    return { cols: cols, rows: rows };
  }

  // ---------------------------------------------------------------- settings
  var store = (parentWb && parentWb.settingsFor(APP)) || {};
  q.forEach(function (v, k) { if (k.indexOf('set.') === 0) store[k.slice(4)] = v; });
  var settings = {
    get: function (k) { return store[k]; },
    set: function (k, v) { store[k] = String(v); post({ type: 'settings', settings: store }); },
    erase: function (k) { delete store[k]; post({ type: 'settings', settings: store }); },
    getAll: function () { return Object.assign({}, store); },
    saveAsync: api('settings.saveAsync', function () {
      if (MODE !== 'authoring') throw new Error('settings.saveAsync only works in authoring mode (Tableau rejects it for viewers)');
      if (parentWb) parentWb.saveSettings(APP, store);
      return Object.assign({}, store);
    }),
    addEventListener: function () { return function () {}; }
  };

  // ---------------------------------------------------------------- worksheet
  var listeners = [];
  var ws = notSimulated({
    __name: 'worksheet', name: 'Data App', sheetType: 'worksheet',
    getSummaryDataReaderAsync: api('worksheet.getSummaryDataReaderAsync', function (pageRows, opts) {
      return specP.then(function (s) { var x = summary(s); return reader('Summary Data', x.cols, x.rows, pageRows, opts, true); });
    }),
    getSummaryDataAsync: api('worksheet.getSummaryDataAsync', function (opts) {
      post({ type: 'lint', text: 'getSummaryDataAsync loads everything in one call; getSummaryDataReaderAsync pages it.' });
      return specP.then(function (s) { var x = summary(s); return makeTable('Summary Data', x.cols, opts && opts.maxRows ? x.rows.slice(0, opts.maxRows) : x.rows, opts, true); });
    }),
    getLogicalTablesAsync: api('worksheet.getLogicalTablesAsync', function () {
      return specP.then(function (s) { return [{ id: 'dataapp_table', caption: s.table.name }]; });
    }),
    getLogicalTableDataReaderAsync: api('worksheet.getLogicalTableDataReaderAsync', function (id, pageRows, opts) {
      return specP.then(function (s) { return reader(s.table.name, logicalCols(s), s.table.rows, pageRows, opts, false); });
    }),
    getLogicalTableDataAsync: api('worksheet.getLogicalTableDataAsync', function (id, opts) {
      return specP.then(function (s) {
        if (!(opts && opts.maxRows)) post({ type: 'lint', text: 'getLogicalTableDataAsync with no maxRows reads the whole table in one call; the reader pages it.' });
        return makeTable(s.table.name, logicalCols(s), opts && opts.maxRows ? s.table.rows.slice(0, opts.maxRows) : s.table.rows, opts, false);
      });
    }),
    getUnderlyingTablesAsync: api('worksheet.getUnderlyingTablesAsync', function () {
      return specP.then(function (s) { return [{ id: 'dataapp_table', caption: s.table.name }]; });
    }),
    getUnderlyingTableDataAsync: api('worksheet.getUnderlyingTableDataAsync', function (id, opts) {
      return specP.then(function (s) { return makeTable(s.table.name, logicalCols(s), opts && opts.maxRows ? s.table.rows.slice(0, opts.maxRows) : s.table.rows, opts, false); });
    }),
    getUnderlyingTableDataReaderAsync: api('worksheet.getUnderlyingTableDataReaderAsync', function (id, pageRows, opts) {
      return specP.then(function (s) { return reader(s.table.name, logicalCols(s), s.table.rows, pageRows, opts, false); });
    }),
    getDataSourcesAsync: api('worksheet.getDataSourcesAsync', function () {
      return specP.then(function (s) {
        return [{ name: s.table.name, id: 'dataapp_ds', isExtract: true, fields: logicalCols(s).map(function (c) { return { name: c.fieldName, id: c.fieldId, dataType: c.dataType }; }),
          getLogicalTablesAsync: function () { return Promise.resolve([{ id: 'dataapp_table', caption: s.table.name }]); },
          getLogicalTableDataReaderAsync: ws.getLogicalTableDataReaderAsync,
          getLogicalTableDataAsync: ws.getLogicalTableDataAsync,
          refreshAsync: api('datasource.refreshAsync', function () { return null; }) }];
      });
    }),
    getVisualSpecificationAsync: api('worksheet.getVisualSpecificationAsync', function () {
      return specP.then(function (s) {
        return { activeMarksSpecificationIndex: 0, rowFields: [], columnFields: [],
          marksSpecifications: [{ type: 'viz-extension', encodings: s.encoded.filter(function (e) { return e.field; }).map(function (e) { return { id: 'field', field: { name: e.fieldName, fieldId: '[' + e.field + ']' } }; }) }] };
      });
    }),
    getFiltersAsync: api('worksheet.getFiltersAsync', function () { return activeFilter ? [filterObj(activeFilter)] : []; }),
    getParametersAsync: api('worksheet.getParametersAsync', function () { return []; }),
    findParameterAsync: api('worksheet.findParameterAsync', function () { return null; }),
    applyFilterAsync: api('worksheet.applyFilterAsync', function (f, v) { post({ type: 'action', text: 'filter ' + f + ' = ' + brief(v) }); return f; }),
    clearFilterAsync: api('worksheet.clearFilterAsync', function (f) { return f; }),
    selectMarksByValueAsync: api('worksheet.selectMarksByValueAsync', function (sel) { post({ type: 'action', text: 'select ' + brief(sel) }); }),
    clearSelectedMarksAsync: api('worksheet.clearSelectedMarksAsync', function () {}),
    getSelectedMarksAsync: api('worksheet.getSelectedMarksAsync', function () { return { data: [] }; }),
    getHighlightedMarksAsync: api('worksheet.getHighlightedMarksAsync', function () { return { data: [] }; }),
    addEventListener: function (type, fn) {
      var l = { type: String(type), fn: fn };
      listeners.push(l); post({ type: 'listen', event: l.type, text: 'listening for ' + l.type });
      return function () { var i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); };
    },
    removeEventListener: function (type, fn) { var n = listeners.length; listeners = listeners.filter(function (l) { return !(l.type === String(type) && l.fn === fn); }); return listeners.length < n; }
  });

  // ---------------------------------------------------------------- dashboard events, driven from the workbench
  var activeFilter = null;
  function filterObj(f) {
    return { worksheetName: 'Data App', fieldName: f.field, fieldId: '[' + f.field + ']', filterType: 'categorical', isExcludeMode: false, isAllSelected: false,
      appliedValues: f.values.map(function (v) { return { value: v, nativeValue: v, formattedValue: String(v) }; }) };
  }
  function fire(type, extra) {
    var heard = listeners.filter(function (l) { return l.type === type; });
    post({ type: 'fired', event: type, heard: heard.length, text: type + (heard.length ? ' → ' + heard.length + ' listener' + (heard.length > 1 ? 's' : '') : ' → nobody listening') });
    var ev = Object.assign({ type: type, worksheet: ws, sheet: ws }, extra || {});
    heard.forEach(function (l) { try { l.fn(ev); } catch (e) { post({ type: 'error', text: type + ' handler threw: ' + (e && e.message || e) }); } });
  }
  window.addEventListener('message', function (e) {
    var m = e.data; if (!m || !m.dataappCmd || e.source !== window.parent) return;
    specP.then(function (s) {
      if (m.dataappCmd === 'filter' || m.dataappCmd === 'clear') {
        var j = s.table.columns.findIndex(function (c) { return c.name === m.field; });
        activeFilter = m.dataappCmd === 'filter' && j >= 0 ? { field: m.field, values: m.values } : null;
        s.table.rows = activeFilter ? s.allRows.filter(function (r) { return m.values.indexOf(r[j] == null ? 'Null' : String(r[j])) >= 0; }) : s.allRows;
        post({ type: 'action', text: activeFilter ? 'Dashboard filter: ' + m.field + ' = ' + m.values.join(', ') + ' (' + s.table.rows.length + ' rows)' : 'Dashboard filter cleared' });
        fire('filter-changed', { fieldName: m.field, getFilterAsync: function () { return Promise.resolve(activeFilter ? filterObj(activeFilter) : null); } });
        fire('summary-data-changed');
      } else if (m.dataappCmd === 'refresh') { post({ type: 'action', text: 'Data refreshed' }); fire('summary-data-changed'); }
      else if (m.dataappCmd === 'select') {
        post({ type: 'action', text: 'Another sheet selected marks' });
        fire('mark-selection-changed', { getMarksAsync: function () { return Promise.resolve({ data: [] }); } });
      }
    });
  });

  window.tableau = {
    TableauEventType: { SummaryDataChanged: 'summary-data-changed', FilterChanged: 'filter-changed', MarkSelectionChanged: 'mark-selection-changed', ParameterChanged: 'parameter-changed', SettingsChanged: 'settings-changed', WorkbookFormattingChanged: 'workbook-formatting-changed' },
    IncludeDataValuesOption: { AllValues: 'all-values', OnlyNativeValues: 'only-native-values', OnlyFormattedValues: 'only-formatted-values' },
    FilterUpdateType: { Add: 'add', All: 'all', Replace: 'replace', Remove: 'remove' },
    SelectionUpdateType: { Replace: 'select-replace', Add: 'select-add', Remove: 'select-remove' },
    ExtensionMode: { Authoring: 'authoring', Viewing: 'viewing' },
    extensions: {
      initializeAsync: api('extensions.initializeAsync', function () { return specP.then(function () { return undefined; }); }),
      environment: { mode: MODE, context: 'cloud', apiVersion: '1.11.0', tableauVersion: '2026.3.0', locale: 'en-us', language: 'en', operatingSystem: 'browser', uniqueUserId: 'dataapp-sim' },
      settings: settings,
      worksheetContent: { worksheet: ws },
      workbook: notSimulated({ __name: 'workbook', getAllDataSourcesAsync: api('workbook.getAllDataSourcesAsync', function () { return ws.getDataSourcesAsync(); }) }),
      ui: notSimulated({ __name: 'ui' })
    }
  };

  window.addEventListener('error', function (e) { post({ type: 'error', text: (e.message || 'error') + (e.filename ? ' (' + e.filename.split('/').pop() + ':' + e.lineno + ')' : '') }); });
  window.addEventListener('unhandledrejection', function (e) { post({ type: 'error', text: 'Unhandled: ' + (e.reason && e.reason.message || e.reason) }); });
  var ce = console.error;
  console.error = function () { post({ type: 'error', text: [].map.call(arguments, String).join(' ') }); return ce.apply(console, arguments); };
  post({ type: 'boot', app: APP, mode: MODE, src: SRC });
  idleSoon();
})();
