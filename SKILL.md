---
name: tableau-data-app-build
description: 'Build rules for EVERY Tableau data app (a viz extension packaged in a .twbx via scaffold-data-app): read the sheet''s own data with getSummaryDataReaderAsync, never queryAsync or readMetadataAsync, so the app never touches the VizQL Data Service or its 429 / internal-error, and test it on localhost before any .twbx is built. Use whenever a data app is built, edited, fixed, re-versioned, packaged or republished, in chat or code, alongside the tableau-data-app-authoring plugin skill (this one wins where they disagree). Trigger on: data app, build/vibe-code a Tableau app, scaffold-data-app, publish my data app, data app shows nothing, queryAsync internal-error, 429 API usage limit reached, readMetadataAsync failed, no data source found, republished but still old version, any edit to a data app''s app.js, .trex, manifest.json or .twb. Not for dashboard extensions hosted at your own URL (tableau-extensions) or native workbooks (tableau-workbook-authoring).'
---

# Tableau data app: the build that never hits the 429

Source: <https://www.tableauops.com/ai/build-tableau-data-app> (and the 429 page,
<https://www.tableauops.com/ai/tableau-data-app-429-error>). This is the pattern that has worked on every data app
built so far. Follow it on every build, from a first app to a one-line fix.

## Localhost first, every time

**Never build a `.twbx` until the app has run on localhost.** Every new app, every edit, every one-line fix:
run it locally with the `dataapp` simulator (step 7), look at it, fix it, and only then bump, package and publish.
Cloud is not the test bench: each upload costs a version bump and a minute, and a broken app there only says
`internal-error`. If the local run can't happen, stop and tell the user why before packaging; never skip it
silently.

## The one rule

**A data app reads its own sheet's data. It never calls the VizQL Data Service.**

- `queryAsync` and `readMetadataAsync` go through the VizQL Data Service (VDS). So do the Tableau MCP's
  `query-datasource` and `get-datasource-metadata` tools. VDS is capped at **100 queries per hour per Creator
  license, shared site-wide** (sandboxes like 10ax have almost none). Over the cap, MCP calls return **429** and the
  app's `queryAsync` / `readMetadataAsync` fail with a bare `internal-error`, on every kind of data (embedded CSV,
  Excel, extract, published Hyper).
- Instead: put the fields on the sheet's **Data** (`field`) encoding, so Tableau queries them itself when it draws the
  sheet, and the app reads the result with `getSummaryDataReaderAsync`. That path never touches VDS.
- Trade-off to tell the user once: the app shows what is on its sheet; it can't run arbitrary queries at runtime. To
  change the data, change the fields on the sheet and republish.

### Where this overrides the tableau-data-app-authoring plugin skill

Use the plugin skill's scripts (`apply_plan.py`, `wire_datasource.py`, `declare_origins.py`, `package_twbx.py`,
`summarize_publish_access.py`) and its publish flow. Ignore these parts of it:

| Plugin skill says | Do this instead |
| --- | --- |
| Introspect with `get-datasource-metadata` / `query-datasource` | Field names from the file header row, or `list-datasources` (REST) + workbook XML / the owner (step 2) |
| `ds.readMetadataAsync()` / `ds.queryAsync(query)` in `app.js` | `worksheet.getSummaryDataReaderAsync` (step 6) |
| "The host worksheet declares no encodings" | Declare the `field` encoding and put every field on it (steps 4 and 5) |
| "Query the datasource live with `queryAsync()` instead of hardcoding" | The sheet read *is* live: Tableau re-queries on every render |
| Starter `pickDataSource()` / `getAllDataSourcesAsync()` loop | Delete it; the app reads `worksheetContent.worksheet` |

If you are reading this mid-build and `app.js` already calls `queryAsync` or `readMetadataAsync`, rip those calls
out before doing anything else.

## Preflight (once per site, check before step 1)

- **Settings → Packages → Allow Packages on this Site** is checked and saved. Without it `scaffold-data-app` returns
  **403 Forbidden**. It's a site-admin setting on its own Packages tab, not under Extensions.
