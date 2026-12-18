// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package files

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// FINISH.md P0-166. THE GO XLSX EXTRACTOR, PROVED AGAINST REAL WORKBOOKS.
//
// The desktop preview for .xlsx moved off `xlsx@0.18.5` (CVE-2023-30533,
// CVE-2024-22363, no fixed release) and onto this extractor. That swap is only
// safe if this path actually WORKS, and "the function exists and is wired to
// the MIME type" is not that. It existed before this change and still returned
// sheet 1 of a three-sheet workbook as though it were the workbook.
//
// So every case here is a workbook built byte by byte in this file: no
// fixtures on disk, no Python, no network. The XML is the shape openpyxl and
// Excel actually emit -- it was diffed against both while this was written.
// ---------------------------------------------------------------------------

const xlsxMIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

// writeXLSX builds a workbook zip from raw parts and returns its path.
func writeXLSX(t *testing.T, name string, parts map[string]string) string {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for n, body := range parts {
		w, err := zw.Create(n)
		if err != nil {
			t.Fatalf("zip create %s: %v", n, err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatalf("zip write %s: %v", n, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	p := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(p, buf.Bytes(), 0o600); err != nil {
		t.Fatalf("write %s: %v", p, err)
	}
	return p
}

// workbookPart renders xl/workbook.xml for the given tab-ordered (name, rId) pairs.
func workbookPart(sheets [][2]string, extraPr string) string {
	var sb strings.Builder
	sb.WriteString(`<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">`)
	sb.WriteString(`<workbookPr ` + extraPr + `/><sheets>`)
	for i, s := range sheets {
		sb.WriteString(`<sheet name="` + s[0] + `" sheetId="` + itoa(i+1) + `" r:id="` + s[1] + `"/>`)
	}
	sb.WriteString(`</sheets></workbook>`)
	return sb.String()
}

// relsPart renders xl/_rels/workbook.xml.rels mapping rId -> worksheet target.
func relsPart(rels [][2]string) string {
	var sb strings.Builder
	sb.WriteString(`<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`)
	for _, r := range rels {
		sb.WriteString(`<Relationship Id="` + r[0] + `" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="` + r[1] + `"/>`)
	}
	sb.WriteString(`</Relationships>`)
	return sb.String()
}

func sheetPart(inner string) string {
	return `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
		inner + `</sheetData></worksheet>`
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}

// ---------------------------------------------------------------------------

// THE CASE THE OLD IMPLEMENTATION GOT WRONG. It read xl/worksheets/sheet1.xml
// and nothing else, so sheets 2 and 3 did not exist as far as the product was
// concerned -- and the panel captioned the result "Sheet 1" whatever it was.
func TestExtractXLSX_ReadsEverySheetInTabOrder(t *testing.T) {
	p := writeXLSX(t, "multi.xlsx", map[string]string{
		"xl/workbook.xml": workbookPart([][2]string{
			{"Q1", "rId1"}, {"Q2", "rId2"}, {"Notes", "rId3"},
		}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{
			{"rId1", "worksheets/sheet1.xml"},
			{"rId2", "worksheets/sheet2.xml"},
			{"rId3", "worksheets/sheet3.xml"},
		}),
		"xl/worksheets/sheet1.xml": sheetPart(`<row r="1"><c r="A1" t="inlineStr"><is><t>Jan</t></is></c><c r="B1"><v>100</v></c></row>`),
		"xl/worksheets/sheet2.xml": sheetPart(`<row r="1"><c r="A1" t="inlineStr"><is><t>Apr</t></is></c><c r="B1"><v>400</v></c></row>`),
		"xl/worksheets/sheet3.xml": sheetPart(`<row r="1"><c r="A1" t="inlineStr"><is><t>ONLY-ON-SHEET-THREE</t></is></c></row>`),
	})

	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("ExtractText: %v", err)
	}
	for _, want := range []string{
		"--- Sheet: Q1 ---",
		"--- Sheet: Q2 ---",
		"--- Sheet: Notes ---",
		"Jan\t100",
		"Apr\t400",
		"ONLY-ON-SHEET-THREE",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("extracted text is missing %q\n--- full output ---\n%s", want, got)
		}
	}
	// Order, not just presence: the tabs must come out in tab order.
	iQ1, iQ2, iN := strings.Index(got, "Sheet: Q1"), strings.Index(got, "Sheet: Q2"), strings.Index(got, "Sheet: Notes")
	if !(iQ1 < iQ2 && iQ2 < iN) {
		t.Errorf("sheets are out of tab order: Q1@%d Q2@%d Notes@%d\n%s", iQ1, iQ2, iN, got)
	}
}

// Part names are assigned when a sheet is CREATED and do not move when tabs are
// dragged. So "sheet1.xml" is not "the first sheet", and an extractor that
// assumes it is shows an arbitrary sheet and calls it sheet one.
func TestExtractXLSX_TabOrderIsNotPartNameOrder(t *testing.T) {
	p := writeXLSX(t, "reordered.xlsx", map[string]string{
		"xl/workbook.xml": workbookPart([][2]string{
			{"Last Created", "rId3"}, {"Middle", "rId2"}, {"First Created", "rId1"},
		}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{
			{"rId1", "worksheets/sheet1.xml"},
			{"rId2", "worksheets/sheet2.xml"},
			{"rId3", "worksheets/sheet3.xml"},
		}),
		"xl/worksheets/sheet1.xml": sheetPart(`<row r="1"><c r="A1" t="inlineStr"><is><t>created-first</t></is></c></row>`),
		"xl/worksheets/sheet2.xml": sheetPart(`<row r="1"><c r="A1" t="inlineStr"><is><t>created-second</t></is></c></row>`),
		"xl/worksheets/sheet3.xml": sheetPart(`<row r="1"><c r="A1" t="inlineStr"><is><t>created-third</t></is></c></row>`),
	})

	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("ExtractText: %v", err)
	}
	first := strings.SplitN(got, "\n", 2)[0]
	if first != "--- Sheet: Last Created ---" {
		t.Errorf("first block is %q, want the leftmost TAB, not sheet1.xml\n%s", first, got)
	}
	if strings.Index(got, "created-third") > strings.Index(got, "created-first") {
		t.Errorf("output followed part-name order, not tab order:\n%s", got)
	}
}

// Package-absolute relationship targets ("/xl/worksheets/sheet1.xml") are what
// openpyxl writes; Excel writes them relative. Both are legal and both appear
// in files users upload.
func TestExtractXLSX_AbsoluteRelationshipTargets(t *testing.T) {
	p := writeXLSX(t, "abs.xlsx", map[string]string{
		"xl/workbook.xml":            workbookPart([][2]string{{"Only", "rId1"}}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{{"rId1", "/xl/worksheets/sheet1.xml"}}),
		"xl/worksheets/sheet1.xml":   sheetPart(`<row r="1"><c r="A1" t="inlineStr"><is><t>absolute-target</t></is></c></row>`),
	})
	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("ExtractText: %v", err)
	}
	if !strings.Contains(got, "absolute-target") {
		t.Errorf("absolute rels Target did not resolve:\n%s", got)
	}
}

// A cell's column is data. A1 and C1 filled with B1 empty is not the same
// spreadsheet as A1 and B1 filled, and the old extractor emitted the latter.
func TestExtractXLSX_PreservesEmptyCellsAndRows(t *testing.T) {
	p := writeXLSX(t, "sparse.xlsx", map[string]string{
		"xl/workbook.xml":            workbookPart([][2]string{{"Sparse", "rId1"}}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{{"rId1", "worksheets/sheet1.xml"}}),
		"xl/worksheets/sheet1.xml": sheetPart(
			`<row r="1"><c r="A1" t="inlineStr"><is><t>A1val</t></is></c><c r="C1" t="inlineStr"><is><t>C1val</t></is></c></row>` +
				`<row r="3"><c r="A3" t="inlineStr"><is><t>A3val</t></is></c></row>`),
	})
	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("ExtractText: %v", err)
	}
	want := "--- Sheet: Sparse ---\nA1val\t\tC1val\n\nA3val\n"
	if got != want {
		t.Errorf("grid geometry lost\n got %q\nwant %q", got, want)
	}
}

// An empty spreadsheet is a valid spreadsheet. The old code returned an error
// for one, and fileapi turns an extraction error into HTTP 500 -- so a blank
// workbook previewed as a server fault.
func TestExtractXLSX_EmptyWorkbookIsNotAnError(t *testing.T) {
	p := writeXLSX(t, "empty.xlsx", map[string]string{
		"xl/workbook.xml":            workbookPart([][2]string{{"Blank", "rId1"}}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{{"rId1", "worksheets/sheet1.xml"}}),
		"xl/worksheets/sheet1.xml":   sheetPart(``),
	})
	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("empty workbook reported as an error: %v", err)
	}
	if got != "--- Sheet: Blank ---\n" {
		t.Errorf("empty workbook should still name its sheet, got %q", got)
	}
}

func TestExtractXLSX_SharedStringsAndTypes(t *testing.T) {
	p := writeXLSX(t, "types.xlsx", map[string]string{
		"xl/workbook.xml":            workbookPart([][2]string{{"Types", "rId1"}}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{{"rId1", "worksheets/sheet1.xml"}}),
		"xl/sharedStrings.xml": `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
			`<si><t>Header</t></si><si><t>Shared Two</t></si>` +
			// A phonetic run Excel does not display. Without the rPh guard this
			// string comes out as "KanjiFURIGANA".
			`<si><t>Kanji</t><rPh sb="0" eb="1"><t>FURIGANA</t></rPh></si></sst>`,
		"xl/worksheets/sheet1.xml": sheetPart(
			`<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>` +
				`<row r="2"><c r="A2" t="b"><v>1</v></c><c r="B2" t="b"><v>0</v></c><c r="C2" t="e"><v>#DIV/0!</v></c></row>` +
				`<row r="3"><c r="A3"><v>1234.5</v></c><c r="B3" t="str"><f>CONCAT(1,2)</f><v>12</v></c></row>`),
	})
	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("ExtractText: %v", err)
	}
	want := "--- Sheet: Types ---\nHeader\tShared Two\tKanji\nTRUE\tFALSE\t#DIV/0!\n1234.5\t12\n"
	if got != want {
		t.Errorf("\n got %q\nwant %q", got, want)
	}
	// The formula TEXT must not leak into the cell -- only its cached result.
	if strings.Contains(got, "CONCAT") {
		t.Errorf("formula source text leaked into the grid:\n%s", got)
	}
}

// Excel stores 2025-01-01 as the number 45658. Only xl/styles.xml says it is a
// date, so an extractor that ignores styles shows users a five-digit integer
// where their spreadsheet shows a date.
func TestExtractXLSX_DatesUseTheCellStyle(t *testing.T) {
	styles := `<?xml version="1.0"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
		`<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\-mm\-dd\ hh:mm:ss"/></numFmts>` +
		`<cellXfs count="5">` +
		`<xf numFmtId="0"/>` + // 0: general -> stays a number
		`<xf numFmtId="14"/>` + // 1: built-in short date
		`<xf numFmtId="164"/>` + // 2: custom date+time
		`<xf numFmtId="21"/>` + // 3: built-in time
		`<xf numFmtId="2"/>` + // 4: "0.00" -> NOT a date
		`</cellXfs></styleSheet>`

	p := writeXLSX(t, "dates.xlsx", map[string]string{
		"xl/workbook.xml":            workbookPart([][2]string{{"Dates", "rId1"}}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{{"rId1", "worksheets/sheet1.xml"}}),
		"xl/styles.xml":              styles,
		"xl/worksheets/sheet1.xml": sheetPart(
			`<row r="1"><c r="A1" s="0"><v>45658</v></c><c r="B1" s="1"><v>45658</v></c></row>` +
				`<row r="2"><c r="A2" s="2"><v>45358.604340277779</v></c><c r="B2" s="3"><v>0.37847222222222221</v></c></row>` +
				// Serial 1 is 1900-01-01, and serial 61 is 1900-03-01: Excel's
				// phantom 1900-02-29 sits between them.
				`<row r="3"><c r="A3" s="1"><v>1</v></c><c r="B3" s="1"><v>61</v></c></row>` +
				`<row r="4"><c r="A4" s="4"><v>45658</v></c></row>`),
	})
	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("ExtractText: %v", err)
	}
	want := "--- Sheet: Dates ---\n" +
		"45658\t2025-01-01\n" +
		"2024-03-07 14:30:15\t09:05:00\n" +
		"1900-01-01\t1900-03-01\n" +
		"45658\n"
	if got != want {
		t.Errorf("\n got %q\nwant %q", got, want)
	}
}

