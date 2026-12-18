// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package files

import (
	"archive/zip"
	"encoding/xml"
	"fmt"
	"io"
	"math"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ledongthuc/pdf"
)

// TEXT EXTRACTION FROM BINARY FILE FORMATS

// extractor is a function that extracts plain text from a file on disk.
type extractor func(diskPath string) (string, error)

// extractors maps MIME types to their text extraction functions.
var extractors = map[string]extractor{
	"application/pdf": extractPDF,
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document":   extractDOCX,
	"application/vnd.openxmlformats-officedocument.presentationml.presentation": extractPPTX,
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":         extractXLSX,
}

// HasExtractor returns true if text extraction is available for the given MIME type.
func HasExtractor(mimeType string) bool {
	_, ok := extractors[mimeType]
	return ok
}

// ExtractText extracts plain text from a file at diskPath based on its MIME type.
// Returns an error if no extractor is available or if extraction fails.
func ExtractText(diskPath, mimeType string) (string, error) {
	fn, ok := extractors[mimeType]
	if !ok {
		return "", fmt.Errorf("no extractor for MIME type %s", mimeType)
	}
	return fn(diskPath)
}

// PDF EXTRACTION

func extractPDF(diskPath string) (string, error) {
	f, r, err := pdf.Open(diskPath)
	if err != nil {
		return "", fmt.Errorf("open PDF: %w", err)
	}
	defer f.Close()

	var sb strings.Builder
	numPages := r.NumPage()
	for i := 1; i <= numPages; i++ {
		page := r.Page(i)
		if page.V.IsNull() {
			continue
		}
		text, err := page.GetPlainText(nil)
		if err != nil {
			continue // skip unreadable pages
		}
		if numPages > 1 {
			fmt.Fprintf(&sb, "--- Page %d ---\n", i)
		}
		sb.WriteString(text)
		if i < numPages {
			sb.WriteString("\n")
		}
	}
	return sb.String(), nil
}

// DOCX EXTRACTION

func extractDOCX(diskPath string) (string, error) {
	zr, err := zip.OpenReader(diskPath)
	if err != nil {
		return "", fmt.Errorf("open DOCX: %w", err)
	}
	defer zr.Close()

	for _, f := range zr.File {
		if f.Name == "word/document.xml" {
			rc, err := f.Open()
			if err != nil {
				return "", fmt.Errorf("open document.xml: %w", err)
			}
			defer rc.Close()
			return extractDOCXDocument(rc)
		}
	}
	return "", fmt.Errorf("word/document.xml not found in DOCX")
}

// extractDOCXDocument parses Word XML tracking paragraphs for proper line breaks.
func extractDOCXDocument(r io.Reader) (string, error) {
	decoder := xml.NewDecoder(r)
	var sb strings.Builder
	inParagraph := false

	for {
		tok, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return sb.String(), nil // return what we have
		}

		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "p":
				if sb.Len() > 0 && inParagraph {
					sb.WriteString("\n")
				}
				inParagraph = true
			case "br":
				sb.WriteString("\n")
			case "tab":
				sb.WriteString("\t")
			}
		case xml.CharData:
			sb.Write(t)
		}
	}
	return sb.String(), nil
}

// PPTX EXTRACTION

var slideNameRe = regexp.MustCompile(`^ppt/slides/slide(\d+)\.xml$`)

func extractPPTX(diskPath string) (string, error) {
	zr, err := zip.OpenReader(diskPath)
	if err != nil {
		return "", fmt.Errorf("open PPTX: %w", err)
	}
	defer zr.Close()

	// Collect slide files and sort by number.
	type slideFile struct {
		num  int
		file *zip.File
	}
	var slides []slideFile

	for _, f := range zr.File {
		m := slideNameRe.FindStringSubmatch(f.Name)
		if m != nil {
			n, _ := strconv.Atoi(m[1])
			slides = append(slides, slideFile{num: n, file: f})
		}
	}
	sort.Slice(slides, func(i, j int) bool { return slides[i].num < slides[j].num })

	var sb strings.Builder
	for _, s := range slides {
		rc, err := s.file.Open()
		if err != nil {
			continue
		}
		text, err := extractXMLText(rc, "t")
		rc.Close()
		if err != nil || strings.TrimSpace(text) == "" {
			continue
		}
		fmt.Fprintf(&sb, "--- Slide %d ---\n%s\n\n", s.num, strings.TrimSpace(text))
	}
	return sb.String(), nil
}