- The user's site role is **Creator** or **Explorer (can publish)**.
- Claude has the Tableau Cloud connector (`scaffold-data-app`, `request-workbook-upload`, `publish-workbook`) and the
  Tableau plugin (its `tableau-data-app-authoring` skill holds the scripts). Locate that skill's `scripts/` folder;
  call it `$PLUGIN`.
- **This skill's scripts (`$SKILL`):** the `scripts/` folder next to this file if it exists. If it doesn't (the skill
  was installed as a single `.md` file), first write every file in the **Appendix** at the bottom of this file,
  byte for byte, into a `skill-scripts/` folder in the working directory, and use that folder as `$SKILL`.
- **The localhost tester (`$DATAAPP`):** the full `dataapp` tool when there is one (Node 22+):
  `tools/dataapp/dataapp.mjs` in the `tableau-data-apps` repo, else `dataapp/dataapp.mjs` next to this file.
  With neither (e.g. claude.ai chat), use `$SKILL/preview.py` (Python only).
- **Do not "test the connection" with `get-datasource-metadata` or `query-datasource`.** A 429 there proves nothing
  about the app, and each probe spends the site's hourly budget. Probe with REST (`list-datasources`) if at all.

## The ten steps

### 1. Scaffold

Call `scaffold-data-app` with the app name. The zip link (`downloadUrl` / `s3URL`) expires in about **60 seconds**:
download it in the very next command, then unzip and apply the plan with `$PLUGIN/apply_plan.py` exactly as the
plugin skill says. Expired link → call scaffold again; never hand-build the template.

### 2. Get field names without the Data Service

- **Embedded CSV / Excel:** read the header row of the file itself (and the sheet/table name for Excel).
- **Published data source:** find it with `list-datasources` (REST). Get field names from a workbook that already uses
  it (`get-workbook`, `download-workbook` and read the `.twb`), or ask the owner.
- Never `get-datasource-metadata` or `query-datasource` here.

### 3. Wire the data source

Write the descriptor and run `$PLUGIN/wire_datasource.py`. Never hand-edit the `<datasources>` XML. List only the
fields the app will show. Datatypes: count a column as `real`/`integer` only if every value parses as a number.

**On Windows**, run the plugin's path-checking scripts (`apply_plan.py`, `wire_datasource.py`, `declare_origins.py`)
through the wrapper, which turns backslashes into forward slashes:

```
python "$SKILL/winrun.py" "$PLUGIN/wire_datasource.py" "<App>/<App>.twb" descriptor.json
```

Run `package_twbx.py` directly, **without** the wrapper (through it, it can report an embedded CSV as missing).

### 4 + 5. Declare the Data encoding and put the fields on it

One command does both, idempotently:

```
python "$SKILL/wire_encodings.py" "<App>"            # the finalized workspace folder
python "$SKILL/wire_encodings.py" "<App>" --fields "Region,Sales"   # only some fields
```

It does, for every worksheet hosting the app:

1. Adds `<encoding id="field">` (display name **Data**, all four role types, `max-count` 50) to
   `extensions/data-app.trex` **and** to the manifest copy inside the `.twb`'s `<referenced-extensions>`. Both copies
   must carry it.
2. Adds a `column-instance` per field to the view's `datasource-dependencies`: dimensions as
   `[none:Field:nk]` (derivation `None`), measures as `[sum:Field:qk]` (derivation `Sum`). Existing instances (a
   `ctd:`, `mn:` or calc you added on purpose) are kept and encoded too.
3. Writes `<encodings>` right after `</add-in>` in the pane: one `<custom encoding-id='{GUID}'
   column='[federated.XXX].[none:Field:nk]' custom-type-name='field' />` per instance, same `federated.XXX` (or
   `sqlproxy.XXX`) everywhere, its own stable GUID each.

