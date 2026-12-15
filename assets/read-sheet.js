// Data loader for a Tableau data app: reads the app's own sheet (the fields on its Data tile).
// The ONLY data call. Never queryAsync / readMetadataAsync: those go through the VizQL Data Service (429 / internal-error).
//
//   const rows = await loadRows();            // [{ Region: "West", Sales: 725457.8, ... }]
//   onDataChange(async () => render(await loadRows()));

const NEED = []; // field names the app requires, e.g. ["Region", "Sales"]

// "SUM(Sales)" -> "Sales", "AGG(Profit Ratio)" -> "Profit Ratio"
function bare(name) {
  const m = /^[A-Z]+\((.*)\)$/.exec(name);
  return m ? m[1] : name;
}

async function readSheet() {
  const sheet = tableau.extensions.worksheetContent.worksheet;
  const reader = await sheet.getSummaryDataReaderAsync(undefined, { ignoreSelection: true });
  try {
    return await reader.getAllPagesAsync();
  } finally {
    await reader.releaseAsync();
  }
}

async function loadRows() {
  const table = await readSheet();
  const names = table.columns.map((c) => bare(c.fieldName));
  const missing = NEED.filter((n) => !names.includes(n));
  if (missing.length) {
    throw new Error("Drag these fields onto the Data tile: " + missing.join(", "));
  }
  return table.data.map((row) => {
    const o = {};
    row.forEach((cell, i) => {
      o[names[i]] = cell.value;
      o[names[i] + "__fmt"] = cell.formattedValue;
    });
    return o;
  });
}

function onDataChange(fn) {
  const sheet = tableau.extensions.worksheetContent.worksheet;
  sheet.addEventListener(tableau.TableauEventType.SummaryDataChanged, fn);
}

// Boot:
//   await tableau.extensions.initializeAsync();
//   try { render(await loadRows()); } catch (e) { showMessage(e.message); }   // never a blank panel
//   onDataChange(async () => { try { render(await loadRows()); } catch (e) { showMessage(e.message); } });
