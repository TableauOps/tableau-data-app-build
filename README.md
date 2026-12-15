# tableau-data-app-build

An agent skill for building Tableau data apps (viz extensions packaged in a `.twbx` with `scaffold-data-app`) that never hit the VizQL Data Service limit, and that run on localhost before they ever reach Tableau Cloud.

Use it next to Tableau's own `tableau-data-app-authoring` skill (in the Tableau plugin). Where the two disagree, this one wins.

## The one rule

A data app reads its own sheet's data with `getSummaryDataReaderAsync`. It never calls `queryAsync` or `readMetadataAsync`.

Those two go through the VizQL Data Service, which is capped at about 100 queries an hour per Creator, shared across the site. Over the cap the app fails with a bare `internal-error` (and the Tableau MCP tools with 429). Putting the fields on the sheet's **Data** tile lets Tableau query them when it draws the sheet, and the app reads the result: no Data Service, no limit.

## What's in it

| Path | What it does |
| --- | --- |
| `SKILL.md` | The rules and the ten build steps, from scaffold to publish, plus symptoms and fixes |
| `scripts/wire_encodings.py` | Puts the fields on the sheet's Data tile, in the `.trex` and the workbook |
| `scripts/bump_version.py` | Sets one version in all five places, so Tableau stops serving the cached app |
| `scripts/check_app.py` | Fails the build on the known mistakes before you package |
| `scripts/preview.py` | Python-only localhost preview with an Extensions API simulator and screenshots |
| `scripts/winrun.py` | Runs the Tableau plugin's scripts on Windows (path separators) |
| `assets/read-sheet.js` | Starter code for the sheet read |
| `dataapp/` | The localhost workbench (Node 22+): `dev`, `doctor`, `shot`, `pack`. See [dataapp/README.md](dataapp/README.md) |

## Install

Claude Code:

```
npx degit vizyourdata/tableau-data-app-build ~/.claude/skills/tableau-data-app-build
```

Tableau Studio:

```
npx degit vizyourdata/tableau-data-app-build "$HOME/Documents/My Tableau Repository/Tableau Agent/skills/tableau-data-app-build"
```

You also need the Tableau plugin (for `scaffold-data-app`, `request-workbook-upload`, `publish-workbook` and the authoring scripts) and Packages turned on for your site (Settings, Packages).

Read `SKILL.md` before you use it: skills run with your access to Tableau and your computer.

## More

The guide this skill comes from: [Build a Tableau data app that never hits the 429](https://www.tableauops.com/ai/build-tableau-data-app). Listed with other Tableau skills at [tableauops.com/skills](https://www.tableauops.com/skills).

MIT licensed.
