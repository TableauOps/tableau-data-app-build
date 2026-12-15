# dataapp: a local dev loop for Tableau data apps

Data apps can't open in Tableau Desktop, so the usual loop is package, upload
to Cloud, open the view, and debug blind. `dataapp` runs your app's own package in
a browser instead, with the Tableau Extensions library swapped for a
simulator, and checks the package before it ever reaches Cloud.

Needs Node 22 or newer. Nothing else: no install step, no account, and
nothing leaves your machine.

## Five minutes, start to finish

1. Download your data app from Tableau Cloud (the workbook's `...` menu,
   Download) or use the folder your scaffold made.
2. In that folder:

   ```
   npx dataapp dev "My App.twbx"
   ```

   The .twbx is unpacked to a `My App/` folder beside it and the workbench
   opens at http://localhost:45108 with your app running on its own data.
3. Edit the files under `My App/Packages/<id>/content/`, then reload the workbench.
4. Check it, and zip it back up:

   ```
   npx dataapp doctor "My App"
   npx dataapp pack "My App"
   ```

5. Upload `My App.twbx` in Tableau Cloud (Explore, New, Upload Workbook).

## Commands

```
dataapp dev [target]      run the app in the workbench (PORT overrides 45108)
dataapp doctor [target]   package, load and performance checks; exit 1 on a failure
dataapp shot [target]     PNGs at strip, tile, full and phone sizes, light and dark
dataapp pack [folder]     zip an app folder back into a .twbx
dataapp list [target]     the apps dataapp can see
```

A target is a `.twbx`, an app folder (a `.twb` next to a `Packages/`
folder), or a folder holding either. Leave it out to use the current folder.
Only `dev` on a `.twbx` writes anything: the folder beside it. Every other
command reads a `.twbx` without unpacking it next to you.

## dev: the workbench

- **Your package, unmodified.** Only `tableau.extensions.*.js` is answered by
  the simulator.
- **Data.** Your app's own data source, or any CSV in a `fixtures/` folder
  next to the app, the .twbx or the current folder, swapped live. dataapp ships
  one fixture: a synthetic Admin Insights Job Performance table.
- **Published data sources and extracts.** A published source can't run
  locally; export its rows to CSV (View Data, then Download) and drop the
  file in `fixtures/`. `.hyper` extracts are read directly when Python has
  `tableauhyperapi` installed; otherwise use the same CSV route.
- **Sizes, theme and mode.** Strip 1100×56, Tile 560×260, Full 1200×780,
  Phone 390×720, or Custom: drag the right edge, bottom edge or corner of the
  canvas (Shift snaps to 10 px), or click the size readout to type one like
  `800x450`. Custom is kept in the link and in the browser. Viewing mode makes `settings.saveAsync`
  reject, as Tableau does.
- **API calls.** Every call with its arguments, rows returned and time, plus
  "ready in" (time until the app goes quiet).
- **Console.** App errors, unhandled rejections, calls the simulator doesn't
  cover (they reject loudly, never silently), encoded fields missing from the
  data, and performance hints.
- **Live reload.** Save any file in the app folder and the preview reloads.
  A change to the .twb, .trex or manifest reloads the app's details too.
- **Dashboard tab.** Shows which events the app listens for, and lets you
  apply a dashboard filter, fire a data refresh, or a selection on another
  sheet. After a filter or refresh, it checks whether the app read the data
  again. If it didn't, it would keep showing old numbers on a real dashboard.
- **Stress the data** (Data tab). Feed the app no rows, one row, nulls,
  long multilingual text, extreme numbers and dates, or 100,000
  high-cardinality rows, with or without a slow site (every call 1.5 s late).
- **⚡ Stress test.** All of those at once, live, side by side at your
  current size. Each copy is judged: errors fail; blank output and sideways
  scrolling warn.
- **▦ All sizes.** Every size in light and dark, live, judged the same way.

### Ask Claude

The workbench's first tab sends a request ("make the tile layout show the
list", "fix the console errors") to the Claude Code CLI on your computer,
running in the app's folder. Claude also gets what the preview sees: the
size, theme, data columns, encoded fields, console errors and doctor
findings. You watch it read and edit files, the preview reloads when it's
done, and **Undo** puts the files back. Follow-ups continue the same
conversation; **New chat** starts over.

**Attachments.** Give Claude a spec, a mockup, a sample CSV or a PDF: use 📎,
drop files on the chat, or paste a screenshot. **📷 Preview** attaches a
screenshot of the app exactly as the workbench shows it, so "this" means what
you're looking at. Claude reads images, PDFs and text files (CSV, JSON,
Markdown, HTML, JS, CSS, SQL, .twb, .trex), up to 20 MB each. A `.zip` (or a
`.twbx`/`.tdsx`) is unpacked into a folder Claude can browse, up to 2,000
files and 200 MB unpacked; unsafe paths are refused. They're kept in
your temp folder, never in the app folder, so they can't end up in the .twbx.

- Needs Claude Code installed and signed in (`npm install -g @anthropic-ai/claude-code`, then `claude` once). Runs on your own Claude plan or API key, at your default model.
- File tools only (read, search, edit): no shell commands, no web access, and edits stay inside the app folder.
- Only the workbench page can start a run: the server checks a per-session token, a localhost Host and a localhost Origin.
- Read-only copies of a .twbx can't be edited; `dataapp dev "My App.twbx"` unpacks one that can.