To do it by hand (only if the script can't run), make exactly those three edits; the XML is in the guide's step 4
and 5.

### 6. Read the sheet's data in app.js

This is the **only** data call. Template: `assets/read-sheet.js` (single-file install: `$SKILL/read-sheet.js`).

```js
await tableau.extensions.initializeAsync();
const sheet = tableau.extensions.worksheetContent.worksheet;
const reader = await sheet.getSummaryDataReaderAsync(undefined, { ignoreSelection: true });
const table = await reader.getAllPagesAsync();
await reader.releaseAsync();
// table.columns[i].fieldName ; table.data[row][col].value / .formattedValue
```

- Find columns **by name**, not position, and match loosely: the summary table names a measure `SUM(Sales)` and a
  dimension `Region`. Strip a leading `AGG(`/`SUM(`/`CNT(` wrapper when matching.
- Re-read on `TableauEventType.SummaryDataChanged` so filters and refreshes flow through.
- Show a plain message when a field the app needs isn't on the Data tile, naming it. Never a blank panel.
- Summary reads need no extra permissions: the viewer reads what they can already see.
- **Never write `queryAsync` / `readMetadataAsync` as the default build path.** The sheet read always comes first. An app
  that also opens in Tableau Studio (where it's all internal and the 429 doesn't apply) may keep a `queryAsync`
  fallback that runs only when the sheet read comes back empty; in the packaged data app the fields are on the sheet,
  so it never fires. Don't add one to a new data app unless it's meant to run in Studio too.
- Row-level data instead of aggregates: `getLogicalTableDataReaderAsync` (or `getUnderlyingTableDataReaderAsync`).
  It needs `<permission>full data</permission>` in the `.trex` and every viewer needs **Download Full Data**, or it
  fails for them. It has worked on Cloud on embedded CSVs, but treat it as likely, not guaranteed: fall back to the
  summary read if it throws.

Everything after `getAllPagesAsync()` is ordinary web code, written from the user's description.

**Sandbox rules that bite every app:** the iframe's origin is `null`, so the package's own font files get
CORS-blocked (inline fonts as `data:` URIs in CSS); `allowedOrigins` is usually empty, so no CDNs (vendor D3 etc.
into `content/src/`); no package-relative `fetch()`; Tableau may swallow clicks and keys meant for the sheet, so
don't rely on keyboard shortcuts.

### 7. Test on localhost (required before any .twbx)

```
node "$DATAAPP" dev "<App>"       # background; workbench at http://localhost:45108 (PORT overrides)
node "$DATAAPP" doctor "<App>"    # package, load and privacy checks; must exit 0
node "$DATAAPP" shot "<App>"      # PNGs at strip, tile, full and phone, light and dark -> ./dataapp-shots/<App>/
```

- `dev` runs the app's own package unchanged in a browser; only `tableau.extensions.*.js` is swapped for a simulator.
  It reads the app's embedded data file. For a **published** data source, export its rows to CSV (View Data →
  Download, or ask the user) and drop it in a `fixtures/` folder next to the app.
- **Look at the shots yourself** (open the PNGs). Pass = the app draws real data at tile and phone size, in light and
  dark, with no blank panel, error text or missing-field message. Fix `app.js` and rerun until it passes.
- **Claude Code:** start `dev` in the background and give the user the localhost link to click through it too.
- **claude.ai chat:** the user can't open the sandbox's localhost, so take the screenshots there (below) and show them
  in the chat.
- `shot` needs Chrome, Edge or Chromium (`DATAAPP_BROWSER` points at another). Without one, still run `doctor`, and
  tell the user no screenshots were taken before you package.

**No `dataapp` (claude.ai chat, or no Node 22):** use the bundled preview instead. Same rule, same pass bar.

```
python "$SKILL/preview.py" "<App>"                 # serve on localhost:38511, screenshot tile/phone/full, exit
python "$SKILL/preview.py" "<App>" --serve         # keep serving for a person to click through
python "$SKILL/preview.py" "<App>" --csv rows.csv  # data from a CSV (published sources: export rows first)
python "$SKILL/preview.py" "<App>" --theme both     # light AND dark shots (<size>-dark.png)
python "$SKILL/preview.py" "<App>" --inject drive.js # load a test driver into the served page (e.g. omni-search-data-apps's drive-search.js)
```

It serves the package unchanged with a small Extensions API simulator that answers the sheet reads from the app's
embedded CSV, Excel or Hyper file (aggregated the way the Data encoding asks: `SUM(Sales)` by `Region`), and draws
every error in a red bar on the page: uncaught errors, `console.error`, any `queryAsync` / `readMetadataAsync` call
(it fails them, like Cloud does), and any API the simulator doesn't know. Screenshots land in
`preview-shots/<App>/`; it uses Playwright if installed, else a local Chrome/Edge/Chromium. Exit 1 = fix and rerun.
It picks a free port if 38511 is busy, and refuses to pass unless the page it served is this app. Open the shots and show them to the user.