// XLSX EXTRACTION
//
// ---------------------------------------------------------------------------
// FINISH.md P0-166. THE SPREADSHEET PREVIEW PARSER MOVED HERE FROM THE RENDERER.
//
// The desktop app used to preview .xlsx by handing the uploaded bytes to
// `xlsx@0.18.5` (SheetJS) inside the Electron RENDERER -- the process that draws
// the UI. That package carries CVE-2023-30533 (prototype pollution reachable
// from parse) and CVE-2024-22363, and npm has no fixed release. So attaching a
// spreadsheet ran a known-vulnerable parser over attacker-controllable input in
// the process that owns the window.
//
// This extractor already existed and already handled the MIME type, so the fix
// was to route the preview through it -- the same way .pptx already was. Go has
// no prototype chain to pollute, archive/zip and encoding/xml are stdlib, and
// encoding/xml does not resolve external entities, so a DOCTYPE with a SYSTEM
// entity in sheet1.xml reads no files (there is a test for exactly that).
//
// WHAT CHANGED BEYOND THE MOVE, AND WHY
//
// The pre-existing implementation worked but told three lies, all of which the
// UI would have repeated as fact:
//
//  1. It read ONLY xl/worksheets/sheet1.xml and returned it as though it were
//     the workbook. A three-sheet book silently previewed as one sheet.
//  2. It assumed sheet1.xml is the first sheet. Part names are assigned at
//     creation and do NOT follow tab order, so in any workbook whose tabs have
//     been reordered in Excel, "sheet1.xml" is simply some sheet.
//  3. It collapsed empty cells, so a row with A1 and C1 filled came out as two
//     adjacent columns. Column identity is the whole point of a grid.
//
// It also reported an EMPTY workbook as an extraction error, which the HTTP
// layer turns into a 500. An empty spreadsheet is a valid spreadsheet.
//
// OUTPUT CONTRACT (consumed by content-panel-file.tsx and by the model)
//
//	--- Sheet: <name> ---
//	<tab-separated row>
//	<tab-separated row>
//
//	--- Sheet: <next name> ---
//
// One block per worksheet, in TAB ORDER, including empty ones -- a sheet that
// exists and is empty is a fact the viewer is entitled to, and rendering a tab
// with "This sheet is empty" is honest where showing nothing is not. The marker
// mirrors the "--- Slide N ---" convention extractPPTX already emits.
// ---------------------------------------------------------------------------

// xlsxSheetMarker formats the per-sheet delimiter in the extracted text.
// content-panel-file.tsx parses this exact shape; changing it breaks the
// spreadsheet preview, so there is a test pinning the literal.
func xlsxSheetMarker(name string) string { return "--- Sheet: " + name + " ---" }

const (
	// Ceiling on generated text. ExtractText is called on user uploads, and a
	// worksheet can legally declare a row at r="1048576" and a column at XFD.
	// Padding to those positions is what a grid MEANS, so the padding is not
	// removed -- it is bounded, here and by the two caps below.
	maxXLSXTextBytes = 4 << 20

	// Bounds on how far gap-filling will pad. Beyond these the geometry is not
	// worth the bytes, and a sheet built to blow memory up stops here.
	maxXLSXColumnPad = 512
	maxXLSXRowPad    = 512

	// Shared-string tables are attacker-sized too.
	maxXLSXSharedStrings = 200000
)

