// Tests for apps-script/Reports.js against stand-ins for the spreadsheet, its protections
// and the advanced Sheets service. The server files are loaded into one global scope, as
// Apps Script loads them. What Sheets itself does with the formulas, views and
// protections can't be checked here; these tests check what Reports.js asks of it:
//
// - setupReports builds and fills the Hours and Hours data tabs, writes the filter views and
//   the soft warnings from the header map, touches only what it marks, and a second run at
//   the same time changes nothing.
// - Every write to Hours, Hours data and the state cells falls inside one hold of the
//   document lock, and inside a hold the writes are exactly hoursNextState's steps, in
//   order; B1 is written only by renderHoursLine_; nothing is deleted before the write it
//   depends on reads back done. The stand-ins record every write in order to check this.
// - adminMonthlyReport reads the Log without writing it and writes a new tab each time,
//   never changing an earlier one, with no User Token anywhere.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { BRAND } from "./brandFiles.mjs";
import { createHash } from "node:crypto";
import { formatInZone } from "./zoneFormat.mjs";

const root = new URL("../", import.meta.url);
const SERVER_FILES = [
  "Brand.js",
  "Logic.js",
  "Sheets.js",
  "Api.js",
  "Admin.js",
  "Reports.js",
  "Jobs.js",
  "HoursSort.js",
].map((f) => [f, readFileSync(new URL("apps-script/" + f, root), "utf8")]);
const plain = (x) => JSON.parse(JSON.stringify(x));
// The brand's colours (Brand.js), which lookPalette gives the sheet.
const PALETTE = plain(BRAND.brandLookPalette());
const TZ = "America/Chicago";

// ---------------------------------------------------------------------------
// Central time without Apps Script