func TestExtractXLSX_Date1904Workbook(t *testing.T) {
	p := writeXLSX(t, "d1904.xlsx", map[string]string{
		"xl/workbook.xml":            workbookPart([][2]string{{"Mac", "rId1"}}, `date1904="1"`),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{{"rId1", "worksheets/sheet1.xml"}}),
		"xl/styles.xml": `<?xml version="1.0"?><styleSheet><cellXfs count="1"><xf numFmtId="14"/></cellXfs></styleSheet>`,
		"xl/worksheets/sheet1.xml": sheetPart(`<row r="1"><c r="A1" s="0"><v>0</v></c></row>`),
	})
	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("ExtractText: %v", err)
	}
	if !strings.Contains(got, "1904-01-01") {
		t.Errorf("1904 date system ignored, got %q", got)
	}
}

// encoding/xml does not resolve external entities, which is the property that
// makes running this parser over uploads safe at all. Pinned, because it is a
// property of the library and a future swap to a "more capable" XML reader
// would be an XXE the moment it landed.
func TestExtractXLSX_ExternalEntityIsNotResolved(t *testing.T) {
	secret := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(secret, []byte("TOP-SECRET-CANARY"), 0o600); err != nil {
		t.Fatal(err)
	}
	uri := "file:///" + strings.ReplaceAll(secret, string(os.PathSeparator), "/")

	p := writeXLSX(t, "xxe.xlsx", map[string]string{
		"xl/workbook.xml":            workbookPart([][2]string{{"Evil", "rId1"}}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{{"rId1", "worksheets/sheet1.xml"}}),
		"xl/worksheets/sheet1.xml": `<?xml version="1.0"?><!DOCTYPE w [<!ENTITY xxe SYSTEM "` + uri + `">]>` +
			`<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>&xxe;</t></is></c></row></sheetData></worksheet>`,
	})
	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		// An error is an acceptable outcome. Disclosure is not.
		return
	}
	if strings.Contains(got, "TOP-SECRET-CANARY") {
		t.Fatalf("XXE: local file contents reached the extracted text:\n%s", got)
	}
	// And it must not pass the failure off as an empty sheet.
	if !strings.Contains(got, "[sheet truncated") && !strings.Contains(got, "[sheet could not be read") {
		t.Errorf("a sheet that failed to parse was reported as if it were fine:\n%q", got)
	}
}

