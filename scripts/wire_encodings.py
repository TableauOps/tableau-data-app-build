"""Steps 4 + 5 of the data app build: declare the `field` (Data) encoding and put the sheet's fields on it, so
Tableau queries them when it draws the sheet and app.js can read them with getSummaryDataReaderAsync.

Run it after wire_datasource.py, on the finalized workspace folder. Idempotent: rerun it any time.

  python wire_encodings.py "<App>"                         every field in the view's datasource-dependencies
  python wire_encodings.py "<App>" --fields "Region,Sales"  only these fields (plus nothing else)

What it edits:
  1. Packages/<id>/extensions/*.trex      adds <encoding id="field"> if missing
  2. <App>.twb <referenced-extensions>    adds the same encoding to the manifest copy Tableau keeps in the workbook
  3. <App>.twb each worksheet with the app's <add-in>:
       - a column-instance per field in its (first) datasource-dependencies, if the field has none yet
         dimensions -> [none:F:nk] (dates / numbers as dimensions -> [none:F:ok]); measures -> [sum:F:qk]
       - <encodings> right after </add-in>, one <custom ... custom-type-name='field'/> per column-instance
"""
import glob, os, re, sys, uuid

ENCODING_TREX = '''    <encoding id="field">
      <display-name>Data</display-name>
      <role-spec>
        <role-type>discrete-dimension</role-type>
        <role-type>discrete-measure</role-type>
        <role-type>continuous-dimension</role-type>
        <role-type>continuous-measure</role-type>
      </role-spec>
      <fields max-count="50" />
      <encoding-icon token="level" />
    </encoding>
'''
ENCODING_TWB = '''          <encoding id='field'>
            <display-name>Data</display-name>
            <role-spec>
              <role-type>discrete-dimension</role-type>
              <role-type>discrete-measure</role-type>
              <role-type>continuous-dimension</role-type>
              <role-type>continuous-measure</role-type>
            </role-spec>
            <fields max-count='50' />
            <encoding-icon token='level' />
          </encoding>
'''


def die(msg):
    print('x ' + msg)
    sys.exit(1)


def attrs(tag):
    return dict(re.findall(r"""([\w:-]+)=['"]([^'"]*)['"]""", tag))


def esc(s):
    return s.replace('&', '&amp;').replace("'", '&apos;').replace('<', '&lt;')


def main():
    args = sys.argv[1:]
    if not args:
        die(__doc__)
    ws_dir = args[0]
    only = None
    if '--fields' in args:
        i = args.index('--fields')
        only = [f.strip().strip('[]') for f in args[i + 1].split(',') if f.strip()]

    twbs = glob.glob(os.path.join(ws_dir, '*.twb'))
    trexs = glob.glob(os.path.join(ws_dir, 'Packages', '*', 'extensions', '*.trex'))
    if len(twbs) != 1:
        die('expected one .twb at the workspace root, found %d' % len(twbs))
    if not trexs:
        die('no Packages/<id>/extensions/*.trex in the workspace')

    # 1. the .trex
    for trex in trexs:
        t = open(trex, encoding='utf-8').read()
        if not re.search(r"""<encoding\s+id=['"]field['"]""", t):
            if t.count('</worksheet-extension>') != 1:
                die('%s: expected one </worksheet-extension>' % trex)
            t = t.replace('</worksheet-extension>', ENCODING_TREX + '  </worksheet-extension>')
            open(trex, 'w', encoding='utf-8', newline='').write(t)
            print('+ field encoding declared in', os.path.basename(trex))
        else:
            print('= field encoding already in', os.path.basename(trex))

    twb = twbs[0]
    x = open(twb, encoding='utf-8').read()

    # 2. the manifest copy inside the .twb
    def add_ref_enc(m):
        block = m.group(0)
        if re.search(r"""<encoding\s+id=['"]field['"]""", block):
            return block
        return block.replace('</worksheet-extension>', ENCODING_TWB + '        </worksheet-extension>')
    x2 = re.sub(r'<referenced-extension>.*?</referenced-extension>', add_ref_enc, x, flags=re.S)
    print('+ field encoding added to the .twb manifest copy' if x2 != x else '= .twb manifest copy already has it')
    x = x2

    # 3. per worksheet hosting the app
    hosted = 0

    def do_sheet(m):
        nonlocal hosted
        sheet = m.group(0)
        if '<add-in ' not in sheet:
            return sheet
        hosted += 1
        name = attrs(re.match(r'<worksheet [^>]*>', sheet).group(0)).get('name', '')
        dm = re.search(r"<datasource-dependencies datasource='([^']+)'>(.*?)</datasource-dependencies>", sheet, re.S)
        if not dm:
            die("worksheet '%s' has no datasource-dependencies: run wire_datasource.py first" % name)
        ds, body = dm.group(1), dm.group(2)
        cols = []
        for tag in re.findall(r'<column\s[^>]*?>', body):
            a = attrs(tag)
            if 'name' in a:
                cols.append(a)
        known = {c['name'].strip('[]') for c in cols}
        if only:
            missing = [f for f in only if f not in known]
            if missing:
                die("worksheet '%s': not in datasource-dependencies: %s (wire them with wire_datasource.py)"
                    % (name, ', '.join(missing)))
        insts = [attrs(t) for t in re.findall(r'<column-instance\s[^>]*?/>', body)]
        have = {i.get('column', '').strip('[]') for i in insts}
        new = ''
        for c in cols:
            f = c['name'].strip('[]')
            if (only and f not in only) or f in have:
                continue
            measure = c.get('role') == 'measure'
            dt = c.get('datatype', 'string')
            if measure:
                deriv, inst, typ = 'Sum', '[sum:%s:qk]' % f, 'quantitative'
            elif dt in ('date', 'datetime', 'integer', 'real'):
                deriv, inst, typ = 'None', '[none:%s:ok]' % f, 'ordinal'
            else:
                deriv, inst, typ = 'None', '[none:%s:nk]' % f, 'nominal'
            new += ("            <column-instance column='[%s]' derivation='%s' name='%s' pivot='key' type='%s' />\n"
                    % (esc(f), deriv, esc(inst), typ))
            insts.append({'column': '[%s]' % f, 'name': inst})
        if new:
            body2 = body.rstrip(' ') + new + '          '
            sheet = sheet.replace(dm.group(0),
                                  "<datasource-dependencies datasource='%s'>%s</datasource-dependencies>" % (ds, body2), 1)
        use = [i for i in insts if not only or i.get('column', '').strip('[]') in only]
        if not use:
            die("worksheet '%s': no fields to encode" % name)
        enc = '\n            <encodings>\n' + ''.join(
            "              <custom encoding-id='{%s}' column='[%s].%s' custom-type-name='field' />\n"
            % (str(uuid.uuid5(uuid.NAMESPACE_URL, 'data-app/%s/%s/%s' % (name, ds, i['name']))).upper(),
               ds, esc(i['name'].replace('&apos;', "'"))) for i in use) + '            </encodings>'
        sheet = re.sub(r'(</add-in>)\s*<encodings>.*?</encodings>', r'\1', sheet, flags=re.S)
        sheet = sheet.replace('</add-in>', '</add-in>' + enc, 1)
        print("+ worksheet '%s': %d field(s) on the Data encoding (%s)" % (name, len(use), ds))
        return sheet

    x = re.sub(r'<worksheet [^>]*>.*?</worksheet>', do_sheet, x, flags=re.S)
    if not hosted:
        die('no worksheet in the .twb hosts the app (no <add-in>)')
    open(twb, 'w', encoding='utf-8', newline='').write(x)
    print('ok', twb)


if __name__ == '__main__':
    main()