const centralParts = (ms) => {
  const parts = {};
  new Intl.DateTimeFormat("en-US", {
    timeZone: TZ,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
    .formatToParts(new Date(ms))
    .forEach((p) => (parts[p.type] = p.value));
  return parts;
};
const centralDate = (ms) => {
  const p = centralParts(ms);
  return p.year + "-" + p.month + "-" + p.day;
};
const centralClock = (ms) => {
  const p = centralParts(ms);
  const h = +p.hour;
  return (h % 12 || 12) + ":" + p.minute + " " + (h < 12 ? "AM" : "PM");
};
/** A Central time on a date as a Date (Central is UTC-5 in October, UTC-6 in November). */
const at = (date, hhmm) =>
  new Date(date + "T" + hhmm + ":00" + (date < "2026-11-01" ? "-05:00" : "-06:00"));

// ---------------------------------------------------------------------------
// Stand-ins for the spreadsheet

// Every write a stand-in sees, in order, as {sheet, op, a1, value}, plus the lock, flush,
// batchUpdate and alert calls: the calls array of the server() that is running. Tests in
// one file run one at a time, so one array at a time is enough.
// FAIL, when set, throws "injected" at the first call it matches, before the call acts.
let RECORD = null;
let FAIL = null;
const rec = (entry) => {
  if (RECORD) RECORD.push(entry);
  if (FAIL && FAIL(entry)) {
    FAIL = null;
    throw new Error("injected");
  }
};

const colNumber = (letters) =>
  letters.split("").reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const colLetters = (n) => {
  let s = "";
  for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

class FakeProtection {
  constructor(sheet, type, range) {
    Object.assign(this, { sheet, type, range, description: "", warningOnly: false });
    this.unprotected = [];
  }
  setDescription(d) {
    this.description = d;
    return this;
  }
  getDescription() {
    return this.description;
  }
  setWarningOnly(w) {
    this.warningOnly = w;
    return this;
  }
  isWarningOnly() {
    return this.warningOnly;
  }
  setUnprotectedRanges(ranges) {
    this.unprotected = ranges.map((r) => r.getA1Notation());
    return this;
  }
  getRange() {
    return this.range;
  }
  remove() {
    this.sheet.protections = this.sheet.protections.filter((p) => p !== this);
  }
  state() {
    return plain({
      type: this.type,
      range: this.range ? this.range.getA1Notation() : "",
      description: this.description,
      warningOnly: this.warningOnly,
      unprotected: this.unprotected,
    });
  }
}

class FakeRange {
  constructor(sheet, row, col, rows, cols, a1) {
    Object.assign(this, { sheet, row, col, rows, cols, a1 });
  }
  each(fn) {
    for (let i = 0; i < this.rows; i++)
      for (let j = 0; j < this.cols; j++) fn(this.row + i, this.col + j, i, j);
  }
  getA1Notation() {
    if (this.a1) return this.a1;
    const first = colLetters(this.col) + this.row;
    if (this.rows === 1 && this.cols === 1) return first;
    return first + ":" + colLetters(this.col + this.cols - 1) + (this.row + this.rows - 1);
  }
  getRow() {
    return this.row;
  }
  getColumn() {
    return this.col;
  }
  getLastColumn() {
    return this.col + this.cols - 1;
  }
  getNotes() {
    rec({ sheet: this.sheet.name, op: "getNotes", a1: this.getA1Notation() });
    const out = Array.from({ length: this.rows }, () => Array(this.cols).fill(""));
    this.each((r, c, i, j) => (out[i][j] = this.sheet.notes.get(r + ":" + c) ?? ""));
    return out;
  }
  setNote(note) {
    rec({ sheet: this.sheet.name, op: "setNote", a1: this.getA1Notation(), value: note });
    assert.equal(this.rows * this.cols, 1, "one note per call");
    if (note === "") this.sheet.notes.delete(this.row + ":" + this.col);
    else this.sheet.notes.set(this.row + ":" + this.col, note);
    return this;
  }
  getValues() {
    const out = Array.from({ length: this.rows }, () => Array(this.cols).fill(""));
    this.each((r, c, i, j) => (out[i][j] = this.sheet.get(r, c)));
    return out;
  }
  getValue() {
    return this.sheet.get(this.row, this.col);
  }
  getNumberFormats() {
    const out = Array.from({ length: this.rows }, () => Array(this.cols).fill(""));
    this.each((r, c, i, j) => (out[i][j] = this.sheet.cellFormats.get(r + ":" + c) ?? ""));
    return out;
  }
  setValue(v) {
    rec({ sheet: this.sheet.name, op: "setValue", a1: this.getA1Notation(), value: v });
    this.sheet.formulas.delete(this.row + ":" + this.col);
    this.sheet.set(this.row, this.col, v);
    return this;
  }
  setValues(values) {
    rec({ sheet: this.sheet.name, op: "setValues", a1: this.getA1Notation(), value: values });
    assert.equal(values.length, this.rows);
    this.each((r, c, i, j) => {
      assert.equal(values[i].length, this.cols);
      this.sheet.set(r, c, values[i][j]);
    });
    return this;
  }
  setFormula(f) {
    this.sheet.set(this.row, this.col, "");
    this.sheet.formulas.set(this.row + ":" + this.col, f);
    return this;
  }
  setNumberFormat(f) {
    rec({ sheet: this.sheet.name, op: "setNumberFormat", a1: this.getA1Notation(), value: f });
    this.sheet.rangeFormats.set(this.getA1Notation(), f);
    return this;
  }
  setNumberFormats(formats) {
    rec({ sheet: this.sheet.name, op: "setNumberFormats", a1: this.getA1Notation() });
    assert.equal(formats.length, this.rows);
    this.each((r, c, i, j) => this.sheet.cellFormats.set(r + ":" + c, formats[i][j]));
    return this;
  }
  clearContent() {
    rec({ sheet: this.sheet.name, op: "clearContent", a1: this.getA1Notation() });
    this.each((r, c) => {
      this.sheet.set(r, c, "");
      this.sheet.formulas.delete(r + ":" + c);
    });
    return this;
  }
  breakApart() {
    rec({ sheet: this.sheet.name, op: "breakApart", a1: this.getA1Notation() });
    this.sheet.merges = [];
    return this;
  }
  setDataValidation(rule) {
    this.sheet.validations.set(this.getA1Notation(), rule);
    return this;
  }
  /** Removes every validation whose range overlaps this one. */
  clearDataValidations() {
    rec({ sheet: this.sheet.name, op: "clearDataValidations", a1: this.getA1Notation() });
    for (const key of [...this.sheet.validations.keys()]) {
      const v = this.sheet.getRange(key);
      const apart =
        v.row > this.row + this.rows - 1 ||
        this.row > v.row + v.rows - 1 ||
        v.col > this.col + this.cols - 1 ||
        this.col > v.col + v.cols - 1;
      if (!apart) this.sheet.validations.delete(key);
    }
    return this;
  }
  protect() {
    const p = new FakeProtection(this.sheet, "RANGE", this);
    this.sheet.protections.push(p);
    return p;
  }
}

class FakeSheet {
  constructor(name, sheetId, rows = []) {
    Object.assign(this, { name, sheetId, maxRows: Math.max(1000, rows.length), maxCols: 26 });
    this.cells = new Map();
    this.formulas = new Map();
    this.rangeFormats = new Map();
    this.cellFormats = new Map();
    this.validations = new Map();
    // Cell notes by "row:col". clear() keeps them, as Sheets' does, unless a test says
    // otherwise.
    this.notes = new Map();
    this.clearRemovesNotes = false;
    this.hidden = new Set();
    this.protections = [];
    // Styles set through range lists, as [a1, what, value] in call order; widths by column.
    this.styles = [];
    this.widths = new Map();
    this.tabColor = null;
    // Developer metadata as [key, value]; what the advanced Sheets service put on the tab.
    this.metadata = [];
    this.slicers = [];
    this.pivots = [];
    this.rules = [];
    this.merges = [];
    this.frozenRows = 0;
    this.hiddenSheet = false;
    rows.forEach((r, i) => r.forEach((v, j) => this.set(i + 1, j + 1, v)));
  }
  get(r, c) {
    return this.cells.has(r + ":" + c) ? this.cells.get(r + ":" + c) : "";
  }
  set(r, c, v) {
    assert.ok(r <= this.maxRows && c <= this.maxCols, "outside the sheet: " + r + ":" + c);
    if (v === "" || v === null || v === undefined) this.cells.delete(r + ":" + c);
    else this.cells.set(r + ":" + c, v);
  }
  getName() {
    return this.name;
  }
  getSheetId() {
    return this.sheetId;
  }
  getMaxRows() {
    return this.maxRows;
  }
  getMaxColumns() {
    return this.maxCols;
  }
  insertRowsAfter(after, n) {
    rec({ sheet: this.name, op: "insertRowsAfter", value: [after, n] });
    this.maxRows += n;
  }
  insertColumnsAfter(after, n) {
    rec({ sheet: this.name, op: "insertColumnsAfter", value: [after, n] });
    this.maxCols += n;
  }
  /** Deletes rows start to start + n - 1; the cells below move up. */
  deleteRows(start, n) {
    rec({ sheet: this.name, op: "deleteRows", value: [start, n] });
    assert.ok(start >= 1 && start + n - 1 <= this.maxRows, "rows outside the sheet");
    const moved = new Map();
    for (const [k, v] of this.cells) {
      const [r, c] = k.split(":").map(Number);
      if (r < start) moved.set(k, v);
      else if (r >= start + n) moved.set(r - n + ":" + c, v);
    }
    this.cells = moved;
    this.maxRows -= n;
  }
  clear() {
    rec({ sheet: this.name, op: "clear" });
    if (this.clearRemovesNotes) this.notes.clear();
    this.cells.clear();
    this.formulas.clear();
    this.rangeFormats.clear();
    this.cellFormats.clear();
  }
  addDeveloperMetadata(key, value) {
    rec({ sheet: this.name, op: "addDeveloperMetadata", value: [key, value] });
    this.metadata.push([key, value]);
    return this;
  }
  getSlicers() {
    return this.slicers.map((spec) => ({
      remove: () => {
        rec({ sheet: this.name, op: "removeSlicer" });
        this.slicers = this.slicers.filter((x) => x !== spec);
      },
    }));
  }
  getPivotTables() {
    return this.pivots.map((spec) => ({
      remove: () => {
        rec({ sheet: this.name, op: "removePivot" });
        this.pivots = this.pivots.filter((x) => x !== spec);
      },
    }));
  }
  clearConditionalFormatRules() {
    rec({ sheet: this.name, op: "clearConditionalFormatRules" });
    this.rules = [];
  }
  setFrozenRows(n) {
    rec({ sheet: this.name, op: "setFrozenRows", value: n });
    this.frozenRows = n;
  }
  hideSheet() {
    rec({ sheet: this.name, op: "hideSheet" });
    this.hiddenSheet = true;
    return this;
  }
  getLastRow() {
    return Math.max(0, ...[...this.cells.keys()].map((k) => +k.split(":")[0]));
  }
  getLastColumn() {
    return Math.max(0, ...[...this.cells.keys()].map((k) => +k.split(":")[1]));
  }
  getDataRange() {
    return this.getRange(1, 1, Math.max(this.getLastRow(), 1), Math.max(this.getLastColumn(), 1));
  }
  getRange(a, col, rows = 1, cols = 1) {
    if (typeof a === "number") return new FakeRange(this, a, col, rows, cols);
    const m = /^([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/.exec(a);
    assert.ok(m, "A1 reference " + a);
    const c1 = colNumber(m[1]);
    const r1 = m[2] ? +m[2] : 1;
    const c2 = m[3] ? colNumber(m[3]) : c1;
    const r2 = m[3] ? (m[4] ? +m[4] : this.maxRows) : r1;
    assert.ok(c2 <= this.maxCols, "column outside the sheet: " + a);
    return new FakeRange(this, r1, c1, r2 - r1 + 1, c2 - c1 + 1, a);
  }
  hideColumn(range) {
    this.hidden.add(colLetters(range.getColumn()));
  }
  getRangeList(a1s) {
    a1s.forEach((a1) => this.getRange(a1));
    const record =
      (what) =>
      (...args) => {
        a1s.forEach((a1) => this.styles.push([a1, what, args.length === 1 ? args[0] : args]));
        return list;
      };
    const list = {
      setBackground: record("background"),
      setFontColor: record("fontColor"),
      setFontSize: record("fontSize"),
      setFontWeight: record("fontWeight"),
      setBorder: record("border"),
    };
    return list;
  }
  setColumnWidth(col, px) {
    assert.ok(col >= 1 && col <= this.maxCols, "column outside the sheet: " + col);
    this.widths.set(col, px);
    return this;
  }
  setTabColor(color) {
    rec({ sheet: this.name, op: "setTabColor", value: color });
    this.tabColor = color;
    return this;
  }
  getProtections(type) {
    return this.protections.filter((p) => p.type === type);
  }
  protect() {
    const p = new FakeProtection(this, "SHEET", null);
    this.protections.push(p);
    return p;
  }
  /** Everything a run could change, as plain data. */
  state() {
    return plain({
      name: this.name,
      maxRows: this.maxRows,
      maxCols: this.maxCols,
      cells: [...this.cells].map(([k, v]) => [k, v instanceof Date ? "D" + v.getTime() : v]),
      formulas: [...this.formulas],
      rangeFormats: [...this.rangeFormats],
      cellFormats: [...this.cellFormats],
      validations: [...this.validations],
      notes: [...this.notes],
      hidden: [...this.hidden],
      protections: this.protections.map((p) => p.state()),
      styles: this.styles,
      widths: [...this.widths],
      tabColor: this.tabColor,
      metadata: this.metadata,
      slicers: this.slicers,
      pivots: this.pivots,
      rules: this.rules,
      merges: this.merges,
      frozenRows: this.frozenRows,
      hiddenSheet: this.hiddenSheet,
    });
  }
}

// The Flags tab as setupSheets makes it.
const FLAG_HEADER = [
  "Date",
  "Volunteer Name",
  "Shift ID",
  "Reason",
  "Raised At",
  "Reviewed",
  "Reviewed By",
  "Notes",
  "Source",
  "Log Row",
];

/**
 * A fresh server scope over a spreadsheet holding the given Log and Settings rows and a
 * Flags tab with its header alone (opts.flags: false for none). opts.busy makes the
 * script lock unavailable, opts.docBusy the document lock; opts.now fixes the server's
 * clock (ms); opts.ui gives a spreadsheet UI whose alerts land in alerts; opts.onFlush
 * runs at each SpreadsheetApp.flush. The account's project triggers start as the nightly
 * Hours refresh's alone (opts.triggers adds more, as {uid, handler, eventType}); triggers
 * holds them as the script leaves them, and creating or deleting one is recorded.
 */
function server(logRows, opts = {}) {
  const logs = [];
  const calls = [];
  const alerts = [];
  RECORD = calls;
  FAIL = null;
  let nextSheetId = 100;
  let nextViewId = 500;
  const ss = {
    sheets: [
      new FakeSheet("Log", 0, logRows),
      new FakeSheet("Settings", 1, [
        ["Setting", "Value"],
        ["Volunteer hour value", opts.rate ?? "34.79"],
        ["Time zone", TZ],
      ]),
      ...(opts.flags === false ? [] : [new FakeSheet("Flags", 2, [FLAG_HEADER])]),
    ],
    active: null,
    views: new Map(), // sheetId -> [FilterView]
    batches: 0,
    getId: () => "file-1",
    getUrl: () => "https://docs.google.com/spreadsheets/d/file-1/edit",
    getSheets: () => ss.sheets.slice(),
    getNumSheets: () => ss.sheets.length,
    getSheetByName: (name) =>
      ss.sheets.find((s) => s.name.toLowerCase() === String(name).toLowerCase()) || null,
    insertSheet: (name, index) => {
      if (ss.getSheetByName(name))
        throw new Error("A sheet with the name " + name + " already exists.");
      const sheet = new FakeSheet(name, nextSheetId++);
      ss.sheets.splice(index ?? ss.sheets.length, 0, sheet);
      ss.active = sheet;
      return sheet;
    },
    setActiveSheet: (sheet) => (ss.active = sheet),
    getSpreadsheetTimeZone: () => TZ,
    deleteSheet: (sheet) => {
      rec({ sheet: sheet.name, op: "deleteSheet" });
      ss.sheets = ss.sheets.filter((x) => x !== sheet);
    },
    createDeveloperMetadataFinder: () => {
      let key = null;
      const finder = {
        withKey: (k) => ((key = k), finder),
        find: () =>
          ss.sheets.flatMap((sheet) =>
            sheet.metadata
              .filter(([k]) => k === key)
              .map(([k, v]) => ({
                getKey: () => k,
                getValue: () => v,
                getLocation: () => ({ getSheet: () => sheet }),
              })),
          ),
      };
      return finder;
    },
  };
  const bySheetId = (id) => ss.sheets.find((x) => x.sheetId === id);
  const validation = () => {
    const rule = {};
    const b = {
      requireValueInRange: (range, show) => (
        (rule.list = range.getA1Notation()),
        (rule.dropdown = show),
        b
      ),
      setAllowInvalid: (allow) => ((rule.allowInvalid = allow), b),
      requireCheckbox: () => ((rule.checkbox = true), b),
      build: () => rule,
    };
    return b;
  };
  const lockCalls = [];
  const triggers = [
    { uid: "t-hours", handler: "runHoursRefresh", eventType: "CLOCK" },
    ...(opts.triggers || []),
  ];
  let nextTrigger = 1;
  const asTrigger = (t) => ({
    getUniqueId: () => t.uid,
    getHandlerFunction: () => t.handler,
    getEventType: () => t.eventType,
  });
  const ctx = {
    console: { log: (text) => logs.push(text) },
    Session: {
      getActiveUser: () => ({ getEmail: () => "staff@example.org" }),
      getEffectiveUser: () => ({ getEmail: () => "staff@example.org" }),
    },
    ScriptApp: {
      EventType: { CLOCK: "CLOCK", ON_EDIT: "ON_EDIT", ON_OPEN: "ON_OPEN" },
      getProjectTriggers: () => triggers.map(asTrigger),
      deleteTrigger: (t) => {
        rec({ op: "trigger.delete", value: t.getUniqueId() });
        triggers.splice(
          triggers.findIndex((x) => x.uid === t.getUniqueId()),
          1,
        );
      },
      newTrigger: (handler) => ({
        forSpreadsheet: (file) => ({
          onEdit: () => ({
            create: () => {
              rec({ op: "trigger.create", value: handler });
              const t = {
                uid: "t-made-" + nextTrigger++,
                handler,
                eventType: "ON_EDIT",
                source: file.getId(),
              };
              triggers.push(t);
              return asTrigger(t);
            },
          }),
        }),
      }),
    },
    CacheService: {
      getScriptCache: () => ({ get: (k) => (k === "admin-key:k" ? "1" : null), put: () => {} }),
    },
    LockService: {
      getScriptLock: () => ({
        tryLock: () => (lockCalls.push("tryLock"), rec({ op: "scriptLock.tryLock" }), !opts.busy),
        releaseLock: () => (lockCalls.push("release"), rec({ op: "scriptLock.release" })),
      }),
      getDocumentLock: () => ({
        tryLock: (wait) => {
          rec({ op: "docLock.tryLock", value: wait });
          return !opts.docBusy;
        },
        releaseLock: () => rec({ op: "docLock.release" }),
      }),
    },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss,
      getUi: () => {
        if (!opts.ui) throw new Error("Cannot call SpreadsheetApp.getUi() from this context.");
        const menu = {
          addItem: () => menu,
          addToUi: () => rec({ op: "menu" }),
        };
        return {
          alert: (text) => (rec({ op: "alert", value: text }), alerts.push(text)),
          createMenu: () => menu,
        };
      },
      ProtectionType: { RANGE: "RANGE", SHEET: "SHEET" },
      BorderStyle: { SOLID: "SOLID" },
      newDataValidation: validation,
      flush: () => {
        rec({ op: "flush" });
        if (opts.onFlush) opts.onFlush();
      },
    },
    Sheets: {
      Spreadsheets: {
        get: (id, params) => {
          assert.equal(id, "file-1");
          assert.match(params.fields, /filterViews\(filterViewId,title\)/);
          return {
            sheets: ss.sheets.map((s) => {
              const out = { properties: { sheetId: s.sheetId } };
              const views = ss.views.get(s.sheetId);
              if (views && views.length) out.filterViews = plain(views);
              return out;
            }),
          };
        },
        batchUpdate: (body, id) => {
          assert.equal(id, "file-1");
          ss.batches++;
          rec({ op: "batchUpdate", value: body.requests.length });
          for (const r of body.requests) {
            if (r.addSlicer) {
              const sheet = bySheetId(
                r.addSlicer.slicer.position.overlayPosition.anchorCell.sheetId,
              );
              sheet.slicers.push(plain(r.addSlicer.slicer));
            } else if (r.updateCells && r.updateCells.fields === "pivotTable") {
              const sheet = bySheetId(r.updateCells.start.sheetId);
              sheet.pivots.push(plain(r.updateCells));
            } else if (r.addConditionalFormatRule) {
              const rule = r.addConditionalFormatRule;
              bySheetId(rule.rule.ranges[0].sheetId).rules.splice(rule.index, 0, plain(rule.rule));
            } else if (r.setDataValidation) {
              // Kept by the range's A1, as Range.setDataValidation keeps it.
              const g = r.setDataValidation.range;
              const sheet = bySheetId(g.sheetId);
              const a1 = sheet
                .getRange(
                  g.startRowIndex + 1,
                  g.startColumnIndex + 1,
                  g.endRowIndex - g.startRowIndex,
                  g.endColumnIndex - g.startColumnIndex,
                )
                .getA1Notation();
              sheet.validations.set(a1, plain(r.setDataValidation.rule));
            } else if (r.mergeCells) {
              bySheetId(r.mergeCells.range.sheetId).merges.push(plain(r.mergeCells.range));
            } else if (r.unmergeCells || r.repeatCell || r.updateDimensionProperties) {
              // Formats and sizes: what was asked is checked against hoursTabPlan.
            } else if (r.addFilterView) {
              const view = { ...plain(r.addFilterView.filter), filterViewId: nextViewId++ };
              const list = ss.views.get(view.range.sheetId) || [];
              list.push(view);
              ss.views.set(view.range.sheetId, list);
            } else {
              const f = plain(r.updateFilterView.filter);
              assert.equal(r.updateFilterView.fields, "title,range,filterSpecs");
              const list = ss.views.get(f.range.sheetId);
              const i = list.findIndex((v) => v.filterViewId === f.filterViewId);
              assert.ok(i >= 0, "updated view exists");
              list[i] = f;
            }
          }
        },
      },
    },
    Utilities: {
      DigestAlgorithm: { SHA_256: "SHA_256" },
      Charset: { UTF_8: "UTF_8" },
      computeDigest: (algorithm, text) => {
        assert.equal(algorithm, "SHA_256");
        return [...createHash("sha256").update(String(text), "utf8").digest()].map((b) =>
          b > 127 ? b - 256 : b,
        );
      },
      getUuid: () => "uuid",
      formatDate: (date, tz, format) => {
        assert.equal(tz, TZ);
        if (format === "yyyy-MM-dd HH:mm:ss") return formatInZone(date, tz, format);
        if (format === "yyyy-MM-dd") return centralDate(date.getTime());
        if (format === "HH:mm") {
          const p = centralParts(date.getTime());
          return p.hour + ":" + p.minute;
        }
        if (format === "yyyy-MM-dd h:mm a") {
          return centralDate(date.getTime()) + " " + centralClock(date.getTime());
        }
        throw new Error("format " + format);
      },
    },
  };
  vm.createContext(ctx);
  if (opts.now !== undefined) {
    const RealDate = vm.runInContext("Date", ctx);
    const now = () => (typeof opts.now === "function" ? opts.now() : opts.now);
    ctx.Date = class extends RealDate {
      constructor(...args) {
        super(...(args.length ? args : [now()]));
      }
      static now() {
        return now();
      }
    };
  }
  for (const [file, source] of SERVER_FILES) vm.runInContext(source, ctx, { filename: file });
  // Who releases the Hours lock: the function that called releaseHoursLock_.
  const release = ctx.releaseHoursLock_;
  ctx.releaseHoursLock_ = (hold) => {
    const caller = /at (\S+)/.exec(new Error().stack.split("\n")[2]);
    rec({ op: "release-by", value: caller ? caller[1].replace(/^Object\./, "") : "?" });
    return release(hold);
  };
  const sheet = (name) => ss.getSheetByName(name);
  const snapshot = () =>
    plain({
      sheets: ss.sheets.map((s) => s.state()),
      views: [...ss.views],
      triggers,
    });
  return { ctx, ss, sheet, logs, lockCalls, snapshot, calls, alerts, triggers };
}

// ---------------------------------------------------------------------------
// The Log: the kiosk's columns moved about, with staff columns between

const HEADER = [
  "Shift ID",
  "Staff column",
  "User Token",
  "Status",
  "Date",
  "Day",
  "Volunteer\nName",
  "Volunteer\nRole/Type",
  "Notes",
  "Check-In\nRecorded\n(timestamp)",
  "Check-In\nStated\n(user)",
  "Check-Out\nRecorded\n(timestamp)",
  "Check-Out\nStated (user)",
  "Hours Served\n(timestamps)",
  "Hours Served\n(stated)",
  "Admin\nAlerts?",
  "Activity",
  "Check-In\nEntered By",
  "Check-Out\nEntered By",
];
const row = (byHeader) =>
  HEADER.map((h) => {
    const key = h.replace(/\s+/g, " ");
    return key in byHeader ? byHeader[key] : "";
  });
const shift = (date, name, token, inAt, outAt, hours, extra = {}) =>
  row({
    "Shift ID": "s-" + date + "-" + token,
    "User Token": token,
    Status: "closed",
    Date: date,
    "Volunteer Name": name,
    "Check-In Recorded (timestamp)": at(date, inAt),
    "Check-In Stated (user)": at(date, inAt),
    "Check-Out Recorded (timestamp)": at(date, outAt),
    "Check-Out Stated (user)": at(date, outAt),
    "Hours Served (timestamps)": hours,
    "Hours Served (stated)": hours,
    "Check-In Entered By": "kiosk",
    "Check-Out Entered By": "kiosk",
    ...extra,
  });
const LOG = [
  HEADER,
  shift("2026-10-28", "Ben Ott", "tB", "09:00", "12:00", 3),
  // One Date typed as a date value.
  shift(at("2026-11-02", "00:00"), "Ana Ruiz", "tA", "09:00", "12:00", 3, {
    Date: at("2026-11-02", "00:00"),
    "Check-In Recorded (timestamp)": at("2026-11-02", "09:00"),
    "Check-In Stated (user)": at("2026-11-02", "09:00"),
    "Check-Out Recorded (timestamp)": at("2026-11-02", "12:00"),
    "Check-Out Stated (user)": at("2026-11-02", "12:00"),
    Activity: "Pantry",
  }),
  shift("2026-11-04", "Ben Ott", "tB", "10:00", "12:30", 2.5, {
    "Check-In Recorded (timestamp)": at("2026-11-04", "10:24"),
    "Hours Served (timestamps)": 2.1,
    "Admin Alerts?": "arrival differs by 24 min",
  }),
  row({
    "Shift ID": "s5",
    "User Token": "tA",
    Status: "closed",
    Date: "2026-11-04",
    "Volunteer Name": "Ana Ruiz",
    "Check-In Stated (user)": at("2026-11-04", "13:00"),
    "Check-Out Stated (user)": at("2026-11-04", "17:00"),
    "Hours Served (stated)": 4,
    "Check-In Entered By": "JP",
    "Check-Out Entered By": "JP",
  }),
  row({
    "Shift ID": "s6",
    "User Token": "tC",
    Status: "closed",
    Date: "2026-11-09",
    "Volunteer Name": "Cal Diaz",
    "Check-In Recorded (timestamp)": at("2026-11-09", "13:00"),
    "Check-In Stated (user)": at("2026-11-09", "13:00"),
    "Check-Out Stated (user)": at("2026-11-09", "15:00"),
    "Hours Served (stated)": 2,
    "Check-In Entered By": "kiosk",
    "Check-Out Entered By": "MK",
  }),
  row({
    "Shift ID": "s7",
    "User Token": "tB",
    Status: "open",
    Date: "2026-11-10",
    "Volunteer Name": "Ben Ott",
    "Check-In Recorded (timestamp)": at("2026-11-10", "09:00"),
    "Check-In Stated (user)": at("2026-11-10", "09:00"),
    "Check-In Entered By": "kiosk",
  }),
];
const letter = (header) => colLetters(HEADER.indexOf(header) + 1);
const thisMonth = () => centralDate(Date.now()).slice(0, 7);
// 2026-11-13 9:14 AM Central.
const NOW = Date.UTC(2026, 10, 13, 15, 14);

// ---------------------------------------------------------------------------
// setupReports

test("setupReports adds the seven filter views and the soft warnings on the kiosk columns", () => {
  const s = server(LOG);
  s.ctx.setupReports();
  const views = s.ss.views.get(0);
  const specs = plain(s.ctx.filterViewSpecs(s.ctx.reportColumns(HEADER), 0));
  assert.equal(views.length, 7);
  assert.deepEqual(
    views.map(({ filterViewId, ...v }) => v),
    specs,
  );
  const warned = s.sheet("Log").protections.map((p) => p.state());
  const wanted = plain(s.ctx.kioskWarnHeaders())
    .map((h) =>
      HEADER.findIndex(
        (x) => x.replace(/\s+/g, " ").toLowerCase() === h.replace(/\s+/g, " ").toLowerCase(),
      ),
    )
    .map((i) => colLetters(i + 1) + ":" + colLetters(i + 1));
  assert.equal(wanted.length, 14);
  assert.deepEqual(warned.map((p) => p.range).sort(), wanted.slice().sort());
  for (const p of warned) {
    assert.equal(p.type, "RANGE");
    assert.equal(p.warningOnly, true);
    assert.equal(p.description, s.ctx.kioskWarnDescription());
  }
  // Staff columns are not warned.
  for (const h of ["Staff column", "Notes", "Activity", "Volunteer\nRole/Type", "Admin\nAlerts?"]) {
    assert.ok(!warned.some((p) => p.range === letter(h) + ":" + letter(h)), h);
  }
  const text = s.logs.join("\n");
  assert.match(text, /Filter views: 0 updated, 7 added\./);
  assert.match(text, /Kiosk column warnings: 0 kept, 14 added, 0 removed\./);
  assert.match(text, /After a Log column is inserted, deleted or moved/);
});

test("running setupReports twice changes nothing, and the views keep their ids", () => {
  const s = server(LOG, { now: NOW });
  s.ctx.setupReports();
  const first = s.snapshot();
  s.logs.length = 0;
  s.ctx.setupReports();
  assert.deepEqual(s.snapshot(), first);
  assert.match(s.logs[0], /Filter views: 7 updated, 0 added\./);
  assert.match(s.logs[0], /Kiosk column warnings: 14 kept, 0 added, 0 removed\./);
});

test("setupReports touches only the protections and views it marks", () => {
  const s = server(LOG);
  s.ctx.setupReports();
  // A report tab, with its own protection.
  assert.equal(s.ctx.adminMonthlyReport("k", { month: "2026-11", initials: "jp" }).ok, true);
  const report = s.sheet("Report 2026-11");
  const reportProtection = report.protections[0];
  const reportBefore = report.state();
  // Staff's own protection and view on the Log, and a second sheet protection on the tab.
  const log = s.sheet("Log");
  log.getRange("B:B").protect().setDescription("Staff: payroll");
  log.getRange("A2:C9").protect();
  s.ss.views.get(0).push({ filterViewId: 9, title: "Marisol's view", range: { sheetId: 0 } });
  // A duplicate of one of its own warnings, and one left on a column it no longer names.
  const notes = letter("Notes");
  log
    .getRange(notes + ":" + notes)
    .protect()
    .setDescription(s.ctx.kioskWarnDescription());
  const date = letter("Date");
  log
    .getRange(date + ":" + date)
    .protect()
    .setDescription(s.ctx.kioskWarnDescription());
  // Its own warning made blocking by hand.
  log.protections[0].setWarningOnly(false);
  s.logs.length = 0;

  s.ctx.setupReports();
  assert.match(s.logs[0], /14 kept, 0 added, 2 removed/);
  assert.deepEqual(report.state(), reportBefore);
  assert.equal(report.protections[0], reportProtection);
  assert.ok(log.protections.some((p) => p.description === "Staff: payroll"));
  assert.ok(log.protections.some((p) => p.range.getA1Notation() === "A2:C9"));
  const own = log.protections.filter((p) => p.description.startsWith("Kiosk column:"));
  assert.equal(own.length, 14);
  assert.ok(own.every((p) => p.warningOnly));
  assert.ok(!own.some((p) => p.range.getA1Notation() === notes + ":" + notes));
  assert.ok(s.ss.views.get(0).some((v) => v.title === "Marisol's view" && v.filterViewId === 9));
  assert.equal(s.ss.views.get(0).length, 8);
});

test("setupReports on a Log missing a kiosk column throws the kiosk's message and changes nothing", () => {
  const header = HEADER.filter((h) => h !== "User Token");
  const s = server([header]);
  const before = s.snapshot();
  assert.throws(
    () => s.ctx.setupReports(),
    /The Log has no "user token" column\. Run setupSheets\(\)\./,
  );
  assert.deepEqual(s.snapshot(), before);
  assert.equal(s.ss.batches, 0);
});

// ---------------------------------------------------------------------------
// The Monthly report

test("adminReportMonths lists the Log's months up to now, newest first, with labels", () => {
  const s = server([
    ...LOG,
    shift("2999-01-05", "Fay Lin", "tF", "09:00", "10:00", 1),
    shift("11/02/2026", "Gus Orr", "tG", "09:00", "10:00", 1),
  ]);
  const reply = plain(s.ctx.adminReportMonths("k"));
  assert.equal(reply.ok, true);
  const months = reply.months.map((m) => m.month);
  assert.deepEqual(months, [...new Set([thisMonth(), "2026-11", "2026-10"])].sort().reverse());
  assert.deepEqual(
    reply.months.find((m) => m.month === "2026-10"),
    { month: "2026-10", label: "October 2026" },
  );
  assert.ok(months.includes(reply.defaultMonth));
});

test("adminMonthlyReport writes a new protected tab from the Log, read under the lock", () => {
  const s = server(LOG);
  const logBefore = s.sheet("Log").state();
  const reply = plain(s.ctx.adminMonthlyReport("k", { month: "2026-11", initials: "j.p." }));
  assert.equal(reply.ok, true);
  assert.equal(reply.tabName, "Report 2026-11");
  const tab = s.sheet("Report 2026-11");
  assert.equal(s.ss.sheets[s.ss.sheets.length - 1], tab);
  assert.equal(s.ss.active, tab);
  assert.deepEqual(reply, {
    ok: true,
    tabName: "Report 2026-11",
    csvUrl: "https://docs.google.com/spreadsheets/d/file-1/export?format=csv&gid=" + tab.sheetId,
    pdfUrl:
      "https://docs.google.com/spreadsheets/d/file-1/export?format=pdf&gid=" +
      tab.sheetId +
      "&portrait=false&fitw=true&gridlines=false",
  });
  // The values and formats reportRows makes, every cell with its format.
  const values = tab.getRange(1, 1, tab.getLastRow(), 5).getValues();
  assert.match(values[0][0], /^Monthly report for November 2026 \(2026-11\)$/);
  assert.match(values[1][0], /by JP from the Log tab\./);
  const flat = values.flat();
  assert.ok(flat.includes(11.5), "total stated hours");
  assert.ok(flat.includes(400.09), "volunteer value at 34.79");
  assert.equal(tab.cellFormats.size, values.length * 5);
  // No User Token anywhere in the tab or the reply.
  for (const token of ["tA", "tB", "tC"]) {
    assert.ok(!flat.some((v) => String(v).includes(token)), token);
    assert.ok(!JSON.stringify(reply).includes(token), token);
  }
  assert.deepEqual(
    tab.protections.map((p) => p.state()),
    [
      {
        type: "SHEET",
        range: "",
        description: s.ctx.reportTabDescription(),
        warningOnly: true,
        unprotected: [],
      },
    ],
  );
  assert.deepEqual(s.lockCalls, ["tryLock", "release"]);
  assert.deepEqual(s.sheet("Log").state(), logBefore);
});

test("a new report tab is styled by row kind: title, section headings, table headers, widths, tab colour", () => {
  const s = server(LOG);
  s.ctx.adminMonthlyReport("k", { month: "2026-11", initials: "JP" });
  const tab = s.sheet("Report 2026-11");
  const values = tab.getRange(1, 1, tab.getLastRow(), 5).getValues();
  const rowOf = (a1) => +/\d+$/.exec(a1)[0];
  const styled = (what, value) =>
    tab.styles.filter((x) => x[1] === what && JSON.stringify(x[2]) === JSON.stringify(value));
  // The title: A1, navy, 14 pt, bold.
  assert.deepEqual(
    styled("fontSize", 14).map((x) => x[0]),
    ["A1"],
  );
  assert.ok(styled("fontColor", PALETTE.navy).some((x) => x[0] === "A1"));
  // Section headings: the light-blue fill across A:E, on each section's title row.
  const sections = styled("background", PALETTE.section).map((x) => x[0]);
  for (const title of [
    "Summary",
    "Month over month",
    "Year to date",
    "Hours per volunteer",
    "Rows to review",
  ]) {
    const row = values.findIndex((r) => r[0] === title) + 1;
    assert.ok(sections.includes("A" + row + ":E" + row), title);
  }
  assert.ok(sections.every((a1) => /^A(\d+):E\1$/.test(a1)));
  assert.ok(!sections.some((a1) => values[rowOf(a1) - 1][0] === "Stated hours"));
  // Table headers: bold with a navy bottom border, from A to the last header cell.
  const borders = styled("border", [null, null, true, null, null, null, PALETTE.navy, "SOLID"]).map(
    (x) => x[0],
  );
  const volunteerHeader = values.findIndex((r) => r[0] === "Volunteer" && r[1] === "Shifts") + 1;
  assert.ok(borders.includes("A" + volunteerHeader + ":C" + volunteerHeader));
  assert.ok(borders.every((a1) => styled("fontWeight", "bold").some((x) => x[0] === a1)));
  assert.deepEqual(tab.widths.size, 5);
  assert.equal(tab.tabColor, PALETTE.blue);
  // Styling changes no value or number format.
  assert.equal(tab.cellFormats.size, values.length * 5);
  assert.match(values[0][0], /^Monthly report for November 2026/);
});

test("a second report for a month makes a new tab and leaves the first as it was", () => {
  const s = server(LOG);
  s.ctx.adminMonthlyReport("k", { month: "2026-11", initials: "JP" });
  const first = s.sheet("Report 2026-11").state();
  s.sheet("Log")
    .getRange(7, HEADER.indexOf("Status") + 1)
    .setValue("closed");
  const reply = plain(s.ctx.adminMonthlyReport("k", { month: "2026-11", initials: "MK" }));
  assert.equal(reply.tabName, "Report 2026-11 (2)");
  assert.deepEqual(s.sheet("Report 2026-11").state(), first);
  assert.notEqual(s.sheet("Report 2026-11 (2)").sheetId, s.sheet("Report 2026-11").sheetId);
});

test("adminMonthlyReport refusals write nothing", () => {
  const s = server(LOG);
  const before = s.snapshot();
  const cases = [
    [{ month: "2026-11", initials: "1" }, "ADMIN_INITIALS"],
    [{ month: "2026-11" }, "ADMIN_INITIALS"],
    [{ month: "2026-13", initials: "JP" }, "ADMIN_BAD_MONTH"],
    [{ month: "", initials: "JP" }, "ADMIN_BAD_MONTH"],
    [{ month: "2999-01", initials: "JP" }, "ADMIN_FUTURE"],
  ];
  for (const [form, code] of cases) {
    assert.deepEqual(plain(s.ctx.adminMonthlyReport("k", form)), plain(s.ctx.refusal(code)), code);
  }
  assert.deepEqual(
    plain(s.ctx.adminMonthlyReport("k", null)),
    plain(s.ctx.refusal("ADMIN_INITIALS")),
  );
  assert.deepEqual(s.snapshot(), before);
  assert.deepEqual(s.lockCalls, []);

  const busy = server(LOG, { busy: true });
  assert.deepEqual(
    plain(busy.ctx.adminMonthlyReport("k", { month: "2026-11", initials: "JP" })),
    plain(busy.ctx.refusal("BUSY")),
  );
  // Log, Settings and Flags: no report tab.
  assert.equal(busy.ss.sheets.length, 3);
});

test("a blank hour value prints the Settings message instead of a dollar figure", () => {
  const s = server(LOG, { rate: "" });
  s.ctx.adminMonthlyReport("k", { month: "2026-11", initials: "JP" });
  const flat = s.sheet("Report 2026-11").getRange(1, 1, 200, 5).getValues().flat();
  assert.ok(flat.includes("Set Volunteer hour value in Settings"));
});

// ---------------------------------------------------------------------------
// The Hours report's other periods

/** Counts the Log's value reads, each with how many lock calls had been made before it. */
function watchLogReads(s) {
  const log = s.sheet("Log");
  const reads = [];
  const getRange = log.getRange.bind(log);
  log.getRange = (...args) => {
    const range = getRange(...args);
    const getValues = range.getValues.bind(range);
    range.getValues = () => (reads.push(s.lockCalls.slice()), getValues());
    return range;
  };
  return reads;
}

test("adminReportMonths also lists quarters and years with their defaults, and today", () => {
  const s = server([...LOG, shift("2025-03-05", "Fay Lin", "tF", "09:00", "10:00", 1)]);
  const reply = plain(s.ctx.adminReportMonths("k"));
  const today = centralDate(Date.now());
  assert.equal(reply.today, today);
  const quarters = reply.quarters.map((q) => q.quarter);
  assert.ok(quarters.includes("2026-Q4") && quarters.includes("2025-Q1"));
  assert.deepEqual(quarters, quarters.slice().sort().reverse(), "newest first");
  assert.deepEqual(
    reply.quarters.find((q) => q.quarter === "2025-Q1"),
    { quarter: "2025-Q1", label: "Q1 2025 (January to March)" },
  );
  assert.ok(quarters.includes(reply.defaultQuarter));
  const years = reply.years.map((y) => y.year);
  assert.equal(years[0], today.slice(0, 4));
  assert.ok(years.includes("2025"));
  assert.deepEqual(
    reply.years.find((y) => y.year === "2025"),
    { year: "2025", label: "2025" },
  );
  assert.ok(years.includes(reply.defaultYear));
});

test("adminMonthlyReport makes one protected tab for each kind, reading the Log once under the lock", () => {
  const cases = [
    [
      { period: "month", month: "2026-11" },
      "Report 2026-11",
      /^Monthly report for November 2026 \(2026-11\)$/,
    ],
    [
      { period: "quarter", quarter: "2026-Q4" },
      "Report 2026-Q4",
      /^Hours report for Q4 2026 \(2026-10-01 to 2026-12-31\)$/,
    ],
    [
      { period: "year", year: "2026" },
      "Report 2026",
      /^Hours report for 2026 \(2026-01-01 to 2026-12-31\)$/,
    ],
    [
      { period: "range", from: "2026-10-15", to: "2026-11-05" },
      "Report 2026-10-15 to 2026-11-05",
      /^Hours report for 2026-10-15 to 2026-11-05$/,
    ],
    [
      { period: "all" },
      "Report all time",
      /^Hours report for all time \(2026-10-28 to 2026-11-10\)$/,
    ],
  ];
  for (const [form, tabName, title] of cases) {
    const s = server(LOG);
    const logBefore = s.sheet("Log").state();
    const reads = watchLogReads(s);
    const sheetsBefore = s.ss.sheets.length;
    const reply = plain(s.ctx.adminMonthlyReport("k", { ...form, initials: "jp" }));
    assert.equal(reply.ok, true, tabName);
    assert.equal(reply.tabName, tabName);
    assert.equal(s.ss.sheets.length, sheetsBefore + 1, tabName + ": one new tab");
    const tab = s.sheet(tabName);
    assert.equal(s.ss.active, tab);
    assert.match(reply.pdfUrl, new RegExp("gid=" + tab.sheetId + "&portrait=false"));
    const values = tab.getRange(1, 1, tab.getLastRow(), 5).getValues();
    assert.match(values[0][0], title);
    assert.match(values[1][0], /by JP from the Log tab\./);
    assert.deepEqual(
      tab.protections.map((p) => p.state().warningOnly),
      [true],
    );
    assert.equal(tab.protections[0].state().description, s.ctx.reportTabDescription());
    const whole = reads.filter((r) => r.length === 1);
    assert.equal(reads.length, 1, tabName + ": one read of the Log");
    assert.deepEqual(whole, [["tryLock"]], tabName + ": read while the lock is held");
    assert.deepEqual(s.lockCalls, ["tryLock", "release"]);
    assert.deepEqual(s.sheet("Log").state(), logBefore);
  }
});

test("adminMonthlyReport still takes the old month form", () => {
  const s = server(LOG);
  const reply = plain(s.ctx.adminMonthlyReport("k", { month: "2026-10", initials: "MK" }));
  assert.equal(reply.tabName, "Report 2026-10");
  const tab = s.sheet("Report 2026-10");
  assert.equal(tab.getRange(1, 1).getValue(), "Monthly report for October 2026 (2026-10)");
});

test("adminMonthlyReport's period refusals write nothing, after the initials", () => {
  const s = server(LOG);
  const before = s.snapshot();
  const cases = [
    [{ period: "week", initials: "JP" }, "ADMIN_BAD_PERIOD"],
    [{ period: "quarter", quarter: "2026-Q5", initials: "JP" }, "ADMIN_BAD_PERIOD"],
    [{ period: "year", year: "26", initials: "JP" }, "ADMIN_BAD_PERIOD"],
    [{ period: "range", from: "2026-01-01", initials: "JP" }, "ADMIN_BAD_RANGE"],
    [{ period: "range", from: "2026-02-30", to: "2026-03-01", initials: "JP" }, "ADMIN_BAD_RANGE"],
    [
      { period: "range", from: "2026-03-02", to: "2026-03-01", initials: "JP" },
      "ADMIN_RANGE_ORDER",
    ],
    [{ period: "range", from: "2999-01-01", to: "2999-01-02", initials: "JP" }, "ADMIN_FUTURE"],
    [{ period: "quarter", quarter: "2999-Q1", initials: "JP" }, "ADMIN_FUTURE"],
    [{ period: "year", year: "2999", initials: "JP" }, "ADMIN_FUTURE"],
    [{ period: "week" }, "ADMIN_INITIALS"],
    [{ period: "range", from: "x", initials: "1" }, "ADMIN_INITIALS"],
  ];
  for (const [form, code] of cases) {
    assert.deepEqual(plain(s.ctx.adminMonthlyReport("k", form)), plain(s.ctx.refusal(code)), code);
  }
  assert.deepEqual(s.snapshot(), before);
  assert.deepEqual(s.lockCalls, []);
});

test("an empty period makes a report of zeros", () => {
  const s = server(LOG);
  const reply = plain(
    s.ctx.adminMonthlyReport("k", { period: "quarter", quarter: "2024-Q2", initials: "JP" }),
  );
  assert.equal(reply.tabName, "Report 2024-Q2");
  const values = s.sheet("Report 2024-Q2").getRange(1, 1, 40, 5).getValues();
  assert.deepEqual(values.find((r) => r[0] === "Shifts").slice(0, 2), ["Shifts", 0]);
});

// ---------------------------------------------------------------------------
// The Hours tab: setupReports, the refresh, and the write rule

const STATE = ["L1", "M1", "N1", "O1", "P1", "Q1"];
const isHoursWrite = (c) => c.sheet === "Hours" || c.sheet === "Hours data";
const cellsOf = (s) => STATE.map((a1) => s.sheet("Hours data").getRange(a1).getValue());
const TRIGGER = { triggerUid: "t-hours" };

/**
 * A server after setupReports at NOW, its calls and logs cleared. o.at is the clock from
 * then on; o.docBusy and o.ui can be changed later too.
 */
function built(opts = {}, log = LOG) {
  const o = Object.assign({ at: NOW, ui: true }, opts);
  o.now = () => o.at;
  const s = server(log, o);
  s.ctx.setupReports();
  s.calls.length = 0;
  s.logs.length = 0;
  s.o = o;
  return s;
}

/** n closed shifts of n new volunteers, in October 2026. */
function manyShifts(n) {
  return Array.from({ length: n }, (_, i) =>
    shift(
      "2026-10-" + String(1 + (i % 27)).padStart(2, "0"),
      "Vol " + i,
      "t" + i,
      "09:00",
      "10:00",
      1,
    ),
  );
}

/** Appends manyShifts(n) to a server's Log tab, growing the tab as needed. */
function addShifts(s, n) {
  const log = s.sheet("Log");
  let last = 1;
  for (const k of log.cells.keys()) last = Math.max(last, Number(k.split(":")[0]));
  if (log.maxRows < last + n) log.insertRowsAfter(log.maxRows, last + n - log.maxRows);
  manyShifts(n).forEach((r, i) => r.forEach((v, j) => log.set(last + 1 + i, j + 1, v)));
}

/** Each entry point the refresh has, run once. */
const ENTRY = {
  menu: (s) => s.ctx.refreshHoursNow(),
  nightly: (s) => s.ctx.runHoursRefresh(TRIGGER),
  open: (s) => {
    const hold = s.ctx.hoursHold_();
    try {
      return s.ctx.refreshHoursOnOpen_(hold, s.o.at);
    } finally {
      s.ctx.releaseHoursLock_(hold);
    }
  },
};

/**
 * The recorded calls read back as hoursNextState's step ops, in order, up to the document
 * lock's release: the nightly run's Log check comes after it.
 */
function hoursOps(calls) {
  const out = [];
  const released = calls.findIndex((c) => c.op === "docLock.release");
  for (const c of released < 0 ? calls : calls.slice(0, released)) {
    const last = out[out.length - 1];
    if (c.op === "flush") out.push({ op: "flush" });
    else if (isHoursWrite(c) && c.op === "insertRowsAfter") {
      // The grow step adds rows to the Hours tab, then to Hours data: one step.
      if (!last || last.op !== "grow") out.push({ op: "grow" });
    } else if (c.sheet === "Hours" && c.op === "setValue" && c.a1 === "B1")
      out.push({ op: "render" });
    else if (c.sheet === "Hours" && c.op === "setValue" && c.a1 === "A3")
      out.push({ op: "counts" });
    else if (c.sheet === "Hours data") {
      if (c.op === "setValue" && STATE.includes(c.a1)) {
        out.push({ op: "set", cell: c.a1, value: c.value });
      } else if (c.op === "setValues" && c.a1.startsWith("A2:")) out.push({ op: "values" });
      else if (c.op === "clearContent" && c.a1 === "A2:K2") out.push({ op: "clear" });
      else if (c.op === "deleteRows") out.push({ op: "trim" });
      else if (c.op !== "setNumberFormat") out.push({ op: "unexpected " + c.op });
    } else if (isHoursWrite(c)) out.push({ op: "unexpected " + c.op + " " + c.a1 });
  }
  return out;
}

/**
 * Checks one hold: one document lock request; one release, by an entry point's finally
 * (ENTRY.open stands in for onOpen); every Hours write between; no script lock while the
 * document lock is held (the nightly run's Log check takes it after the release).
 */
function checkOneHold(calls, label) {
  const asks = calls.flatMap((c, i) => (c.op === "docLock.tryLock" ? [i] : []));
  const releases = calls.flatMap((c, i) => (c.op === "docLock.release" ? [i] : []));
  assert.equal(asks.length, 1, label + ": one lock request");
  assert.equal(releases.length, 1, label + ": one release");
  const by = calls[releases[0] - 1];
  assert.equal(by.op, "release-by", label);
  assert.ok(
    ["setupReports", "refreshHoursNow", "runHoursRefresh", "open", "onOpen"].includes(by.value),
    label + ": released by " + by.value,
  );
  calls.forEach((c, i) => {
    if (isHoursWrite(c)) {
      assert.ok(i > asks[0] && i < releases[0], label + ": outside the hold " + JSON.stringify(c));
    }
  });
  calls.forEach((c, i) => {
    if (c.op.startsWith("scriptLock")) {
      assert.ok(i < asks[0] || i > releases[0], label + ": the script lock inside the hold");
    }
  });
}

test("setupReports builds Hours and Hours data, marked, fills them, and then deletes the kiosk's Monthly Hours tab", () => {
  const s = server(LOG, { now: NOW });
  s.ss.insertSheet("Monthly Hours").protect().setDescription("Monthly Hours tab: kiosk");
  const logBefore = s.sheet("Log").state().cells;
  s.calls.length = 0;
  s.ctx.setupReports();
  const data = s.sheet("Hours data");
  const hours = s.sheet("Hours");
  assert.deepEqual(data.metadata, [["kiosk-tab", "hours-data"]]);
  assert.deepEqual(hours.metadata, [["kiosk-tab", "hours"]]);
  assert.equal(data.hiddenSheet, true);
  const table = plain(s.ctx.readHoursTable_().table);
  assert.ok(table.rows.length >= 3);
  assert.deepEqual(data.getRange("A1:K1").getValues()[0], table.header);
  assert.deepEqual(data.getRange(2, 1, table.rows.length, 11).getValues(), table.rows);
  assert.equal(data.maxRows, table.rows.length + 1);
  // One format per run of columns, on whole columns from row 2, not one per cell.
  assert.equal(data.rangeFormats.get("A2:A"), "yyyy-mm-dd");
  assert.equal(data.rangeFormats.get("B2:C"), "@");
  assert.equal(data.rangeFormats.get("D2:D"), "yyyy-mm-dd");
  assert.equal(data.rangeFormats.get("E2:F"), "@");
  assert.equal(data.rangeFormats.get("G2:G"), "0");
  assert.equal(data.rangeFormats.get("H2:H"), "0.00");
  assert.equal(data.rangeFormats.get("I2:K"), "@");
  assert.equal(data.rangeFormats.get("L1:Q1"), "@");
  const [l1, m1, n1, o1, p1, q1] = cellsOf(s);
  assert.deepEqual(
    [l1, m1, n1, o1, q1],
    [
      String(NOW),
      "complete",
      "refreshed|setupReports|" + NOW + "|" + NOW + "|",
      "0|0|0|" + table.rows.length,
      "built " + NOW,
    ],
  );
  assert.match(p1, /^sha256:[0-9a-f]{64}$/);
  assert.equal(hours.get(1, 1), "Volunteer hours");
  assert.equal(hours.get(1, 2), "As of 2026-11-13 9:14 AM, refreshed by setupReports.");
  assert.equal(hours.get(3, 1), table.countsLine);
  // Opening the sheet only notes that it didn't refresh, so row 2 doesn't name it.
  assert.match(
    hours.get(2, 1),
    /^The tables show the Log as of the time in B1\. Newer taps show at the next refresh: from Kiosk admin > Refresh Hours, and each night\./,
  );
  assert.equal(hours.frozenRows, 1);
  assert.equal(hours.slicers.length, 7);
  assert.equal(hours.pivots.length, 3);
  // A new tab's sort boxes hold their starting choices, each with its own dropdown.
  const boxes = plain(s.ctx.hoursSortChoices());
  assert.deepEqual(
    boxes.map((b) => hours.getRange(b.cell).getValue()),
    boxes.map((b) => b.start),
  );
  assert.deepEqual(
    [...hours.validations.keys()],
    boxes.map((b) => b.cell),
  );
  const source = plain(s.ctx.hoursSourceRange(data.sheetId));
  for (const slicer of hours.slicers) assert.deepEqual(slicer.spec.dataRange, source);
  for (const p of hours.pivots) assert.deepEqual(p.rows[0].values[0].pivotTable.source, source);
  // Monthly Hours goes last: after M1 "complete", a flush and the read-back.
  assert.equal(s.sheet("Monthly Hours"), null);
  const at = (pred) => s.calls.findIndex(pred);
  const complete = at((c) => c.sheet === "Hours data" && c.a1 === "M1" && c.value === "complete");
  const deleted = at((c) => c.op === "deleteSheet");
  assert.ok(complete > 0 && deleted > complete);
  assert.ok(s.calls.slice(complete, deleted).some((c) => c.op === "flush"));
  // The spare rows went only after the table's setValues.
  const values = at((c) => c.sheet === "Hours data" && c.op === "setValues" && c.a1 !== "A1:K1");
  assert.ok(values > 0 && at((c) => c.op === "deleteRows") > values);
  const text = s.logs.join("\n");
  assert.match(text, /Hours is filled as of 2026-11-13 9:14 AM\./);
  assert.match(text, /The Monthly Hours tab was deleted/);
  assert.deepEqual(s.sheet("Log").state().cells, logBefore);
});

/** Each box's cell, choice text and the sort its pivot's outer group has, on the Hours tab. */
function boxesAndSorts(s) {
  const hours = s.sheet("Hours");
  return plain(s.ctx.hoursSortChoices()).map((b) => {
    const pivot = hours.pivots.find((p) => p.start.columnIndex === b.column);
    const group = pivot.rows[0].values[0].pivotTable.rows[0];
    return [
      b.cell,
      hours.getRange(b.cell).getValue(),
      group.sortOrder,
      group.valueBucket ? group.valueBucket.valuesIndex : null,
    ];
  });
}

test("setupReports keeps each sort box's choice through a rebuild and resets a blank or unknown box to its starting choice", () => {
  const s = built();
  assert.deepEqual(boxesAndSorts(s), [
    ["A7", "Sort: most hours first", "DESCENDING", 1],
    ["E7", "Sort: oldest month first", "ASCENDING", null],
    ["K7", "Sort: newest first", "DESCENDING", null],
  ]);
  const hours = s.sheet("Hours");
  hours.getRange("A7").setValue("Sort: name A to Z");
  // The volunteer box's choice pasted onto the month box isn't one of the month box's.
  hours.getRange("E7").setValue("Sort: name A to Z");
  hours.getRange("K7").setValue("Sort: most hours first");
  s.ctx.setupReports();
  assert.deepEqual(boxesAndSorts(s), [
    ["A7", "Sort: name A to Z", "ASCENDING", null],
    ["E7", "Sort: oldest month first", "ASCENDING", null],
    ["K7", "Sort: most hours first", "DESCENDING", 0],
  ]);
  assert.equal(hours.pivots.length, 3);
  // Kept again over a second rebuild; a cleared box and a typed value go back to the start.
  hours.getRange("A7").clearContent();
  hours.getRange("E7").setValue("newest");
  s.ctx.setupReports();
  assert.deepEqual(boxesAndSorts(s), [
    ["A7", "Sort: most hours first", "DESCENDING", 1],
    ["E7", "Sort: oldest month first", "ASCENDING", null],
    ["K7", "Sort: most hours first", "DESCENDING", 0],
  ]);
  assert.match(s.logs.join("\n"), /Hours is filled as of/);
});

test("setupReports clears every dropdown on the Hours tab before it lays out, so only the boxes' own are left", () => {
  const s = built();
  const hours = s.sheet("Hours");
  const own = (cell) => plain(hours.validations.get(cell));
  const a7 = own("A7");
  const e7 = own("E7");
  const k7 = own("K7");
  assert.deepEqual(
    a7.condition.values.map((v) => v.userEnteredValue),
    plain(s.ctx.hoursSortChoices()[0].choices.map((c) => c.text)),
  );
  assert.equal(a7.strict, true);
  assert.equal(a7.showCustomUi, true);
  // A dropdown left where a layout once had one, and a box carrying another box's list.
  hours.getRange("P20").setDataValidation({ list: "left behind" });
  hours.getRange("B7").setDataValidation({ list: "left behind" });
  hours.getRange("E7").setDataValidation(a7);
  s.calls.length = 0;
  s.ctx.setupReports();
  assert.deepEqual([...hours.validations.keys()], ["A7", "E7", "K7"]);
  assert.deepEqual([own("A7"), own("E7"), own("K7")], [a7, e7, k7]);
  // Cleared over the whole tab inside the hold, before the clear and the layout's batch.
  const at = (pred) => s.calls.findIndex(pred);
  const cleared = at((c) => c.sheet === "Hours" && c.op === "clearDataValidations");
  assert.equal(s.calls[cleared].a1, "A1:" + colLetters(hours.maxCols) + hours.maxRows);
  assert.ok(at((c) => c.op === "docLock.tryLock") < cleared);
  assert.ok(cleared < at((c) => c.sheet === "Hours" && c.op === "clear"));
  assert.ok(cleared < at((c) => c.op === "batchUpdate" && c.value > 40));
});

test("setupReports gives a new Hours data its rows in one call before the pivots exist, and the table write grows nothing", () => {
  const many = LOG.concat(
    Array.from({ length: 1200 }, (_, i) =>
      shift(
        "2026-10-" + String(1 + (i % 27)).padStart(2, "0"),
        "Vol " + i,
        "t" + i,
        "09:00",
        "10:00",
        1,
      ),
    ),
  );
  const s = server(many, { now: NOW });
  s.calls.length = 0;
  s.ctx.setupReports();
  const rows = s.ctx.readHoursTable_().table.rows.length;
  assert.ok(rows > 1000);
  const at = (pred) => s.calls.findIndex(pred);
  const grows = s.calls.filter((c) => c.sheet === "Hours data" && c.op === "insertRowsAfter");
  assert.deepEqual(
    grows.map((c) => c.value),
    [[1000, rows + 1 - 1000]],
  );
  const grow = at((c) => c.sheet === "Hours data" && c.op === "insertRowsAfter");
  const pivots = at((c) => c.op === "batchUpdate" && c.value > 40);
  const values = at((c) => c.sheet === "Hours data" && c.op === "setValues" && c.a1 !== "A1:K1");
  assert.ok(grow > 0 && grow < pivots && pivots < values);
  // Formats go on whole column runs, never cell by cell.
  assert.ok(!s.calls.some((c) => c.op === "setNumberFormats"));
  assert.equal(s.sheet("Hours data").maxRows, rows + 1);
  assert.match(s.logs.join("\n"), /Hours is filled as of/);
});

test("a refresh that grows Hours data sets the new rows' formats one range per column run", () => {
  const s = built();
  s.sheet("Hours data").deleteRows(2, 2);
  s.o.at = NOW + 60000;
  s.calls.length = 0;
  s.ctx.refreshHoursNow();
  const max = s.sheet("Hours data").maxRows;
  const formats = s.calls
    .filter((c) => c.sheet === "Hours data" && c.op === "setNumberFormat")
    .map((c) => [c.a1, c.value]);
  const from = max - 1;
  assert.deepEqual(formats, [
    ["A" + from + ":A" + max, "yyyy-mm-dd"],
    ["B" + from + ":C" + max, "@"],
    ["D" + from + ":D" + max, "yyyy-mm-dd"],
    ["E" + from + ":F" + max, "@"],
    ["G" + from + ":G" + max, "0"],
    ["H" + from + ":H" + max, "0.00"],
    ["I" + from + ":K" + max, "@"],
  ]);
});

test("setupReports' first fill gives a new 1,000-row Hours tab rows for the Shifts pivot before the pivots exist and before the table lands", () => {
  const s = server(LOG.concat(manyShifts(1200)), { now: NOW });
  s.calls.length = 0;
  s.ctx.setupReports();
  const rows = s.ctx.readHoursTable_().table.rows.length;
  const need = s.ctx.hoursTabRows(rows);
  // Row 8, where the pivots start, plus one line per shift, plus 200 spare.
  assert.equal(need, 8 + rows + 200);
  assert.ok(rows > 1000);
  const hoursGrows = s.calls.filter((c) => c.sheet === "Hours" && c.op === "insertRowsAfter");
  assert.deepEqual(
    hoursGrows.map((c) => c.value),
    [[1000, need - 1000]],
  );
  const at = (pred) => s.calls.findIndex(pred);
  const building = at(
    (c) => c.sheet === "Hours data" && c.a1 === "Q1" && /^building /.test(c.value),
  );
  const grow = at((c) => c.sheet === "Hours" && c.op === "insertRowsAfter");
  const pivots = at((c) => c.op === "batchUpdate" && c.value > 40);
  const values = at((c) => c.sheet === "Hours data" && c.op === "setValues" && c.a1 !== "A1:K1");
  assert.ok(building >= 0 && building < grow && grow < pivots && pivots < values);
  // The tables were marked not whole, and that was flushed, before the tab grew.
  assert.ok(s.calls.slice(building, grow).some((c) => c.op === "flush"));
  assert.equal(s.sheet("Hours").maxRows, need);
  assert.match(s.logs.join("\n"), /Hours is filled as of/);

  // setupReports again over the filled Hours data with a new Hours tab: the pivots list the
  // old table as soon as they exist, so the tab grows before they are made.
  s.ss.deleteSheet(s.sheet("Hours"));
  s.calls.length = 0;
  s.ctx.setupReports();
  const again = s.calls.filter((c) => c.sheet === "Hours" && c.op === "insertRowsAfter");
  assert.deepEqual(
    again.map((c) => c.value),
    [[1000, need - 1000]],
  );
  const at2 = (pred) => s.calls.findIndex(pred);
  assert.ok(
    at2((c) => c.sheet === "Hours" && c.op === "insertRowsAfter") <
      at2((c) => c.op === "batchUpdate" && c.value > 40),
  );
  assert.equal(s.sheet("Hours").maxRows, need);
});

test("a refresh whose table outgrows the Hours tab grows it in one call, after M1 writing is flushed and before the table lands", () => {
  const s = built();
  assert.equal(s.sheet("Hours").maxRows, 1000);
  addShifts(s, 1100);
  s.o.at = NOW + 60000;
  s.calls.length = 0;
  s.ctx.refreshHoursNow();
  const rows = s.ctx.readHoursTable_().table.rows.length;
  const need = s.ctx.hoursTabRows(rows);
  assert.ok(need > 1000);
  const hoursGrows = s.calls.filter((c) => c.sheet === "Hours" && c.op === "insertRowsAfter");
  assert.deepEqual(
    hoursGrows.map((c) => c.value),
    [[1000, need - 1000]],
  );
  const at = (pred) => s.calls.findIndex(pred);
  const writing = at((c) => c.sheet === "Hours data" && c.a1 === "M1" && /^writing /.test(c.value));
  const grow = at((c) => c.sheet === "Hours" && c.op === "insertRowsAfter");
  const values = at((c) => c.sheet === "Hours data" && c.op === "setValues");
  assert.ok(writing >= 0 && writing < grow && grow < values);
  assert.ok(s.calls.slice(writing, grow).some((c) => c.op === "flush"));
  assert.equal(s.sheet("Hours").maxRows, need);
  assert.equal(cellsOf(s)[1], "complete");
  assert.match(s.alerts[0], /^As of .*, refreshed from the menu\.$/);
});

test("nothing makes the Hours tab smaller: a refresh or setupReports with fewer rows keeps its rows", () => {
  const s = built({}, LOG.concat(manyShifts(1200)));
  const big = s.sheet("Hours").maxRows;
  assert.ok(big > 1000);
  // The Log loses the added rows: the table is a few rows again.
  s.sheet("Log").deleteRows(LOG.length + 1, 1200);
  s.o.at = NOW + 60000;
  s.calls.length = 0;
  s.ctx.refreshHoursNow();
  s.ctx.runHoursRefresh(TRIGGER);
  assert.match(s.logs.join("\n"), /Log check \(nightly\): done;/);
  s.ctx.setupReports();
  const rows = s.ctx.readHoursTable_().table.rows.length;
  assert.ok(rows < 10);
  assert.equal(s.sheet("Hours").maxRows, big);
  assert.ok(!s.calls.some((c) => c.sheet === "Hours" && /^delete/.test(c.op)));
  // Hours data is trimmed to the table, as before.
  assert.equal(s.sheet("Hours data").maxRows, rows + 1);
});

/** A built server whose Log readers fail the test: onOpen reads no Log. */
function opened(opts = {}) {
  const s = built(opts);
  s.o.at = NOW + 60000;
  const noRead = () => assert.fail("onOpen read the Log");
  s.ctx.readHoursTable_ = noRead;
  s.ctx.readReportLog_ = noRead;
  s.calls.length = 0;
  s.logs.length = 0;
  return s;
}

test("onOpen adds the menu, then in one hold writes only N1's note-only note and B1", () => {
  const s = opened();
  const W = NOW + 60000;
  const before = cellsOf(s);
  s.ctx.onOpen({});
  assert.equal(s.calls[0].op, "menu");
  checkOneHold(s.calls, "onOpen");
  assert.equal(s.calls.find((c) => c.op === "docLock.tryLock").value, 2000);
  assert.deepEqual(hoursOps(s.calls), [
    { op: "set", cell: "N1", value: "open-skipped|open|" + W + "|" + W + "|note-only" },
    { op: "render" },
    { op: "flush" },
  ]);
  const after = cellsOf(s);
  assert.deepEqual(
    [after[0], after[1], after[3], after[4], after[5]],
    [before[0], before[1], before[3], before[4], before[5]],
  );
  const b1 = s.sheet("Hours").get(1, 2);
  assert.equal(
    b1,
    "As of 2026-11-13 9:14 AM. Not refreshed on open at 2026-11-13 9:15 AM: use Kiosk admin > Refresh Hours for newer taps.",
  );
  assert.deepEqual(s.logs, [
    "Hours refresh (open): note-only; read -, Logic.js -, hold 0 ms. B1: " + b1,
  ]);
});

test("onOpen settles a write left behind before its note", () => {
  const s = opened();
  s.sheet("Hours data")
    .getRange("M1")
    .setValue("writing " + (NOW - 5));
  s.calls.length = 0;
  s.ctx.onOpen({});
  assert.deepEqual(
    hoursOps(s.calls).map((o) => o.op + (o.cell ? " " + o.cell + "=" + o.value : "")),
    [
      "set M1=stopped " + (NOW - 5),
      "set N1=open-skipped|open|" + (NOW + 60000) + "|" + (NOW + 60000) + "|note-only",
      "render",
      "flush",
    ],
  );
});

test("onOpen with the document lock busy writes nothing on Hours and logs it", () => {
  const s = opened();
  s.o.docBusy = true;
  s.ctx.onOpen({});
  assert.equal(s.calls[0].op, "menu");
  assert.ok(!s.calls.some(isHoursWrite));
  assert.ok(!s.calls.some((c) => c.op === "docLock.release"));
  assert.deepEqual(s.logs, ["Hours refresh (open): busy; read -, Logic.js -, hold -."]);
});

test("a throw in onOpen's note never costs the menu, and the lock is released", () => {
  const s = opened();
  FAIL = (c) => c.sheet === "Hours data" && c.op === "setValue" && c.a1 === "N1";
  assert.equal(s.ctx.onOpen({}), undefined);
  assert.equal(s.calls[0].op, "menu");
  checkOneHold(s.calls, "onOpen throws");
  assert.equal(s.logs.length, 1);
  assert.match(s.logs[0], /^Hours note \(open\) failed: injected/);
  // No Hours tabs at all: the menu, a log line, no lock asked for.
  const bare = server(LOG, { now: NOW, ui: true });
  bare.ctx.onOpen({});
  assert.deepEqual(
    bare.calls.map((c) => c.op),
    ["menu", "release-by"],
  );
  assert.deepEqual(bare.logs, [
    "Hours refresh (open): no-tabs; read -, Logic.js -, hold -. Run setupReports.",
  ]);
});

test("a failed refresh logs its hold time, from the lock to its failure note", () => {
  // A throw in the table write: the lock was already held.
  const write = built();
  write.o.at = NOW + 60000;
  write.calls.length = 0;
  FAIL = (c) => c.sheet === "Hours data" && c.op === "setValues";
  write.ctx.refreshHoursNow();
  assert.match(
    write.logs.join("\n"),
    /\(menu\): failed-write; read \d+ ms, Logic\.js \d+ ms, hold \d+ ms\./,
  );
  // A throw in the read: the lock is taken for the note alone.
  const read = built();
  read.o.at = NOW + 60000;
  read.sheet("Log").set(1, HEADER.indexOf("User Token") + 1, "Renamed");
  read.calls.length = 0;
  read.ctx.refreshHoursNow();
  assert.match(read.logs.join("\n"), /\(menu\): failed-read; read -, Logic\.js -, hold \d+ ms\./);
});

test("setupReports leaves a Monthly Hours tab without the kiosk's protection, and says so", () => {
  const s = server(LOG, { now: NOW });
  s.ss.insertSheet("Monthly Hours").protect().setDescription("Staff: hands off");
  s.ctx.setupReports();
  assert.ok(s.sheet("Monthly Hours"));
  assert.match(s.logs.join("\n"), /A tab named Monthly Hours was left alone/);
});

test("a tab named Hours or Hours data that isn't the kiosk's stops setupReports before any change, and gets no refresh write", () => {
  for (const name of ["Hours", "Hours data"]) {
    const s = server(LOG, { now: NOW, ui: true });
    s.ss.insertSheet(name).getRange("A1").setValue("staff's");
    const before = s.snapshot();
    s.calls.length = 0;
    assert.throws(() => s.ctx.setupReports(), new RegExp('"' + name + "\" isn't the kiosk's"));
    assert.deepEqual(s.snapshot(), before, name);
    assert.deepEqual(s.calls, [], name);
    s.ctx.refreshHoursNow();
    assert.deepEqual(s.alerts, ["Run setupReports."]);
    assert.deepEqual(s.snapshot(), before, name);
  }
});

test("every Hours write falls inside one hold of the document lock, released last, with no script lock inside it", () => {
  const s = server(LOG, { now: NOW });
  s.ctx.setupReports();
  checkOneHold(s.calls, "setupReports");
  assert.deepEqual(
    s.calls.filter((c) => c.op === "docLock.tryLock").map((c) => c.value),
    [60000],
  );
  const waits = { menu: 30000, nightly: 120000, open: 2000 };
  for (const name of Object.keys(ENTRY)) {
    const b = built();
    b.o.at = NOW + 60000;
    ENTRY[name](b);
    checkOneHold(b.calls, name);
    assert.equal(b.calls.find((c) => c.op === "docLock.tryLock").value, waits[name], name);
  }
  // The nightly run's Log check takes the script lock once, after the release.
  const nightly = built();
  nightly.o.at = NOW + 60000;
  ENTRY.nightly(nightly);
  const ops = nightly.calls.map((c) => c.op);
  assert.deepEqual(
    ops.filter((op) => op.startsWith("scriptLock")),
    ["scriptLock.tryLock", "scriptLock.release"],
  );
  assert.ok(ops.indexOf("scriptLock.tryLock") > ops.indexOf("docLock.release"));
  assert.match(nightly.logs.join("\n"), /Log check \(nightly\): done;/);
  // A throw in the read (a Log column gone) and one in the table write both end released.
  const read = built();
  read.o.at = NOW + 60000;
  read.sheet("Log").set(1, HEADER.indexOf("User Token") + 1, "Renamed");
  read.ctx.refreshHoursNow();
  checkOneHold(read.calls, "read throws");
  assert.match(cellsOf(read)[2], /^failed-read\|menu\|/);
  const write = built();
  write.o.at = NOW + 60000;
  FAIL = (c) => c.sheet === "Hours data" && c.op === "setValues";
  write.ctx.refreshHoursNow();
  checkOneHold(write.calls, "write throws");
  assert.equal(cellsOf(write)[1], "stopped " + (NOW + 60000));
  assert.match(write.alerts[0], /^The refresh from the menu at .* failed part way: injected\./);
});

test("Refresh Hours names the Kiosk contact after an error, never after a refresh or a busy lock", () => {
  const CONTACT = " If this keeps happening, contact: Pat Example, 555-0100";
  const withContact = (s) => {
    s.sheet("Settings").set(3, 1, "Kiosk contact");
    s.sheet("Settings").set(3, 2, "Pat Example\n555-0100");
    return s;
  };
  // A throw in the read: the alert is the failure, then the contact.
  const read = withContact(built());
  read.o.at = NOW + 60000;
  read.sheet("Log").set(1, HEADER.indexOf("User Token") + 1, "Renamed");
  read.ctx.refreshHoursNow();
  assert.equal(read.alerts.length, 1);
  assert.ok(read.alerts[0].endsWith(CONTACT), read.alerts[0]);
  // A throw in the write.
  const write = withContact(built());
  write.o.at = NOW + 60000;
  FAIL = (c) => c.sheet === "Hours data" && c.op === "setValues";
  write.ctx.refreshHoursNow();
  FAIL = null;
  assert.match(
    write.alerts[0],
    /failed part way: injected\..* If this keeps happening, contact: Pat Example, 555-0100$/,
  );
  // No Hours tabs: the tabs the refresh needs are missing.
  const none = withContact(server(LOG, { now: NOW, ui: true }));
  none.ctx.refreshHoursNow();
  assert.deepEqual(none.alerts, ["Run setupReports." + CONTACT]);
  // A refresh that worked, and a busy lock: as they were.
  const ok = withContact(built());
  ok.o.at = NOW + 60000;
  ok.ctx.refreshHoursNow();
  assert.match(ok.alerts[0], /^As of .*, refreshed from the menu\.$/);
  const busy = withContact(built());
  busy.o.docBusy = true;
  busy.ctx.refreshHoursNow();
  assert.deepEqual(busy.alerts, [
    "Another refresh or setupReports is writing Hours. Try again in a minute.",
  ]);
  // A blank contact: the error alone.
  const blank = built();
  blank.o.at = NOW + 60000;
  blank.sheet("Log").set(1, HEADER.indexOf("User Token") + 1, "Renamed");
  blank.ctx.refreshHoursNow();
  assert.ok(!blank.alerts[0].includes("contact:"), blank.alerts[0]);
});

test("a busy document lock writes nothing: the menu says so, setupReports and nightly throw, open logs", () => {
  const busy = "Another refresh or setupReports is writing Hours. Try again in a minute.";
  const s = built();
  s.o.docBusy = true;
  const before = s.snapshot();
  s.ctx.refreshHoursNow();
  assert.deepEqual(s.alerts, [busy]);
  assert.throws(() => s.ctx.runHoursRefresh(TRIGGER), /writing Hours/);
  // The Hours read was done before the lock, so the Log check used it and still ran.
  assert.match(s.logs.join("\n"), /Log check \(nightly\): done;/);
  assert.equal(ENTRY.open(s).kind, "busy");
  assert.match(s.logs.join("\n"), /Hours refresh \(open\): busy/);
  assert.throws(() => s.ctx.setupReports(), /A refresh is writing Hours; run setupReports again/);
  assert.ok(!s.calls.some(isHoursWrite));
  assert.ok(!s.calls.some((c) => c.op === "docLock.release"));
  const after = s.snapshot();
  for (const name of ["Hours", "Hours data"]) {
    const one = (snap) => snap.sheets.find((x) => x.name === name);
    assert.deepEqual(one(after), one(before), name);
  }
});

test("the nightly run checks the Log it read for Hours: one Log read, flags placed, one line each", () => {
  // A row with no Shift ID: one problem.
  const log = LOG.concat([
    row({
      "User Token": "tN",
      Status: "closed",
      Date: "2026-11-11",
      "Volunteer Name": "Noa Park",
      "Check-In Recorded (timestamp)": at("2026-11-11", "09:00"),
      "Check-In Stated (user)": at("2026-11-11", "09:00"),
      "Check-Out Recorded (timestamp)": at("2026-11-11", "11:00"),
      "Check-Out Stated (user)": at("2026-11-11", "11:00"),
      "Hours Served (timestamps)": 2,
      "Hours Served (stated)": 2,
      "Check-In Entered By": "kiosk",
      "Check-Out Entered By": "kiosk",
    }),
  ]);
  const s = built({}, log);
  s.o.at = NOW + 60000;
  let reads = 0;
  const readLog = s.ctx.readReportLog_;
  s.ctx.readReportLog_ = () => (reads++, readLog());
  s.ctx.runHoursRefresh(TRIGGER);
  assert.equal(reads, 1);
  const flags = s.sheet("Flags");
  const cell = (r, h) => flags.get(r, FLAG_HEADER.indexOf(h) + 1);
  assert.equal(flags.getLastRow(), 2);
  assert.equal(cell(2, "Shift ID"), "(no Shift ID)");
  assert.equal(cell(2, "Volunteer Name"), "Noa Park");
  assert.equal(cell(2, "Source"), "log check");
  assert.equal(cell(2, "Log Row"), log.length);
  assert.match(cell(2, "Reason"), /^No Shift ID: /);
  assert.equal(s.logs.length, 2, s.logs.join("\n"));
  assert.match(s.logs[0], /^Hours refresh \(nightly\): write;/);
  assert.match(
    s.logs[1],
    new RegExp(
      "^Log check \\(nightly\\): done; checked " +
        (log.length - 1) +
        " rows, found 1, already flagged 0, flagged 1 new",
    ),
  );
  // The next night flags it again only if staff deleted it.
  s.o.at = NOW + 120000;
  s.ctx.runHoursRefresh(TRIGGER);
  assert.equal(flags.getLastRow(), 2);
  assert.match(s.logs[3], /found 1, already flagged 1, flagged 0 new/);

  // A Log column renamed: the Hours read fails and is noted, the Log check reads the Log
  // again and fails too, and the Hours error is what the run throws.
  const bad = built();
  bad.o.at = NOW + 60000;
  bad.sheet("Log").set(1, HEADER.indexOf("User Token") + 1, "Renamed");
  assert.throws(() => bad.ctx.runHoursRefresh(TRIGGER), /^Error: Hours refresh \(nightly\): /);
  assert.match(bad.logs[0], /^Hours refresh \(nightly\): failed-read;/);
  assert.match(bad.logs[1], /^Log check \(nightly\): failed;.*user token/);
  assert.match(cellsOf(bad)[2], /^failed-read\|nightly\|/);

  // No Flags tab: the refresh counts no flags, and the Log check fails after it.
  const none = built({ flags: false });
  none.o.at = NOW + 60000;
  assert.throws(
    () => none.ctx.runHoursRefresh(TRIGGER),
    /^Error: Log check \(nightly\): The Log check failed: The "Flags" tab is missing\./,
  );
  assert.match(none.logs[0], /^Hours refresh \(nightly\): write;/);
});

test("a refresh writes exactly the steps hoursNextState lists, in order, one call each", () => {
  const later = NOW + 60000;
  const cases = [
    { name: "menu, same rows", entry: "menu" },
    { name: "menu, short tab", entry: "menu", prep: (s) => s.sheet("Hours data").deleteRows(2, 1) },
    {
      name: "menu, rows to trim",
      entry: "menu",
      prep: (s) => s.sheet("Hours data").insertRowsAfter(s.sheet("Hours data").maxRows, 5),
    },
    {
      name: "menu, no rows",
      entry: "menu",
      log: [HEADER],
      prep: (s) => s.sheet("Hours data").getRange("A2").setValue("old row"),
    },
    {
      name: "menu, newer table in",
      entry: "menu",
      prep: (s) =>
        s
          .sheet("Hours data")
          .getRange("L1")
          .setValue(String(NOW + 1e9)),
    },
    {
      name: "menu, the Log outgrows the Hours tab",
      entry: "menu",
      prep: (s) => addShifts(s, 1100),
    },
    { name: "nightly", entry: "nightly" },
    { name: "open, unchanged", entry: "open" },
    {
      name: "open, no timing",
      entry: "open",
      prep: (s) => s.sheet("Hours data").getRange("O1").setValue(""),
    },
    {
      name: "open, killed write left behind",
      entry: "open",
      prep: (s) =>
        s
          .sheet("Hours data")
          .getRange("M1")
          .setValue("writing " + (NOW - 5)),
    },
    {
      name: "menu, read fails",
      entry: "menu",
      fails: true,
      prep: (s) => s.sheet("Log").set(1, HEADER.indexOf("User Token") + 1, "Renamed"),
    },
  ];
  for (const c of cases) {
    const s = built({}, c.log || LOG);
    if (c.prep) c.prep(s);
    s.o.at = later;
    s.calls.length = 0;
    const data = s.sheet("Hours data");
    const state = s.ctx.hoursState(cellsOf(s));
    let read = null;
    let message = null;
    try {
      read = s.ctx.readHoursTable_();
    } catch (err) {
      message = err.message;
    }
    assert.equal(Boolean(message), Boolean(c.fails), c.name);
    const rows = read ? read.table.rows.length : 0;
    const run = {
      cause: c.entry,
      t: later,
      w: later,
      mark: later,
      held: false,
      markWritten: false,
      digest: read ? read.digest : null,
      rows,
      budget: c.entry === "open" ? s.ctx.hoursBudget(0, state, rows) : null,
    };
    const next = plain(
      s.ctx.hoursNextState(state, run, message ? { kind: "failed", message } : { kind: "read" }),
    );
    const grows = data.maxRows < rows + 1 || s.sheet("Hours").maxRows < s.ctx.hoursTabRows(rows);
    const trims = data.maxRows > Math.max(2, rows + 1);
    const expected = next.steps.flatMap((st) => {
      if (st.op === "grow") return grows ? [st] : [];
      if (st.op === "trim") return trims ? [st] : [];
      if (st.op === "values") return rows ? [st] : [];
      if (st.timing) return [{ op: "set", cell: "O1", value: "0|0|0|" + rows }];
      return [st];
    });
    s.calls.length = 0;
    const result = ENTRY[c.entry](s);
    assert.deepEqual(hoursOps(s.calls), expected, c.name);
    checkOneHold(s.calls, c.name);
    if (c.entry === "open") assert.equal(result.kind, next.decision, c.name);
    if (c.entry === "menu") {
      const b1 = s.sheet("Hours").get(1, 2);
      const newer =
        next.decision === "newer-in" ? "Another refresh already put in newer tables. " : "";
      assert.deepEqual(s.alerts, [newer + b1], c.name);
    }
    if (c.log) assert.equal(data.get(2, 1), "", c.name + ": the old row 2 is gone");
  }
});

test("B1 is written only by renderHoursLine_, always hoursLine of the cells, and every hold ends with a render and a flush", () => {
  const watch = (s) => {
    const render = s.ctx.renderHoursLine_;
    s.ctx.renderHoursLine_ = (tabs) => {
      s.calls.push({ op: "render-begin" });
      const line = render(tabs);
      s.calls.push({ op: "render-end" });
      if (tabs.hours) {
        assert.equal(line, s.ctx.hoursLine(s.ctx.hoursState(cellsOf(s)), s.ctx.hoursTime_));
      }
      return line;
    };
  };
  const check = (s, label) => {
    let inside = false;
    let lastHoursWrite = null;
    s.calls.forEach((c, i) => {
      if (c.op === "render-begin") inside = true;
      if (c.op === "render-end") inside = false;
      if (c.sheet === "Hours" && c.a1 === "B1" && c.op !== "breakApart") {
        assert.ok(inside, label + ": B1 written outside the render");
      }
      // setupReports' header notes come after its last render, before its flush: a note
      // is no state cell, no table and not B1, so B1 still shows what the cells say.
      if (isHoursWrite(c) && c.op !== "getNotes" && c.op !== "setNote") lastHoursWrite = i;
    });
    const release = s.calls.findIndex((c) => c.op === "docLock.release");
    const last = s.calls[lastHoursWrite];
    assert.equal(last.a1, "B1", label + ": the hold's last write is the render");
    assert.ok(
      s.calls.slice(lastHoursWrite, release).some((c) => c.op === "flush"),
      label + ": a flush after it",
    );
  };
  const fresh = server(LOG, { now: NOW });
  watch(fresh);
  fresh.ctx.setupReports();
  check(fresh, "setupReports");
  for (const name of Object.keys(ENTRY)) {
    const s = built();
    watch(s);
    s.o.at = NOW + 60000;
    ENTRY[name](s);
    check(s, name);
  }
  const failing = built();
  watch(failing);
  failing.o.at = NOW + 60000;
  failing.sheet("Hours data").insertRowsAfter(failing.sheet("Hours data").maxRows, 3);
  failing.calls.length = 0;
  FAIL = (c) => c.sheet === "Hours data" && c.op === "deleteRows";
  failing.ctx.refreshHoursNow();
  check(failing, "a throw at the trim");
  assert.match(failing.sheet("Hours").get(1, 2), /stopped part way|failed part way/);
});

test("setupReports keeps Monthly Hours and throws when laying out Hours or writing the table fails", () => {
  const cases = [
    {
      name: "laying out Hours",
      fail: (c) => c.op === "batchUpdate" && c.value > 40,
      q1: "building " + NOW,
      b1: /^Hours is being set up by setupReports since 2026-11-13 9:14 AM; .* The refresh by setupReports at 2026-11-13 9:14 AM failed part way: injected\./,
    },
    {
      name: "writing the table",
      fail: (c) => c.sheet === "Hours data" && c.op === "setValues" && c.a1.startsWith("A2:"),
      q1: "built " + NOW,
      b1: /^The refresh by setupReports at 2026-11-13 9:14 AM failed part way: injected\. The tables may be incomplete/,
    },
  ];
  for (const c of cases) {
    const s = server(LOG, { now: NOW });
    s.ss.insertSheet("Monthly Hours").protect().setDescription("Monthly Hours tab: kiosk");
    s.calls.length = 0;
    FAIL = c.fail;
    assert.throws(
      () => s.ctx.setupReports(),
      /^Error: Hours was not filled \(.*\); Monthly Hours was kept\. Fix that and run setupReports again\.$/,
      c.name,
    );
    assert.ok(s.sheet("Monthly Hours"), c.name);
    const [, m1, n1, , , q1] = cellsOf(s);
    assert.equal(m1, "stopped " + NOW, c.name);
    assert.equal(q1, c.q1, c.name);
    assert.match(n1, new RegExp("^failed-write\\|setupReports\\|" + NOW + "\\|"), c.name);
    assert.match(s.sheet("Hours").get(1, 2), c.b1, c.name);
    checkOneHold(s.calls, c.name);
  }
});

test("setupReports keeps Monthly Hours and throws when the write completes but Hours data reads back off", () => {
  // Each case changes one thing setupReports reads back, at the hold's last flush after M1
  // "complete", before its own flush and read-back. Only a table still marked writing by
  // this run is marked stopped; one that reads "complete" is left as it reads.
  const cases = [
    { name: "Q1 building", off: (data) => data.set(1, 17, "building " + NOW), m1: "complete" },
    {
      name: "Q1 another run",
      off: (data) => data.set(1, 17, "built " + (NOW - 1)),
      m1: "complete",
    },
    {
      name: "M1 still writing",
      off: (data) => data.set(1, 13, "writing " + NOW),
      m1: "stopped " + NOW,
    },
    { name: "L1 another time", off: (data) => data.set(1, 12, String(NOW - 1)), m1: "complete" },
    {
      name: "the last row",
      off: (data) => {
        const last = data.getLastRow();
        for (let col = 1; col <= 11; col++) data.set(last, col, "");
      },
      m1: "complete",
    },
    { name: "the sheet's rows", off: (data) => (data.maxRows += 1), m1: "complete" },
  ];
  for (const c of cases) {
    let changed = false;
    const s = server(LOG, {
      now: NOW,
      onFlush: () => {
        const data = s.sheet("Hours data");
        if (changed || !data || data.get(1, 13) !== "complete") return;
        changed = true;
        c.off(data);
      },
    });
    s.ss.insertSheet("Monthly Hours").protect().setDescription("Monthly Hours tab: kiosk");
    assert.throws(
      () => s.ctx.setupReports(),
      /^Error: Hours was not filled \(.*\); Monthly Hours was kept\. Fix that and run setupReports again\.$/,
      c.name,
    );
    assert.ok(changed, c.name + ": the read-back was changed");
    assert.ok(s.sheet("Monthly Hours"), c.name);
    assert.equal(cellsOf(s)[1], c.m1, c.name);
    checkOneHold(s.calls, c.name);
  }
});

// ---------------------------------------------------------------------------
// The sort boxes' trigger

/** Records each console.log in the calls too, so a test can see when the message went. */
const logInCalls = (s) => {
  const log = s.ctx.console.log;
  s.ctx.console.log = (text) => {
    s.calls.push({ op: "log", value: text });
    return log(text);
  };
};
const sortTriggers = (s) => s.triggers.filter((t) => t.handler === "runHoursSort");

test("setupReports installs the sort trigger once over two runs, after the hold, and logs the finish message after it", () => {
  const s = server(LOG, { now: NOW });
  logInCalls(s);
  s.ctx.setupReports();
  assert.deepEqual(plain(sortTriggers(s)), [
    { uid: "t-made-1", handler: "runHoursSort", eventType: "ON_EDIT", source: "file-1" },
  ]);
  // The daily jobs' trigger is left alone.
  assert.ok(s.triggers.some((t) => t.handler === "runHoursRefresh"));
  const at = (op) => s.calls.findIndex((c) => c.op === op);
  assert.ok(at("docLock.release") > 0);
  assert.ok(at("trigger.create") > at("docLock.release"), "the trigger step is after the hold");
  assert.ok(at("log") > at("trigger.create"), "the message is logged after the trigger step");
  assert.equal(s.calls.filter((c) => c.op === "log").length, 1);
  assert.match(s.logs[0], /^The sort boxes run as staff@example\.org \(trigger installed\)\.$/m);

  s.calls.length = 0;
  s.logs.length = 0;
  s.ctx.setupReports();
  assert.equal(sortTriggers(s).length, 1);
  assert.equal(sortTriggers(s)[0].uid, "t-made-1");
  assert.ok(!s.calls.some((c) => c.op === "trigger.create" || c.op === "trigger.delete"));
  assert.match(
    s.logs[0],
    /^The sort boxes run as staff@example\.org \(trigger already installed\)\.$/m,
  );
});

test("setupReports puts back one on-edit sort trigger in place of two, or of one of the wrong kind", () => {
  for (const extra of [
    [
      { uid: "t-a", handler: "runHoursSort", eventType: "ON_EDIT" },
      { uid: "t-b", handler: "runHoursSort", eventType: "ON_EDIT" },
    ],
    [{ uid: "t-a", handler: "runHoursSort", eventType: "CLOCK" }],
  ]) {
    const s = server(LOG, { now: NOW, triggers: extra });
    s.ctx.setupReports();
    const label = JSON.stringify(extra);
    assert.deepEqual(
      s.calls.filter((c) => c.op.startsWith("trigger.")).map((c) => c.op + " " + c.value),
      [...extra.map((t) => "trigger.delete " + t.uid), "trigger.create runHoursSort"],
      label,
    );
    assert.deepEqual(
      plain(sortTriggers(s)).map((t) => t.eventType),
      ["ON_EDIT"],
      label,
    );
    assert.match(s.logs[0], /\(trigger installed\)/, label);
  }
});

test("a trigger that can't be installed is in the finish message, and Hours stands", () => {
  const s = server(LOG, { now: NOW });
  logInCalls(s);
  FAIL = (c) => c.op === "trigger.create";
  s.ctx.setupReports();
  assert.equal(sortTriggers(s).length, 0);
  assert.match(
    s.logs[0],
    /^The sort boxes' trigger couldn't be installed: injected\. Hours is set up, but picking a sort does nothing until setupReports runs again and installs it\.$/m,
  );
  assert.match(s.logs[0], /Hours is filled as of 2026-11-13 9:14 AM\./);
  const [, m1, , , , q1] = cellsOf(s);
  assert.equal(m1, "complete");
  assert.equal(q1, "built " + NOW);
  checkOneHold(s.calls, "setupReports");
});

test("setupReports installs no trigger when Hours isn't filled", () => {
  const s = server(LOG, { now: NOW });
  FAIL = (c) => c.sheet === "Hours data" && c.op === "setValues" && c.a1.startsWith("A2:");
  assert.throws(() => s.ctx.setupReports(), /Hours was not filled/);
  assert.equal(sortTriggers(s).length, 0);
  assert.ok(!s.calls.some((c) => c.op.startsWith("trigger.")));
});

// ---------------------------------------------------------------------------
// Row 7's status cells and row 8's header notes

/** The Hours tab's row 8 notes, A to N, "" where there is none. */
const notesRow = (s) =>
  Array.from({ length: 14 }, (_, i) => s.sheet("Hours").notes.get("8:" + (i + 1)) ?? "");
/** The notes the kiosk puts on row 8 with no staff note anywhere. */
const kioskRow = (s) => {
  const n = plain(s.ctx.hoursHeaderNotes());
  return [
    n.volunteer,
    n.shifts,
    n.hours,
    "",
    n.month,
    n.shifts,
    n.hours,
    n.volunteers,
    n.averageShift,
    "",
    n.shift,
    n.roleType,
    n.activity,
    n.hours,
  ];
};

test("setupReports writes the header notes once, after the table step and before the read-back flush, having read them before the clear", () => {
  const s = server(LOG, { now: NOW });
  s.ctx.setupReports();
  assert.deepEqual(notesRow(s), kioskRow(s));
  const at = (pred, from = 0) => s.calls.findIndex((c, i) => i >= from && pred(c));
  const read = at((c) => c.op === "getNotes");
  const clear = at((c) => c.sheet === "Hours" && c.op === "clear");
  const table = at((c) => c.sheet === "Hours data" && c.op === "setValues" && c.a1 !== "A1:K1");
  const notes = s.calls.flatMap((c, i) => (c.op === "setNote" ? [i] : []));
  assert.ok(read >= 0 && read < clear, "the notes are read before the clear");
  assert.equal(notes.length, 12, "one write per header, none in the gaps");
  assert.ok(notes[0] > table, "after the table step");
  const flush = at((c) => c.op === "flush", notes.at(-1));
  const release = at((c) => c.op === "docLock.release");
  assert.ok(flush > notes.at(-1) && flush < release, "before the read-back flush");
  assert.ok(at((c) => c.op === "deleteSheet" || c.op === "setNote", notes.at(-1) + 1) < 0);
  checkOneHold(s.calls, "setupReports with notes");
  // A second run finds every note in place and writes none.
  s.calls.length = 0;
  s.ctx.setupReports();
  assert.equal(s.calls.filter((c) => c.op === "setNote").length, 0);
  assert.deepEqual(notesRow(s), kioskRow(s));
});

test("setupReports keeps a staff note across two runs whether or not clear() removes notes, and puts back a kiosk note deleted by hand", () => {
  for (const removes of [false, true]) {
    const s = built();
    const hours = s.sheet("Hours");
    hours.clearRemovesNotes = removes;
    const staff = "Staff: checked against the paper sheet in October.";
    const gap = "Staff: this gap is for notes.";
    hours.notes.set("8:2", staff); // B8, over the kiosk's Shifts note
    hours.notes.set("8:4", gap); // D8, a gap
    hours.notes.delete("8:11"); // K8's kiosk note, deleted by hand
    s.ctx.setupReports();
    s.ctx.setupReports();
    const want = kioskRow(s);
    want[1] = staff;
    want[3] = gap;
    assert.deepEqual(notesRow(s), want, "clear removes notes: " + removes);
  }
});

test("a header notes failure is logged and setupReports still finishes, Hours filled", () => {
  for (const [op, said] of [
    ["setNote", /Hours: header notes not written: injected/],
    ["getNotes", /Hours: header notes not (read|written): injected/],
  ]) {
    const s = server(LOG, { now: NOW });
    FAIL = (c) => c.op === op;
    s.ctx.setupReports();
    FAIL = null;
    const text = s.logs.join("\n");
    assert.match(text, said, op);
    assert.match(text, /Hours is filled as of 2026-11-13 9:14 AM\./, op);
    assert.equal(cellsOf(s)[1], "complete", op);
  }
  // A failed early read leaves no before: the notes are still written from what is there.
  const s = server(LOG, { now: NOW });
  let reads = 0;
  FAIL = (c) => c.op === "getNotes" && ++reads === 1;
  s.ctx.setupReports();
  FAIL = null;
  assert.match(s.logs.join("\n"), /Hours: header notes not read: injected/);
  assert.deepEqual(notesRow(s), kioskRow(s));
});

test("setupReports leaves the status cells blank and merges only the month box in row 7", () => {
  const s = built();
  const hours = s.sheet("Hours");
  const tables = plain(s.ctx.hoursSortChoices());
  // Text typed into a status cell, and a sort text left by a run that never finished.
  hours.getRange("B7").setValue("typed by staff");
  hours.getRange("H7").setValue(s.ctx.hoursSortStatusText());
  hours.getRange("L7").setValue(s.ctx.hoursSortFailedText());
  s.ctx.setupReports();
  assert.deepEqual(
    tables.map((t) => hours.getRange(t.status).getValue()),
    ["", "", ""],
  );
  assert.ok(
    tables.every((t) =>
      s.calls.some((c) => c.op === "setValue" && c.a1 === t.status && c.value === ""),
    ),
  );
  assert.deepEqual(
    hours.merges.filter((m) => m.startRowIndex === 6),
    [
      {
        sheetId: hours.sheetId,
        startRowIndex: 6,
        endRowIndex: 7,
        startColumnIndex: 4,
        endColumnIndex: 7,
      },
    ],
  );
  // The boxes still hold their choices.
  assert.deepEqual(
    tables.map((t) => hours.getRange(t.cell).getValue()),
    tables.map((t) => t.start),
  );
});