func TestExtractXLSX_RejectsNonZipAndTruncated(t *testing.T) {
	dir := t.TempDir()
	notZip := filepath.Join(dir, "notazip.xlsx")
	if err := os.WriteFile(notZip, bytes.Repeat([]byte("not a zip\n"), 50), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ExtractText(notZip, xlsxMIME); err == nil {
		t.Error("a non-zip .xlsx extracted without error")
	}

	full := writeXLSX(t, "full.xlsx", map[string]string{
		"xl/workbook.xml":            workbookPart([][2]string{{"S", "rId1"}}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{{"rId1", "worksheets/sheet1.xml"}}),
		"xl/worksheets/sheet1.xml":   sheetPart(`<row r="1"><c r="A1" t="inlineStr"><is><t>x</t></is></c></row>`),
	})
	raw, err := os.ReadFile(full)
	if err != nil {
		t.Fatal(err)
	}
	trunc := filepath.Join(dir, "truncated.xlsx")
	if err := os.WriteFile(trunc, raw[:len(raw)/2], 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := ExtractText(trunc, xlsxMIME); err == nil {
		t.Error("a truncated .xlsx extracted without error")
	}
}

// A sheet whose XML stops mid-element must yield what parsed AND say it stopped.
// Silence here is the defect class this whole item is about.
func TestExtractXLSX_PartialSheetSaysSo(t *testing.T) {
	p := writeXLSX(t, "half.xlsx", map[string]string{
		"xl/workbook.xml":            workbookPart([][2]string{{"Half", "rId1"}}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{{"rId1", "worksheets/sheet1.xml"}}),
		"xl/worksheets/sheet1.xml": `<?xml version="1.0"?><worksheet><sheetData>` +
			`<row r="1"><c r="A1" t="inlineStr"><is><t>good row</t></is></c></row>` +
			`<row r="2"><c r="A2" t="inlineStr"><is><t>cut off here`,
	})
	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("ExtractText: %v", err)
	}
	if !strings.Contains(got, "good row") {
		t.Errorf("the rows that did parse were thrown away:\n%s", got)
	}
	if !strings.Contains(got, "[sheet truncated") {
		t.Errorf("a partial read was reported as a complete one:\n%s", got)
	}
}

// Workbook index unreadable: fall back to part order, and do NOT invent tab
// names this path cannot know.
func TestExtractXLSX_FallsBackWhenWorkbookIndexIsMissing(t *testing.T) {
	p := writeXLSX(t, "noindex.xlsx", map[string]string{
		"xl/worksheets/sheet1.xml": sheetPart(`<row r="1"><c r="A1" t="inlineStr"><is><t>one</t></is></c></row>`),
		"xl/worksheets/sheet2.xml": sheetPart(`<row r="1"><c r="A1" t="inlineStr"><is><t>two</t></is></c></row>`),
	})
	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("ExtractText: %v", err)
	}
	for _, want := range []string{"--- Sheet: Sheet 1 ---", "one", "--- Sheet: Sheet 2 ---", "two"} {
		if !strings.Contains(got, want) {
			t.Errorf("fallback lost %q:\n%s", want, got)
		}
	}
}

