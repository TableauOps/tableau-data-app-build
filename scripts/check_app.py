"""Step 8 preflight: fail on every mistake the no-429 build pattern exists to avoid. Run before package_twbx.py.

  python check_app.py "<App>"

Exit 0 = clean (warnings may print), 1 = fix what it reports.
"""
import glob, json, os, re, sys

fails, warns = [], []


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    ws = sys.argv[1]
    twbs = glob.glob(os.path.join(ws, '*.twb'))
    mans = glob.glob(os.path.join(ws, 'Packages', '*', 'manifest.json'))
    if len(twbs) != 1 or len(mans) != 1:
        print('x not a data app workspace (need one <App>.twb and one Packages/<id>/manifest.json at its root)')
        sys.exit(1)
    pkg = os.path.dirname(mans[0])
    pid = json.load(open(mans[0], encoding='utf-8')).get('id', '')
    twb = open(twbs[0], encoding='utf-8').read()
    trexs = glob.glob(os.path.join(pkg, 'extensions', '*.trex'))
    trex = open(trexs[0], encoding='utf-8').read() if trexs else ''
    if not trexs:
        fails.append('no extensions/*.trex in the package')

    # the app's own code (skip Tableau's bundled library)
    code = {}
    for p in glob.glob(os.path.join(pkg, 'content', '**', '*.*'), recursive=True):
        if p.endswith(('.js', '.mjs', '.html')) and 'tableau.extensions' not in os.path.basename(p):
            code[os.path.relpath(p, ws)] = open(p, encoding='utf-8', errors='replace').read()

    alljs = '\n'.join(code.values())
    summary = 'getSummaryDataReaderAsync' in alljs
    rowlevel = re.search(r'get(Logical|Underlying)TableDataReaderAsync', alljs)
    sheet_read = bool(summary or rowlevel)

    # queryAsync / readMetadataAsync must never be the default path. With no sheet read they ARE the path: fail.
    # Behind a sheet read they are a fallback that only fires when the sheet is empty (e.g. the app opened in
    # Tableau Studio, where it's all internal and the 429 doesn't apply); in the packaged app the fields are on the
    # sheet, so it never fires. Note it, don't fail it.
    for path, src in code.items():
        for call in ('queryAsync', 'readMetadataAsync'):
            for m in re.finditer(r'\.\s*%s\s*\(' % call, src):
                line = src.count('\n', 0, m.start()) + 1
                if sheet_read:
                    warns.append('%s:%d %s is present; OK only as the fallback after an empty sheet read, never first'
                                 % (path, line, call))
                else:
                    fails.append('%s:%d %s is the default data path (VizQL Data Service: 429 / internal-error in a '
                                 'data app). Read the sheet with getSummaryDataReaderAsync instead' % (path, line, call))

    if not sheet_read and not any(re.search(r'\.\s*queryAsync\s*\(', s) for s in code.values()):
        fails.append('no getSummaryDataReaderAsync (or logical/underlying table reader) in the app: it reads no data')
    if rowlevel and not re.search(r'<permission>\s*full data\s*</permission>', trex):
        fails.append('row-level reader used but the .trex lacks <permission>full data</permission>')
    if rowlevel:
        warns.append('row-level reader: every viewer needs Download Full Data; fall back to the summary read on error')

    if not re.search(r"""<encoding\s+id=['"]field['"]""", trex):
        fails.append('.trex has no <encoding id="field"> (run wire_encodings.py)')
    refs = re.findall(r'<referenced-extension>.*?</referenced-extension>', twb, re.S)
    if not any(re.search(r"""<encoding\s+id=['"]field['"]""", r) for r in refs):
        fails.append(".twb referenced-extensions manifest copy has no field encoding (run wire_encodings.py)")

    if re.search(r'<datasources\s*/>', twb):
        fails.append('.twb still has an empty <datasources /> (wire it with wire_datasource.py)')

    for sheet in re.findall(r'<worksheet [^>]*>.*?</worksheet>', twb, re.S):
        if '<add-in ' not in sheet:
            continue
        name = re.search(r"<worksheet [^>]*name='([^']*)'", sheet).group(1)
        if summary and not re.search(r"</add-in>\s*<encodings>.*?custom-type-name='field'", sheet, re.S):
            fails.append("worksheet '%s': no fields on the Data encoding, so the summary read comes back empty "
                         "(run wire_encodings.py)" % name)
        for col in re.findall(r"<custom [^>]*column='([^']+)'[^>]*custom-type-name='field'", sheet):
            inst = col.split('].', 1)[-1]
            if "name='%s'" % inst not in sheet:
                fails.append("worksheet '%s': encoding points at %s, which has no column-instance" % (name, inst))

    # versions
    vs = {('manifest.json', json.load(open(mans[0], encoding='utf-8')).get('version'))}
    for v in re.findall(r"""<worksheet-extension[^>]*extension-version=['"]([^'"]+)['"]""", trex):
        vs.add(('.trex', v))
    for tag in re.findall(r'<add-in [^>]*>|<worksheet-extension [^>]*>', twb):
        if pid in tag:
            m = re.search(r"extension-version='([^']+)'", tag)
            if m:
                vs.add(('.twb ' + tag.split()[0][1:], m.group(1)))
    if len({v for _, v in vs}) != 1:
        fails.append('versions disagree: ' + ', '.join('%s %s' % p for p in sorted(vs)) + ' (run bump_version.py)')

    for w in warns:
        print('! ' + w)
    for f in fails:
        print('x ' + f)
    if fails:
        sys.exit(1)
    print('ok %s reads its sheet first at %s; queryAsync is not the default path' % (pid, next(iter(vs))[1]))


if __name__ == '__main__':
    main()
