// This brand's sample people: sample-data/volunteer-profiles-sample.csv, the separate
// Profiles file's 22-column header with invented rows, and apps-script/SampleData.js, which
// starts with that header and those rows and adds the cases a new sheet meets first.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import vm from "node:vm";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const plain = (x) => JSON.parse(JSON.stringify(x));
const L = {};
vm.runInNewContext(
  read("apps-script/Brand.js") +
    "\n" +
    read("apps-script/Logic.js") +
    "\n" +
    read("apps-script/SampleData.js"),
  L,
);
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const idOf = (token) => sha256(token.trim()).slice(0, 16);
const TODAY = "2026-11-12";

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const csv = parseCsv(read("sample-data/volunteer-profiles-sample.csv"));
const HEADER = csv[0];
const parse = (rows) => plain(L.parseProfiles(HEADER, rows, sha256));

test("the sample CSV header has 22 columns with embedded newlines", () => {
  assert.equal(HEADER.length, 22);
  assert.ok(HEADER[0].includes("\n"));
  const { volunteers, problems } = parse(csv.slice(1));
  assert.equal(volunteers.length, 12);
  assert.deepEqual(problems, []);
  const maria = volunteers[0];
  assert.deepEqual(maria, {
    id: idOf("sample-token-01"),
    firstName: "Maria",
    lastName: "Alvarez",
    phoneLast4: "0101",
    startDate: "2026-02-15",
    needsPhoneCheck: false,
    token: "sample-token-01",
    row: 2,
  });
  // Kate Sullivan and Kate Sullivan-Price are different names.
  assert.ok(volunteers.every((v) => !v.needsPhoneCheck));
});

test("SampleData.js starts with the CSV header and its people", () => {
  const rows = plain(L.sampleProfileRows_());
  assert.deepEqual(rows[0], HEADER);
  assert.deepEqual(rows.slice(1, csv.length), csv.slice(1));
  assert.ok(rows.every((r) => r.length === 22));
  const { volunteers, problems } = parse(rows.slice(1));
  const alvarez = volunteers.filter((v) => v.lastName === "Alvarez");
  assert.equal(alvarez.length, 2);
  assert.ok(alvarez.every((v) => v.needsPhoneCheck));
  assert.notEqual(alvarez[0].phoneLast4, alvarez[1].phoneLast4);
  // rows[k] is sheet row k + 1, the header being row 1.
  const anaRow = rows.findIndex((r) => r[0] === "Ana") + 1;
  assert.deepEqual(
    problems.map((p) => p.text),
    ["row " + anaRow + ": Ana Ruiz has no User Token"],
  );
  const starts = volunteers.map((v) => v.startDate);
  assert.ok(starts.some((d) => d < TODAY));
  assert.ok(starts.some((d) => d > TODAY));
  assert.ok(volunteers.some((v) => v.firstName === "Ivy" && v.phoneLast4 === "0117"));
});