// A worksheet can legally declare a cell at XFD1048576. Padding to it is what
// makes the grid faithful; padding to it WITHOUT A BOUND is a memory bomb in a
// file upload path.
func TestExtractXLSX_PaddingIsBounded(t *testing.T) {
	p := writeXLSX(t, "bomb.xlsx", map[string]string{
		"xl/workbook.xml":            workbookPart([][2]string{{"Bomb", "rId1"}}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{{"rId1", "worksheets/sheet1.xml"}}),
		"xl/worksheets/sheet1.xml": sheetPart(
			`<row r="1"><c r="A1" t="inlineStr"><is><t>top</t></is></c><c r="XFD1" t="inlineStr"><is><t>far-right</t></is></c></row>` +
				`<row r="1048576"><c r="A1048576" t="inlineStr"><is><t>bottom</t></is></c></row>`),
	})
	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("ExtractText: %v", err)
	}
	if len(got) > 8000 {
		t.Errorf("unbounded padding: %d bytes from a 2-cell sheet", len(got))
	}
	for _, want := range []string{"top", "far-right", "bottom"} {
		if !strings.Contains(got, want) {
			t.Errorf("bounding dropped real content %q:\n%q", want, got)
		}
	}
}

// A cell may contain a newline (Excel wraps text in place). Emitting it raw
// turns one row into two and every column after it shifts.
func TestExtractXLSX_NewlineInsideACellDoesNotCreateARow(t *testing.T) {
	p := writeXLSX(t, "wrap.xlsx", map[string]string{
		"xl/workbook.xml":            workbookPart([][2]string{{"Wrap", "rId1"}}, ""),
		"xl/_rels/workbook.xml.rels": relsPart([][2]string{{"rId1", "worksheets/sheet1.xml"}}),
		"xl/worksheets/sheet1.xml": sheetPart(
			`<row r="1"><c r="A1" t="inlineStr"><is><t>line1` + "\n" + `line2</t></is></c><c r="B1" t="inlineStr"><is><t>after</t></is></c></row>`),
	})
	got, err := ExtractText(p, xlsxMIME)
	if err != nil {
		t.Fatalf("ExtractText: %v", err)
	}
	want := "--- Sheet: Wrap ---\nline1 line2\tafter\n"
	if got != want {
		t.Errorf("\n got %q\nwant %q", got, want)
	}
}

// The renderer parses this literal. Pinned on both sides so a rename here shows
// up as a failing test rather than as a preview that renders one grey box.
func TestExtractXLSX_SheetMarkerLiteralIsStable(t *testing.T) {
	if got := xlsxSheetMarker("Budget"); got != "--- Sheet: Budget ---" {
		t.Fatalf("sheet marker changed: %q\n"+
			"apps/desktop/src/features/chat/components/content-panel-file.tsx parses this\n"+
			"exact shape (SHEET_MARKER). Change both or neither.", got)
	}
}

func TestHasExtractor_CoversXLSX(t *testing.T) {
	if !HasExtractor(xlsxMIME) {
		t.Fatal("the xlsx MIME type lost its extractor; the desktop preview depends on it")
	}
}