### Publish

The **Publish** button connects once to your Tableau Cloud site (paste any
page address from the site, plus a personal access token), then checks
everything a data app needs before uploading anything:

| Check | How |
| --- | --- |
| Tableau version hosts data apps (2026.3.0+) | server info, no sign-in |
| The token works on this site | sign in |
| Your site role can publish (Explorer (can publish) or higher) | your user |
| Packages are allowed on the site | Tableau's packages allowed-origins endpoint answers only when it's on |
| Outside sites the app calls are on the site's allow-list | manifest `requestedOrigins` against that list |
| The package loads | `dataapp doctor` |
| You can publish to the destination | Personal Space, project owner, or a Publish rule for you or your groups (unknown when you can't read the project's permissions) |
| Workbook name | if one with this name is already there, publishing replaces it and bumps the version first, so Tableau doesn't serve the cached build |

Publishing runs the checks again, refuses on any failure, packs the app, uploads it
(in 64 MB chunks) and links to the view. The token is saved in
`~/.dataapp/connection.json` on your computer only (`DATAAPP_HOME` moves it); **Switch
site** forgets it. Each check signs in and out again.

The simulator covers initialize, environment, settings, summary data
(encoded dimensions grouped; SUM, AVG, COUNT, COUNTD, MIN and MAX measures),
logical and underlying tables and readers (paging, `columnsToIncludeById`,
native-only values), data sources, the visual spec, and filters, parameters
and selection (logged, no effect). Not yet: dashboard content, real filter
effects, events firing.

## Versions

No git, no branches, nothing to learn but three things:

- **Publish makes a version.** Opening Publish compares the app with its last
  version, takes before and after pictures, and has Claude Code (on this computer)
  write the "What changed?" note and a few lines of detail from them. Edit
  anything, or click **Write it again**. Without Claude Code, a plain note is built
  from the file changes. The note, details, date, your name, where it went and the
  list of changed files are added to `Packages/<id>/history.json`, which travels
  inside the .twbx, so anyone who downloads the app gets its whole history.
- **Exact changes.** Each version keeps its line-by-line changes and a picture
  beside its copy (`My App 1.0.4.changes.json`, `My App 1.0.4.png`). **Changes** on
  any version shows them with before and after side by side.
- **In sync?** The app picker marks each app: ✓ same as its last version,
  ● changed since, ⤓ someone published to Tableau after you (a teammate or another
  computer; checked once when the workbench opens and after each publish), or
  both changed.
- **Versions** (a tab in the workbench, or `dataapp versions "My App"`) lists every
  version, newest first, with times in Mountain Time.
- **Go back** puts an old version's files back in your folder. What was there is
  saved first, so unpublished work is never lost, and nothing changes on Tableau
  until you Publish. Publishing it makes it the newest version ("Went back to
  1.0.2"); the numbers only go up. From the command line: `dataapp back "My App" 1.0.2`.

Every published .twbx is copied to a `My App versions/` folder beside the app
folder. Nothing in it, or in the log, is ever deleted. Back that folder up the
way you back up anything else. Going back needs a copy there: versions
published from another computer show in the list but can't be restored from here yet.

## doctor

Catches what makes apps fail to load or crawl: manifest, .trex and .twb id or
version mismatches ("add-in is not declared"), scripts loading before the
Extensions library, files referenced but not packaged, undeclared network
origins, dev files that would ship (`Resources/.agents`), oversized assets,
missing data files, encodings pointing at undefined data sources, and slow
read patterns (`getSummaryDataAsync`, no `maxRows`, sequential pages, every
column, formatted values).

### Privacy & security (its own tab, and its own section in `dataapp doctor`)

What a reviewer or site admin asks before letting a data app onto a site:

- **Who it talks to:** every outside address the code, markup or styles request, declared or not; links out are listed apart (they only leave on a click).
- **Secrets:** API keys, tokens, private keys or hard-coded passwords in the package. This one is a failure: it blocks `pack` and Publish, because everything in a .twbx is readable by anyone who has it.
- **Data inside the workbook:** each embedded source with its size, and a warning when column names look personal (customer name, email, phone, birth date…). Anyone who can download the workbook gets every row.
- **What it keeps:** browser storage, settings saved into the workbook, data logged to the console.
- **Harder-to-trust code:** `eval`/`new Function` (a note when it's inside a bundled library like D3), scripts loaded from other sites, popups.
- **Files that would ship:** `Resources/.agents` notes, source maps, `.env`, `node_modules`.

## shot

Renders each app × size × theme through the simulator, using the Chrome,
Edge or Chromium already installed (`DATAAPP_BROWSER` points at another), and
writes 2× PNGs to `./dataapp-shots/<App>/`. Tableau's own image renderer can't
draw data apps.

## pack

Zips an app folder into `<folder>.twbx`, workbook first, leaving out
`Resources/.agents`, `node_modules`, source maps, `fixtures/` and `.git`.
Runs doctor first and refuses on a failure unless `--force`. An existing
.twbx is kept as `.twbx.bak`.

## Working in the tableau-data-apps repo

From the repo root, `node tools/dataapp/dataapp.mjs <command> [App Name]` sees every
folder under `apps/`.
