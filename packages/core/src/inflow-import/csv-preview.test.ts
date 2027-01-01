import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { CsvImportRequestSchema, CsvUploadUrlRequestSchema } from "@wb/types";
import { checkCsvFile, STORAGE_UPLOAD_HINT, uploadFailureText, CSV_MAX_BYTES, csvImportRequest, csvUploadRequest, detectDelimiter, HEAD_BYTES, parseCsvHead, PREVIEW_ROWS } from "./csv-preview.ts";

describe("[builder-ui] csv preview parsing", () => {
  test("a UTF-8 BOM and CRLF line ends: the header has no BOM and rows have no CR", () => {
    const r = parseCsvHead("﻿name,amount\r\nAcme,10\r\nGlobex,20\r\nInitech,30\r\n");
    assert.deepEqual(r.headers, ["name", "amount"]);
    assert.deepEqual(r.rows, [
      ["Acme", "10"],
      ["Globex", "20"],
      ["Initech", "30"],
    ]);
    assert.equal(r.delimiter, ",");
    assert.equal(r.truncated, false);
  });

  test("quoted fields keep commas, doubled quotes and embedded newlines (LF and CRLF)", () => {
    const r = parseCsvHead('name,note\r\n"Acme, Inc.","said ""hi"""\r\n"Two\r\nlines","a\nb"\r\n');
    assert.deepEqual(r.rows, [
      ["Acme, Inc.", 'said "hi"'],
      ["Two\r\nlines", "a\nb"],
    ]);
  });

  test("an empty trailing line and blank lines in between are not rows", () => {
    const r = parseCsvHead("a,b\n1,2\n\n3,4\n\n");
    assert.deepEqual(r.rows, [
      ["1", "2"],
      ["3", "4"],
    ]);
  });

  test("a lone CR is a line end too", () => assert.deepEqual(parseCsvHead("a,b\r1,2\r3,4").rows, [["1", "2"], ["3", "4"]]));

  test("reads at most 20 data rows and says there are more", () => {
    const text = ["h", ...Array.from({ length: 50 }, (_, i) => String(i))].join("\n");
    const r = parseCsvHead(text);
    assert.equal(PREVIEW_ROWS, 20);
    assert.equal(r.rows.length, 20);
    assert.equal(r.truncated, true);
    assert.equal(r.rows[19]![0], "19");
  });

  test("a slice cut in the middle of a record drops that record and is flagged as a slice", () => {
    const r = parseCsvHead("a,b\n1,2\n3,4\n5,", { sliced: true });
    assert.deepEqual(r.rows, [
      ["1", "2"],
      ["3", "4"],
    ]);
    assert.equal(r.truncated, true);
  });

  test("a whole small file whose last record has no line end keeps it", () => {
    assert.deepEqual(parseCsvHead("a,b\n1,2\n3,4").rows, [["1", "2"], ["3", "4"]]);
  });

  test("an unterminated quote does not swallow the preview: the open record is dropped and reported", () => {
    const r = parseCsvHead('a,b\n1,2\n3,"oops\n4,5\n');
    assert.deepEqual(r.rows, [["1", "2"]]);
    assert.ok(r.warnings.some((w) => /quote/i.test(w)));
  });

  test("the delimiter is detected from the header: semicolon, tab, pipe, comma on a tie", () => {
    assert.equal(detectDelimiter("a;b;c"), ";");
    assert.equal(detectDelimiter("a\tb\tc"), "\t");
    assert.equal(detectDelimiter("a|b|c"), "|");
    assert.equal(detectDelimiter("a,b;c"), ",");
    assert.equal(detectDelimiter('"a;b",c,d'), ",");
    assert.equal(detectDelimiter(""), ",");
    assert.equal(parseCsvHead("a;b\n1;2\n").delimiter, ";");
  });

  test("an explicit delimiter overrides detection", () => assert.deepEqual(parseCsvHead("a;b,c\n1;2,3\n", { delimiter: "," }).headers, ["a;b", "c"]));

  test("headers are trimmed, blanks become column_<n> and duplicates get a suffix, like the server", () => {
    assert.deepEqual(parseCsvHead(" a , ,a,a\n1,2,3,4\n").headers, ["a", "column_2", "a_2", "a_3"]);
  });

  test("without a header row the columns are column_1..n and the first row is data", () => {
    const r = parseCsvHead("1,2\n3,4\n", { hasHeader: false });
    assert.deepEqual(r.headers, ["column_1", "column_2"]);
    assert.equal(r.rows.length, 2);
  });

  test("a row with a different field count is flagged, never padded or cut", () => {
    const r = parseCsvHead("a,b\n1,2,3\n4\n5,6\n");
    assert.deepEqual(r.rows, [["1", "2", "3"], ["4"], ["5", "6"]]);
    assert.deepEqual(r.badRows, [0, 1]);
  });

  test("an empty file has no headers and no rows", () => {
    for (const t of ["", "﻿", "\r\n\r\n"]) {
      const r = parseCsvHead(t);
      assert.deepEqual([r.headers, r.rows], [[], []], JSON.stringify(t));
    }
  });

  test("the head read is 256 KiB", () => assert.equal(HEAD_BYTES, 256 * 1024));
});

