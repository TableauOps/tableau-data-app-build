"""Step 7: set one version everywhere Tableau reads it, then check they all agree.

  python bump_version.py "<App>" 1.0.1
  python bump_version.py "<App>" patch|minor|major
  python bump_version.py "<App>" --check          only report the versions found

Places: Packages/<id>/manifest.json "version"; the .trex extension-version; the .twb add-in extension-version and
the referenced-extensions worksheet-extension extension-version; an APP_VERSION / VERSION string constant in
content/src/*.js if there is one. Miss one and Tableau serves the cached package.
"""
import glob, json, os, re, sys


def die(msg):
    print('x ' + msg)
    sys.exit(1)


def find(ws):
    mans = glob.glob(os.path.join(ws, 'Packages', '*', 'manifest.json'))
    if len(mans) != 1:
        die('expected one Packages/<id>/manifest.json, found %d' % len(mans))
    pkg = os.path.dirname(mans[0])
    twbs = glob.glob(os.path.join(ws, '*.twb'))
    if len(twbs) != 1:
        die('expected one .twb at the workspace root')
    trexs = glob.glob(os.path.join(pkg, 'extensions', '*.trex'))
    js = glob.glob(os.path.join(pkg, 'content', 'src', '*.js'))
    js = [j for j in js if 'tableau.extensions' not in os.path.basename(j)]
    return mans[0], trexs, twbs[0], js


JS_RE = re.compile(r"""((?:APP_VERSION|VERSION)\s*[:=]\s*['"])(\d+\.\d+\.\d+)(['"])""")


def versions(man, trexs, twb, js):
    out = []
    m = json.load(open(man, encoding='utf-8'))
    pid = m.get('id')
    out.append(('manifest.json', m.get('version')))
    for t in trexs:
        s = open(t, encoding='utf-8').read()
        for v in re.findall(r"""<worksheet-extension[^>]*extension-version=['"]([^'"]+)['"]""", s):
            out.append((os.path.basename(t), v))
    s = open(twb, encoding='utf-8').read()
    for tag in re.findall(r"<add-in [^>]*>", s):
        if pid in tag:
            out.append(('.twb add-in', re.search(r"extension-version='([^']+)'", tag).group(1)))
    for tag in re.findall(r"<worksheet-extension [^>]*>", s):
        if pid in tag:
            out.append(('.twb referenced-extensions', re.search(r"extension-version='([^']+)'", tag).group(1)))
    for j in js:
        for g in JS_RE.findall(open(j, encoding='utf-8').read()):
            out.append((os.path.basename(j), g[1]))
    return pid, out


def main():
    if len(sys.argv) < 3:
        die(__doc__)
    ws, arg = sys.argv[1], sys.argv[2]
    man, trexs, twb, js = find(ws)
    pid, found = versions(man, trexs, twb, js)
    if arg == '--check':
        for where, v in found:
            print('  %-28s %s' % (where, v))
        vs = {v for _, v in found}
        if len(vs) != 1:
            die('versions disagree: %s' % ', '.join(sorted(map(str, vs))))
        print('ok all at', vs.pop())
        return
    cur = json.load(open(man, encoding='utf-8')).get('version', '1.0.0')
    if arg in ('patch', 'minor', 'major'):
        a, b, c = (int(p) for p in cur.split('.'))
        new = {'patch': '%d.%d.%d' % (a, b, c + 1), 'minor': '%d.%d.0' % (a, b + 1), 'major': '%d.0.0' % (a + 1)}[arg]
    elif re.fullmatch(r'\d+\.\d+\.\d+', arg):
        new = arg
    else:
        die('version must be X.Y.Z or patch|minor|major')

    s = open(man, encoding='utf-8').read()
    s = re.sub(r'("version"\s*:\s*")[^"]*(")', r'\g<1>%s\2' % new, s, count=1)
    open(man, 'w', encoding='utf-8', newline='').write(s)
    for t in trexs:
        s = open(t, encoding='utf-8').read()
        s = re.sub(r"""(<worksheet-extension[^>]*extension-version=['"])[^'"]+""", r'\g<1>' + new, s)
        open(t, 'w', encoding='utf-8', newline='').write(s)
    s = open(twb, encoding='utf-8').read()

    def fix(m):
        tag = m.group(0)
        return re.sub(r"extension-version='[^']+'", "extension-version='%s'" % new, tag) if pid in tag else tag
    s = re.sub(r"<add-in [^>]*>", fix, s)
    s = re.sub(r"<worksheet-extension [^>]*>", fix, s)
    open(twb, 'w', encoding='utf-8', newline='').write(s)
    for j in js:
        s = open(j, encoding='utf-8').read()
        s2 = JS_RE.sub(lambda m: m.group(1) + new + m.group(3), s)
        if s2 != s:
            open(j, 'w', encoding='utf-8', newline='').write(s2)

    _, found = versions(man, trexs, twb, js)
    for where, v in found:
        print('  %-28s %s' % (where, v))
    if {v for _, v in found} != {new}:
        die('some places did not take %s' % new)
    if not any(w == '.twb add-in' for w, _ in found):
        die('no add-in for %s in the .twb' % pid)
    print('ok %s -> %s' % (cur, new))


if __name__ == '__main__':
    main()