// xlsxWorkbook is the subset of xl/workbook.xml that decides tab order.
type xlsxWorkbook struct {
	WorkbookPr struct {
		Date1904 string `xml:"date1904,attr"`
	} `xml:"workbookPr"`
	Sheets struct {
		Sheet []struct {
			Name string `xml:"name,attr"`
			// r:id. encoding/xml matches an attribute tag without a namespace
			// against the LOCAL name, so this picks up r:id and not sheetId.
			RID string `xml:"id,attr"`
		} `xml:"sheet"`
	} `xml:"sheets"`
}

// xlsxRels is the subset of xl/_rels/workbook.xml.rels that maps r:id to a part.
type xlsxRels struct {
	Relationship []struct {
		ID     string `xml:"Id,attr"`
		Type   string `xml:"Type,attr"`
		Target string `xml:"Target,attr"`
	} `xml:"Relationship"`
}

// xlsxStyles is the subset of xl/styles.xml needed to tell a date from a number.
// Excel stores 2025-01-01 as the number 45658; only the style says it is a date.
type xlsxStyles struct {
	NumFmts struct {
		NumFmt []struct {
			ID   int    `xml:"numFmtId,attr"`
			Code string `xml:"formatCode,attr"`
		} `xml:"numFmt"`
	} `xml:"numFmts"`
	CellXfs struct {
		Xf []struct {
			NumFmtID int `xml:"numFmtId,attr"`
		} `xml:"xf"`
	} `xml:"cellXfs"`
}

// xlsxSheetRef is one worksheet: its tab name and the zip entry holding its cells.
type xlsxSheetRef struct {
	name string
	file *zip.File
}

// dateKind describes what a number format turns a serial into.
type dateKind uint8

const (
	notADate dateKind = iota
	dateOnly
	timeOnly
	dateAndTime
)

func extractXLSX(diskPath string) (string, error) {
	zr, err := zip.OpenReader(diskPath)
	if err != nil {
		return "", fmt.Errorf("open XLSX: %w", err)
	}
	defer zr.Close()

	byName := make(map[string]*zip.File, len(zr.File))
	for _, f := range zr.File {
		byName[path.Clean(f.Name)] = f
	}

	sheets, date1904 := xlsxSheetsInTabOrder(byName)
	if len(sheets) == 0 {
		// No workbook.xml, or a workbook.xml that named no worksheets. Fall
		// back to part-name order rather than returning nothing: a damaged
		// index is not the same as an empty file.
		sheets = xlsxSheetsByPartName(byName)
	}
	if len(sheets) == 0 {
		return "", fmt.Errorf("no worksheets found in XLSX")
	}

	shared := readSharedStrings(byName)
	styles := readXLSXDateStyles(byName)

	var sb strings.Builder
	for i, s := range sheets {
		if i > 0 {
			sb.WriteString("\n")
		}
		sb.WriteString(xlsxSheetMarker(s.name))
		sb.WriteString("\n")
		if sb.Len() >= maxXLSXTextBytes {
			sb.WriteString("... [truncated: workbook too large to extract in full]\n")
			break
		}
		rc, err := s.file.Open()
		if err != nil {
			// Name the sheet that could not be read rather than dropping it.
			// "Could not check" must never render as "empty".
			fmt.Fprintf(&sb, "[sheet could not be read: %v]\n", err)
			continue
		}
		err = writeXLSXSheet(&sb, rc, shared, styles, date1904)
		rc.Close()
		if err != nil {
			fmt.Fprintf(&sb, "[sheet could not be read: %v]\n", err)
		}
	}
	return sb.String(), nil
}