- Only when this passes, go on to step 8.

### 8. Bump the version in every place, every publish

```
python "$SKILL/bump_version.py" "<App>" 1.0.1      # or: patch | minor | major
```

It sets the same version in `manifest.json`, the `.trex` `extension-version`, the `.twb` twice (the `add-in` and
under `referenced-extensions`) and an `APP_VERSION`/`VERSION` constant in `app.js` if there is one, then checks they
agree. Miss one and Tableau keeps serving the cached package, so a fix seems to do nothing. A first publish of a fresh
scaffold can keep 1.0.0; every republish bumps.

### 9. Check, then package

```
python "$SKILL/check_app.py" "<App>"     # fails on any of the mistakes on this page
python "$PLUGIN/package_twbx.py" "<App>"
```

`check_app.py` fails if: `queryAsync`/`readMetadataAsync` is the app's default data path (no sheet read at all), the `field` encoding is missing from the `.trex` or the `.twb` copy, a hosting
pane has no `<encodings>`, versions disagree, a row-level reader is used without `full data`, or `<datasources />` is
still empty. Fix what it reports. Never zip by hand: an extra folder level breaks the workbook.

### 10. Publish

1. `request-workbook-upload` → upload URL. (If `publish-workbook` accepts `workbookFilePath`, pass the path instead.)
2. PUT the `.twbx` within **60 seconds**, sending every header in `requiredHeaders`:
   `curl -fsS -X PUT -H "Content-Type: application/octet-stream" --data-binary "@<App>.twbx" "<upload url>"`
3. `publish-workbook` with the upload id; `overwrite: true` when republishing. No project → **Personal Space**.
4. Run `$PLUGIN/summarize_publish_access.py` on the result and relay it.

All REST: none of it touches VDS, so it works even while the site is at its VDS limit.

## How you know it worked

- Open the sheet in Tableau Cloud: the app loads with data. (`get-view-image` can't render data apps; it returns a
  sign-in page. Open it in a browser or ask the user to.)
- **Settings → Packages → Packages** lists the app at the new version.
- In the site's activity log the app shows only `create-summary-data-table-reader` / `get-data-table-reader-page`
  reads (or `create-logical-data-table-reader`), never VDS traffic.

## Symptoms → cause

| Symptom | Cause | Fix |
| --- | --- | --- |
| `scaffold-data-app` 403 | Packages off for the site | Settings → Packages → Allow Packages on this Site → Save |
| App blank; console `internal-error` from `queryAsync`/`readMetadataAsync` | VDS over its allowance | Steps 4-6; remove every VDS call |
| MCP `query-datasource` / `get-datasource-metadata` 429 while REST works | Same VDS allowance | Stop calling them; step 2 |
| "no data source found in the workbook" | `<datasources />` not wired | Step 3 (re-scaffold if a half-wired `.twb` refuses) |
| Summary table empty or missing fields | Fields not on the Data encoding, or encoding only in the `.trex` | Rerun `wire_encodings.py`; check both copies |
| Republished, still old behavior | A version was missed | `bump_version.py`, republish |
| "unexpected error opening the packaged workbook" / "no extension .trex files" | Hand-zipped, nested folder | `package_twbx.py` |
| Fonts missing, CDN script blocked | `null`-origin sandbox, no allowed origins | Inline fonts as data URIs, vendor libraries |
| Upload URL / scaffold link "expired" | 60-second links | Re-request and use immediately |
| Row-level read fails for some viewers | No Download Full Data permission | Grant it, or fall back to the summary read |

## Editing an app that already exists

Read its `Resources/.agents/` docs first. Run `check_app.py` before touching anything: an older app may still call
`queryAsync` as its default path; convert it (steps 4-6) as part of the edit and say so. Then: change → **localhost
test (step 7)** → `bump_version.py` → `check_app.py` → package → publish with `overwrite: true`. Have only the
published `.twbx`? `node "$DATAAPP" dev "<App>.twbx"` unpacks it next to itself and runs it.