describe("[builder-ui] csv file checks and requests", () => {
  const ok = { name: "vendors.csv", size: 1000, type: "text/csv" };
  test("a normal csv passes", () => assert.deepEqual(checkCsvFile(ok), { ok: true }));
  test("browsers report csv as several types, or none: accept by extension too", () => {
    for (const type of ["", "text/csv", "application/vnd.ms-excel", "text/plain", "application/csv"]) assert.equal(checkCsvFile({ ...ok, type }).ok, true, type);
    for (const name of ["a.CSV", "a.tsv", "a.txt"]) assert.equal(checkCsvFile({ ...ok, name, type: "" }).ok, true, name);
  });
  test("the extension alone decides: odd or missing MIME types never block", () => {
    for (const type of ["application/octet-stream", "text/x-csv", "application/x-csv", "text/comma-separated-values", "image/png"]) assert.equal(checkCsvFile({ ...ok, type }).ok, true, type);
  });
  test("other types are refused with a reason", () => {
    const r = checkCsvFile({ name: "photo.png", size: 10, type: "text/csv" });
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /csv/i);
    assert.equal(checkCsvFile({ name: "data.xlsx", size: 10, type: "" }).ok, false);
  });
  test("an empty file is refused", () => assert.equal(checkCsvFile({ ...ok, size: 0 }).ok, false));
  test("over 512 MiB is refused up front (the server enforces it too)", () => {
    assert.equal(CSV_MAX_BYTES, 512 * 1024 * 1024);
    assert.equal(checkCsvFile({ ...ok, size: CSV_MAX_BYTES }).ok, true);
    const r = checkCsvFile({ ...ok, size: CSV_MAX_BYTES + 1 });
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /512 MiB/);
  });

  test("the upload-url and import bodies satisfy the frozen schemas", () => {
    assert.equal(CsvUploadUrlRequestSchema.safeParse(csvUploadRequest("sync-1", { name: "vendors.csv", size: 12 })).success, true);
    assert.equal(CsvImportRequestSchema.safeParse(csvImportRequest("ws/sync/uuid-vendors.csv", { delimiter: ";", hasHeader: false })).success, true);
    assert.equal(CsvImportRequestSchema.safeParse(csvImportRequest("p", {})).success, true);
  });
  test("the import body carries only what was chosen", () => {
    assert.deepEqual(csvImportRequest("p", {}), { path: "p" });
    assert.deepEqual(csvImportRequest("p", { dryRun: true }), { path: "p", dryRun: true }, "Check file asks for a dry run");
    assert.equal(CsvImportRequestSchema.safeParse(csvImportRequest("p", { dryRun: true, hasHeader: true })).success, true);
    assert.deepEqual(csvImportRequest("p", { delimiter: "\t", hasHeader: true }), { path: "p", delimiter: "\t", hasHeader: true });
  });
  test("the upload request never puts anything but the name and size of the file in the body", () => {
    assert.deepEqual(Object.keys(csvUploadRequest("s", { name: "a.csv", size: 1 })).sort(), ["name", "size", "syncId"]);
  });
});

describe("[builder-ui] csv upload failure text", () => {
  const f = (e: unknown) => uploadFailureText(e, 3 * 1024 * 1024);
  test("reads a numeric status from statusCode or status, as number or string", () => {
    assert.match(f({ statusCode: "413" }), /larger than the storage limit/);
    assert.match(f({ status: 413 }), /larger than the storage limit/);
    assert.match(f({ statusCode: undefined, status: "403" }), /expired or was refused/);
    assert.match(f({ statusCode: 401 }), /expired or was refused/);
    assert.match(f({ status: 400 }), /larger than the storage limit/);
    assert.match(f({ statusCode: "400" }), /larger than the storage limit/);
    assert.match(f({ statusCode: "abc", status: 413 }), /larger than the storage limit/);
  });
  test("anything else is a generic message that never quotes the error, and always names the size", () => {
    const t = f({ message: "https://x/sign?token=SECRET", statusCode: 500 });
    assert.doesNotMatch(t, /SECRET|https/);
    assert.match(t, /did not finish/);
    assert.match(f(null), /3\.0 MiB/);
    assert.match(f({ status: 413 }), /3\.0 MiB/);
  });
  test("the hint warns about the storage cap", () => assert.match(STORAGE_UPLOAD_HINT, /50 MiB/));
});