// xlsxSheetsInTabOrder resolves worksheets through xl/workbook.xml and its
// relationship part, which is the only place tab order is recorded. Returns the
// sheets and whether the workbook uses the 1904 date system.
func xlsxSheetsInTabOrder(byName map[string]*zip.File) ([]xlsxSheetRef, bool) {
	wbFile, ok := byName["xl/workbook.xml"]
	if !ok {
		return nil, false
	}
	var wb xlsxWorkbook
	if err := decodeXLSXPart(wbFile, &wb); err != nil {
		return nil, false
	}
	date1904 := wb.WorkbookPr.Date1904 == "1" || strings.EqualFold(wb.WorkbookPr.Date1904, "true")

	targets := map[string]string{}
	if relFile, ok := byName["xl/_rels/workbook.xml.rels"]; ok {
		var rels xlsxRels
		if err := decodeXLSXPart(relFile, &rels); err == nil {
			for _, r := range rels.Relationship {
				if !strings.HasSuffix(r.Type, "/worksheet") {
					// Chartsheets, styles, themes. Not cell data.
					continue
				}
				targets[r.ID] = resolveXLSXTarget(r.Target)
			}
		}
	}

	var out []xlsxSheetRef
	for i, s := range wb.Sheets.Sheet {
		part, ok := targets[s.RID]
		if !ok {
			continue
		}
		f, ok := byName[part]
		if !ok {
			continue
		}
		name := strings.TrimSpace(s.Name)
		if name == "" {
			name = fmt.Sprintf("Sheet %d", i+1)
		}
		out = append(out, xlsxSheetRef{name: name, file: f})
	}
	return out, date1904
}

// resolveXLSXTarget turns a relationship Target into a zip entry name. Excel
// writes "worksheets/sheet1.xml" (relative to xl/); openpyxl writes
// "/xl/worksheets/sheet1.xml" (package-absolute). Both are legal.
func resolveXLSXTarget(target string) string {
	t := strings.TrimSpace(target)
	if t == "" {
		return ""
	}
	if strings.HasPrefix(t, "/") {
		return path.Clean(strings.TrimPrefix(t, "/"))
	}
	return path.Clean("xl/" + t)
}

var xlsxSheetPartRe = regexp.MustCompile(`^xl/worksheets/sheet(\d+)\.xml$`)

// xlsxSheetsByPartName is the fallback when the workbook index is unusable.
// Part-name order is NOT tab order, so the names say "Sheet N" rather than
// claiming a tab name this path cannot know.
func xlsxSheetsByPartName(byName map[string]*zip.File) []xlsxSheetRef {
	type numbered struct {
		n int
		f *zip.File
	}
	var found []numbered
	for name, f := range byName {
		if m := xlsxSheetPartRe.FindStringSubmatch(name); m != nil {
			n, _ := strconv.Atoi(m[1])
			found = append(found, numbered{n: n, f: f})
		}
	}
	sort.Slice(found, func(i, j int) bool { return found[i].n < found[j].n })
	out := make([]xlsxSheetRef, 0, len(found))
	for _, x := range found {
		out = append(out, xlsxSheetRef{name: fmt.Sprintf("Sheet %d", x.n), file: x.f})
	}
	return out
}

func decodeXLSXPart(f *zip.File, v any) error {
	rc, err := f.Open()
	if err != nil {
		return err
	}
	defer rc.Close()
	return xml.NewDecoder(rc).Decode(v)
}

// readSharedStrings extracts the shared string table. Most text cells are a
// numeric index into this table rather than the text itself.
func readSharedStrings(byName map[string]*zip.File) []string {
	f, ok := byName["xl/sharedStrings.xml"]
	if !ok {
		return nil
	}
	rc, err := f.Open()
	if err != nil {
		return nil
	}
	defer rc.Close()

	var out []string
	decoder := xml.NewDecoder(rc)
	var current strings.Builder
	inSI := false
	inText := false
	// <rPh> carries furigana/phonetic runs that Excel does not display. Without
	// this guard a Japanese workbook duplicates every string.
	phoneticDepth := 0

	for {
		tok, err := decoder.Token()
		if err != nil {
			break
		}
		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "si":
				inSI = true
				current.Reset()
			case "rPh":
				phoneticDepth++
			case "t":
				inText = true
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "si":
				if inSI {
					out = append(out, current.String())
					inSI = false
					if len(out) >= maxXLSXSharedStrings {
						return out
					}
				}
			case "rPh":
				if phoneticDepth > 0 {
					phoneticDepth--
				}
			case "t":
				inText = false
			}
		case xml.CharData:
			if inSI && inText && phoneticDepth == 0 {
				current.Write(t)
			}
		}
	}
	return out
}

// readXLSXDateStyles returns, per cell-style index, whether that style renders
// its number as a date, a time, or both. Index is the s attribute on a cell.
func readXLSXDateStyles(byName map[string]*zip.File) []dateKind {
	f, ok := byName["xl/styles.xml"]
	if !ok {
		return nil
	}
	var st xlsxStyles
	if err := decodeXLSXPart(f, &st); err != nil {
		return nil
	}
	custom := make(map[int]string, len(st.NumFmts.NumFmt))
	for _, nf := range st.NumFmts.NumFmt {
		custom[nf.ID] = nf.Code
	}
	out := make([]dateKind, len(st.CellXfs.Xf))
	for i, xf := range st.CellXfs.Xf {
		if code, ok := custom[xf.NumFmtID]; ok {
			out[i] = dateKindOfFormatCode(code)
			continue
		}
		out[i] = builtinDateKind(xf.NumFmtID)
	}
	return out
}

// builtinDateKind covers the numFmtIds ECMA-376 defines implicitly (there is no
// numFmt element for them, so the id itself is the format).
func builtinDateKind(id int) dateKind {
	switch id {
	case 14, 15, 16, 17:
		return dateOnly
	case 18, 19, 20, 21, 45, 46, 47:
		return timeOnly
	case 22:
		return dateAndTime
	}
	return notADate
}

var (
	xlsxFmtBracketRe = regexp.MustCompile(`\[[^\]]*\]`)
	xlsxFmtQuotedRe  = regexp.MustCompile(`"[^"]*"`)
	xlsxFmtEscapeRe  = regexp.MustCompile(`\\.`)
)

// dateKindOfFormatCode classifies a custom format code. Colour and condition
// brackets, quoted literals and backslash escapes are stripped first, so
// "Month "mmm is a date and 0.0,,"M" is not.
func dateKindOfFormatCode(code string) dateKind {
	c := xlsxFmtBracketRe.ReplaceAllString(code, "")
	c = xlsxFmtQuotedRe.ReplaceAllString(c, "")
	c = xlsxFmtEscapeRe.ReplaceAllString(c, "")
	c = strings.ToLower(c)

	hasDate := strings.ContainsAny(c, "yd")
	hasTime := strings.ContainsAny(c, "hs")
	// A lone m is month or minute depending on neighbours. If nothing else in
	// the code says "time", read it as a month -- mmm/mmmm are the common
	// month-only formats and there is no minute-only format without h or s.
	if !hasDate && !hasTime && strings.Contains(c, "m") {
		hasDate = true
	}
	switch {
	case hasDate && hasTime:
		return dateAndTime
	case hasDate:
		return dateOnly
	case hasTime:
		return timeOnly
	}
	return notADate
}

// excelSerialToTime converts an Excel date serial to a time.
//
// The 1900 system pretends 1900 was a leap year, so serial 60 is 1900-02-29 -- a
// day that did not exist. Everything at or above 60 is therefore one day ahead
// of a real calendar, which is why the epoch differs either side of it.
func excelSerialToTime(serial float64, date1904 bool) time.Time {
	base := time.Date(1899, 12, 30, 0, 0, 0, 0, time.UTC)
	if date1904 {
		base = time.Date(1904, 1, 1, 0, 0, 0, 0, time.UTC)
	} else if serial < 60 {
		base = time.Date(1899, 12, 31, 0, 0, 0, 0, time.UTC)
	}
	secs := serial * 86400
	return base.Add(time.Duration(math.Round(secs)) * time.Second)
}

func formatXLSXDate(raw string, kind dateKind, date1904 bool) (string, bool) {
	serial, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	if err != nil {
		return "", false
	}
	t := excelSerialToTime(serial, date1904)
	switch kind {
	case dateAndTime:
		return t.Format("2006-01-02 15:04:05"), true
	case dateOnly:
		// A "date" format holding a fraction is a timestamp in disguise; show
		// the time rather than silently rounding it away.
		if serial != math.Trunc(serial) {
			return t.Format("2006-01-02 15:04:05"), true
		}
		return t.Format("2006-01-02"), true
	case timeOnly:
		if serial >= 1 {
			return t.Format("2006-01-02 15:04:05"), true
		}
		return t.Format("15:04:05"), true
	}
	return "", false
}

// columnIndexFromRef turns a cell reference ("C12") into a zero-based column
// index (2). Returns -1 when the reference has no usable column letters.
func columnIndexFromRef(ref string) int {
	n := 0
	seen := 0
	for _, r := range ref {
		switch {
		case r >= 'A' && r <= 'Z':
			n = n*26 + int(r-'A') + 1
		case r >= 'a' && r <= 'z':
			n = n*26 + int(r-'a') + 1
		default:
			// Row digits begin; the column part is complete.
			if seen == 0 {
				return -1
			}
			return n - 1
		}
		seen++
		if seen > 3 {
			// Excel's last column is XFD. More letters than that is malformed.
			return -1
		}
	}
	if seen == 0 {
		return -1
	}
	return n - 1
}

func rowIndexFromRef(ref string) int {
	if ref == "" {
		return -1
	}
	n, err := strconv.Atoi(ref)
	if err != nil || n < 1 {
		return -1
	}
	return n - 1
}

// writeXLSXSheet streams one worksheet into sb as tab-separated rows, padding
// skipped columns and skipped rows so a cell's position survives extraction.
func writeXLSXSheet(sb *strings.Builder, r io.Reader, shared []string, styles []dateKind, date1904 bool) error {
	decoder := xml.NewDecoder(r)

	var (
		row        []string // values by column index for the row being read
		cellType   string
		styleIdx   = -1
		colIdx     = -1
		rowIdx     = -1
		prevRowIdx = -1
		inValue    bool
		inInline   bool
		inText     bool
		value      strings.Builder
		truncated  bool
	)

	flushRow := func() {
		if rowIdx < 0 {
			return
		}
		// Preserve vertical gaps, bounded.
		if prevRowIdx >= 0 {
			gap := rowIdx - prevRowIdx - 1
			if gap > maxXLSXRowPad {
				gap = maxXLSXRowPad
			}
			for i := 0; i < gap; i++ {
				sb.WriteString("\n")
			}
		}
		sb.WriteString(strings.Join(row, "\t"))
		sb.WriteString("\n")
		prevRowIdx = rowIdx
		rowIdx = -1
		row = row[:0]
	}

	setCell := func(v string) {
		if colIdx < 0 {
			colIdx = len(row)
		}
		if colIdx >= len(row) {
			pad := colIdx - len(row)
			if pad > maxXLSXColumnPad {
				pad = maxXLSXColumnPad
				colIdx = len(row) + pad
			}
			for i := 0; i < pad; i++ {
				row = append(row, "")
			}
			row = append(row, v)
			return
		}
		row[colIdx] = v
	}

	for {
		if sb.Len() >= maxXLSXTextBytes {
			truncated = true
			break
		}
		tok, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			// Malformed past this point. Keep what parsed and say so -- a
			// partial read reported as a clean read is the failure this whole
			// item is about.
			flushRow()
			fmt.Fprintf(sb, "[sheet truncated: %v]\n", err)
			return nil
		}

		switch t := tok.(type) {
		case xml.StartElement:
			switch t.Name.Local {
			case "row":
				row = row[:0]
				rowIdx = -1
				for _, a := range t.Attr {
					if a.Name.Local == "r" {
						rowIdx = rowIndexFromRef(a.Value)
					}
				}
				if rowIdx < 0 {
					rowIdx = prevRowIdx + 1
				}
				colIdx = -1
			case "c":
				cellType = ""
				styleIdx = -1
				colIdx = -1
				for _, a := range t.Attr {
					switch a.Name.Local {
					case "t":
						cellType = a.Value
					case "s":
						if n, err := strconv.Atoi(a.Value); err == nil {
							styleIdx = n
						}
					case "r":
						colIdx = columnIndexFromRef(a.Value)
					}
				}
				if colIdx < 0 {
					colIdx = len(row)
				}
			case "v":
				inValue = true
				value.Reset()
			case "is":
				inInline = true
				value.Reset()
			case "t":
				inText = true
			}
		case xml.EndElement:
			switch t.Name.Local {
			case "v":
				inValue = false
				setCell(renderXLSXValue(value.String(), cellType, styleIdx, shared, styles, date1904))
			case "is":
				inInline = false
				setCell(sanitizeXLSXCell(value.String()))
			case "t":
				inText = false
			case "row":
				flushRow()
			}
		case xml.CharData:
			switch {
			case inValue:
				value.Write(t)
			case inInline && inText:
				value.Write(t)
			}
		}
	}
	if truncated {
		flushRow()
		sb.WriteString("... [truncated: sheet too large to extract in full]\n")
	}
	return nil
}

// xlsxCellSeparators is every character that would be read back as structure
// rather than content. A cell may legally contain a newline (Excel wraps text
// in place) and a tab, and either one silently turns one row into two -- so the
// grid would be corrupt in exactly the file that needed it most. Collapsing to
// a space loses the line break INSIDE the cell and keeps the cell in its
// column, which is the smaller of the two losses and the only one that cannot
// be mistaken for correct data.
var xlsxCellSeparators = strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ", "\t", " ")

func sanitizeXLSXCell(v string) string { return xlsxCellSeparators.Replace(v) }

// renderXLSXValue turns one raw cell value into display text: shared-string
// indices are resolved, booleans become TRUE/FALSE, and a number whose style
// says "date" becomes a date instead of the serial the file stores.
func renderXLSXValue(raw, cellType string, styleIdx int, shared []string, styles []dateKind, date1904 bool) string {
	switch cellType {
	case "s":
		idx, err := strconv.Atoi(strings.TrimSpace(raw))
		if err == nil && idx >= 0 && idx < len(shared) {
			return sanitizeXLSXCell(shared[idx])
		}
		return sanitizeXLSXCell(raw)
	case "b":
		if strings.TrimSpace(raw) == "1" {
			return "TRUE"
		}
		return "FALSE"
	case "e", "str", "inlineStr":
		return sanitizeXLSXCell(raw)
	}
	// Numeric (t absent or t="n"). Only the style says whether it is a date.
	if styleIdx >= 0 && styleIdx < len(styles) {
		if kind := styles[styleIdx]; kind != notADate {
			if formatted, ok := formatXLSXDate(raw, kind, date1904); ok {
				return formatted
			}
		}
	}
	return sanitizeXLSXCell(raw)
}

// SHARED HELPERS

// extractXMLText extracts all text content from elements matching the given local name.
func extractXMLText(r io.Reader, localName string) (string, error) {
	decoder := xml.NewDecoder(r)
	var sb strings.Builder
	capture := false

	for {
		tok, err := decoder.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return sb.String(), nil
		}

		switch t := tok.(type) {
		case xml.StartElement:
			if t.Name.Local == localName {
				capture = true
			}
		case xml.EndElement:
			if t.Name.Local == localName {
				capture = false
				sb.WriteString(" ")
			}
		case xml.CharData:
			if capture {
				sb.Write(t)
			}
		}
	}
	return sb.String(), nil
}
