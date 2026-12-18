// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"context"
	_ "embed"
	stderrors "errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// brandedPPTXReference is a pandoc reference deck recolored to the RigRun
// palette (teal accents, deep-teal titles). Used via --reference-doc so
// exported slides are branded, not pandoc's plain default theme.
//
//go:embed assets/rigrun-reference.pptx
var brandedPPTXReference []byte

// PDFMethod identifies which PDF generation method produced the output.
type PDFMethod string

const (
	PDFMethodPdflatex    PDFMethod = "pdflatex"
	PDFMethodPandoc      PDFMethod = "pandoc"
	PDFMethodWkhtmltopdf PDFMethod = "wkhtmltopdf"
	PDFMethodHTMLOnly    PDFMethod = "html_fallback"
)

// PDFResult holds the output of PDF compilation along with metadata about
// which method succeeded and any errors from earlier methods in the chain.
type PDFResult struct {
	// Data is the compiled PDF bytes, or HTML bytes if all PDF methods failed.
	Data []byte

	// Method indicates which generation method produced Data.
	Method PDFMethod

	// IsHTML is true when all PDF methods failed and Data contains HTML content.
	IsHTML bool

	// Errors records why each attempted method failed (in order).
	// Empty for the method that succeeded.
	Errors []FallbackError
}

// ErrTypesetterImageAbsent indicates that the TeX Live Docker image is not
// already present on this machine, so RigRun declined to run or pull it.
var ErrTypesetterImageAbsent = stderrors.New("typesetter Docker image is not present locally")

// FallbackError records a single failed attempt in the fallback chain.
type FallbackError struct {
	Method PDFMethod `json:"method"`
	Error  string    `json:"error"`
	Reason string    `json:"reason,omitempty"`
}

// PDFCompiler compiles research reports to PDF using a fallback chain:
//  1. pdflatex via Docker (TeX Live) -- best quality, full LaTeX support
//  2. pandoc (markdown -> PDF) -- good quality, requires pandoc + a PDF engine
//  3. wkhtmltopdf (HTML -> PDF) -- decent quality, requires wkhtmltopdf
//  4. HTML fallback -- always works, returns styled HTML with an error banner
type PDFCompiler struct {
	// DockerImage is the TeX Live Docker image to use for pdflatex.
	// Default: "texlive/texlive:latest"
	DockerImage string

	// Timeout for each individual compilation attempt (default: 60s).
	Timeout time.Duration

	// docker overrides Docker CLI execution in unit tests; nil runs the real binary.
	docker func(ctx context.Context, args ...string) ([]byte, error)
}

// DefaultPDFCompiler returns a compiler with sensible defaults.
func DefaultPDFCompiler() *PDFCompiler {
	return &PDFCompiler{
		DockerImage: "texlive/texlive:latest",
		Timeout:     60 * time.Second,
	}
}

// CompileReport takes a research Report, converts to LaTeX, and compiles to
// PDF using the fallback chain. Returns a PDFResult with the output and
// metadata about which method succeeded.
func (c *PDFCompiler) CompileReport(report *Report) ([]byte, error) {
	result := c.CompileReportWithFallback(report)
	if result.IsHTML {
		return nil, fmt.Errorf("all PDF methods failed: %s (returning HTML fallback)",
			summarizeFallbackErrors(result.Errors))
	}
	return result.Data, nil
}

// CompileReportWithFallback runs the full fallback chain and always returns a
// result. If all PDF methods fail, the result contains styled HTML.
func (c *PDFCompiler) CompileReportWithFallback(report *Report) *PDFResult {
	var errors []FallbackError

	// --- Method 1: pdflatex via Docker ---
	log.Printf("[pdf] trying method 1/3: pdflatex (Docker)")
	latex := MarkdownToLaTeX(report.Title, report.Content, report.Sources, report.SourceCount)
	pdfData, err := c.compilePdflatex(latex)
	if err == nil {
		log.Printf("[pdf] pdflatex succeeded: %d bytes", len(pdfData))
		return &PDFResult{Data: pdfData, Method: PDFMethodPdflatex, Errors: errors}
	}
	log.Printf("[pdf] pdflatex failed: %v", err)
	fbErr := FallbackError{Method: PDFMethodPdflatex, Error: err.Error()}
	if stderrors.Is(err, ErrTypesetterImageAbsent) {
		fbErr.Reason = "image_absent"
	}
	errors = append(errors, fbErr)

	// --- Method 2: pandoc (markdown -> PDF) ---
	log.Printf("[pdf] trying method 2/3: pandoc")
	pdfData, err = c.compilePandoc(report)
	if err == nil {
		log.Printf("[pdf] pandoc succeeded: %d bytes", len(pdfData))
		return &PDFResult{Data: pdfData, Method: PDFMethodPandoc, Errors: errors}
	}
	log.Printf("[pdf] pandoc failed: %v", err)
	errors = append(errors, FallbackError{Method: PDFMethodPandoc, Error: err.Error()})

	// --- Method 3: wkhtmltopdf (HTML -> PDF) ---
	log.Printf("[pdf] trying method 3/3: wkhtmltopdf")
	html := MarkdownToHTML(report.Title, report.Content, report.Sources, report.SourceCount)
	pdfData, err = c.compileWkhtmltopdf(html)
	if err == nil {
		log.Printf("[pdf] wkhtmltopdf succeeded: %d bytes", len(pdfData))
		return &PDFResult{Data: pdfData, Method: PDFMethodWkhtmltopdf, Errors: errors}
	}
	log.Printf("[pdf] wkhtmltopdf failed: %v", err)
	errors = append(errors, FallbackError{Method: PDFMethodWkhtmltopdf, Error: err.Error()})

	// --- Fallback: return HTML with error banner ---
	log.Printf("[pdf] all PDF methods failed, returning HTML fallback")
	htmlWithBanner := MarkdownToHTMLWithErrorBanner(report.Title, report.Content,
		report.Sources, report.SourceCount, errors)
	return &PDFResult{
		Data:   []byte(htmlWithBanner),
		Method: PDFMethodHTMLOnly,
		IsHTML: true,
		Errors: errors,
	}
}

// METHOD 1: PDFLATEX VIA DOCKER

func (c *PDFCompiler) dockerImage() string {
	if c != nil && strings.TrimSpace(c.DockerImage) != "" {
		return strings.TrimSpace(c.DockerImage)
	}
	return "texlive/texlive:latest"
}

func (c *PDFCompiler) runDocker(ctx context.Context, workDir string, args ...string) ([]byte, error) {
	if c != nil && c.docker != nil {
		return c.docker(ctx, args...)
	}
	if _, err := exec.LookPath("docker"); err != nil {
		return nil, fmt.Errorf("docker not found in PATH: %w", err)
	}
	cmd := exec.CommandContext(ctx, "docker", args...)
	if workDir != "" {
		cmd.Dir = workDir
	}
	return cmd.CombinedOutput()
}

// compilePdflatex compiles LaTeX source to PDF using Docker + TeX Live,
// ONLY when the configured TeX Live image is already present locally.
func (c *PDFCompiler) compilePdflatex(latex string) ([]byte, error) {
	// Quick Docker connectivity check.
	infoCtx, infoCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer infoCancel()
	if output, err := c.runDocker(infoCtx, "", "info"); err != nil {
		return nil, fmt.Errorf("docker not running or inaccessible: %w (output: %s)",
			err, truncateOutput(output, 200))
	}

	// B15: never run an image that is not already on this machine, because
	// `docker run` implicitly pulls a multi-GB TeX Live image.
	image := c.dockerImage()
	inspectCtx, inspectCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer inspectCancel()
	if _, err := c.runDocker(inspectCtx, "", "image", "inspect", image); err != nil {
		return nil, fmt.Errorf("%w: %s (%v)", ErrTypesetterImageAbsent, image, err)
	}

	tmpDir, err := os.MkdirTemp("", "rigrun-pdf-*")
	if err != nil {
		return nil, fmt.Errorf("create temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	texPath := filepath.Join(tmpDir, "report.tex")
	if err := os.WriteFile(texPath, []byte(latex), 0644); err != nil {
		return nil, fmt.Errorf("write tex file: %w", err)
	}

	// Two passes for Table of Contents.
	for pass := 1; pass <= 2; pass++ {
		if err := c.runPdflatex(tmpDir); err != nil {
			logPath := filepath.Join(tmpDir, "report.log")
			if logData, readErr := os.ReadFile(logPath); readErr == nil {
				logLines := strings.Split(string(logData), "\n")
				start := len(logLines) - 50
				if start < 0 {
					start = 0
				}
				errorContext := strings.Join(logLines[start:], "\n")
				log.Printf("[pdf] pdflatex pass %d failed. Log tail:\n%s", pass, errorContext)
			}
			return nil, fmt.Errorf("pdflatex pass %d: %w", pass, err)
		}
	}

	pdfPath := filepath.Join(tmpDir, "report.pdf")
	pdfData, err := os.ReadFile(pdfPath)
	if err != nil {
		return nil, fmt.Errorf("read pdf output: %w", err)
	}

	return pdfData, nil
}

// CompileLaTeX takes raw LaTeX source and compiles it to PDF bytes.
// Retained for backward compatibility with callers that already have LaTeX.
func (c *PDFCompiler) CompileLaTeX(latex string) ([]byte, error) {
	return c.compilePdflatex(latex)
}

// runPdflatex executes pdflatex inside the Docker container without pulling or network access.
func (c *PDFCompiler) runPdflatex(workDir string) error {
	image := c.dockerImage()
	dockerWorkDir := toDockerPath(workDir)

	args := []string{
		"run", "--rm",
		"--pull=never",
		"--network=none",
		"-v", fmt.Sprintf("%s:/work", dockerWorkDir),
		"-w", "/work",
		image,
		"pdflatex",
		"-interaction=nonstopmode",
		"-halt-on-error",
		"report.tex",
	}

	timeout := 60 * time.Second
	if c != nil && c.Timeout > 0 {
		timeout = c.Timeout
	}
	runCtx, runCancel := context.WithTimeout(context.Background(), timeout)
	defer runCancel()

	output, err := c.runDocker(runCtx, workDir, args...)
	if err != nil {
		return fmt.Errorf("docker pdflatex: %w\nOutput: %s", err, truncateOutput(output, 500))
	}

	return nil
}

// METHOD 2: PANDOC (MARKDOWN -> PDF)

// compilePandoc converts markdown to PDF using pandoc.
// Pandoc can use various PDF engines (pdflatex, xelatex, wkhtmltopdf).
// We let pandoc auto-detect its PDF engine.
func (c *PDFCompiler) compilePandoc(report *Report) ([]byte, error) {
	pandocPath, err := exec.LookPath("pandoc")
	if err != nil {
		return nil, fmt.Errorf("pandoc not found in PATH: %w", err)
	}
	log.Printf("[pdf] found pandoc at: %s", pandocPath)

	tmpDir, err := os.MkdirTemp("", "rigrun-pandoc-*")
	if err != nil {
		return nil, fmt.Errorf("create temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	// The report markdown opens with "# <title>" and now carries its own
	// "## Contents" section, so for the PDF we drop pandoc's auto-title/TOC and
	// strip the leading H1 (the branded cover page carries the title instead).
	// normalizeUnicodeForLatex maps math/typographic symbols (≈, ×, λ, …) the
	// LaTeX default font can't render to readable ASCII so they don't drop to
	// blank glyphs (xelatex) or hard-fail the compile (pdflatex, exit 43).
	body := normalizeUnicodeForLatex(sanitizeCitationsForExport(stripLeadingH1(report.Content)))

	// Write markdown with minimal front matter (geometry only — title/date live
	// on the cover page so pandoc doesn't emit a duplicate \maketitle).
	mdContent := "---\ngeometry: margin=0.9in\n---\n\n" + body
	mdPath := filepath.Join(tmpDir, "report.md")
	if err := os.WriteFile(mdPath, []byte(mdContent), 0644); err != nil {
		return nil, fmt.Errorf("write markdown file: %w", err)
	}

	// Branded preamble (RigRun palette, running header/footer with page numbers,
	// teal-accented section headings) — a pdflatex-safe subset of the LaTeX
	// template so the Docker-less pandoc path is branded too.
	headerPath := filepath.Join(tmpDir, "brand-header.tex")
	if err := os.WriteFile(headerPath, []byte(pandocBrandHeader(report.Title)), 0644); err != nil {
		return nil, fmt.Errorf("write brand header: %w", err)
	}
	// Branded cover / title page.
	coverPath := filepath.Join(tmpDir, "cover.tex")
	if err := os.WriteFile(coverPath, []byte(pandocCoverPage(report)), 0644); err != nil {
		return nil, fmt.Errorf("write cover page: %w", err)
	}

	pdfPath := filepath.Join(tmpDir, "report.pdf")

	baseArgs := []string{
		mdPath,
		"-o", pdfPath,
		"--standalone",
		"--include-in-header=" + headerPath,
		"--include-before-body=" + coverPath,
		"-V", "colorlinks=true",
		"-V", "linkcolor=rigrundeep",
		"-V", "urlcolor=rigrunteal",
	}

	// Engine order matters: xelatex first — it is Unicode-native, so real report
	// prose (em-dashes, curly quotes, €, accented names, the odd math symbol)
	// compiles instead of hard-failing the way pdflatex does (exit 43 on a stray
	// U+2248). pdflatex is the fallback for minimal installs without xelatex;
	// wkhtmltopdf is the last resort (no LaTeX at all).
	engines := []string{"xelatex", "pdflatex", "wkhtmltopdf"}
	var attemptErrs []string
	compiled := false
	for _, eng := range engines {
		if _, lookErr := exec.LookPath(eng); lookErr != nil {
			attemptErrs = append(attemptErrs, fmt.Sprintf("%s=not found", eng))
			continue
		}
		args := append(append([]string{}, baseArgs...), "--pdf-engine="+eng)
		cmd := exec.Command(pandocPath, args...)
		cmd.Dir = tmpDir
		output, err := cmd.CombinedOutput()
		if err == nil {
			log.Printf("[pdf] pandoc succeeded with --pdf-engine=%s", eng)
			compiled = true
			break
		}
		log.Printf("[pdf] pandoc --pdf-engine=%s failed: %v", eng, err)
		attemptErrs = append(attemptErrs, fmt.Sprintf("%s=%v: %s", eng, err, truncateOutput(output, 200)))
	}
	if !compiled {
		return nil, fmt.Errorf("pandoc failed (all engines): %s", strings.Join(attemptErrs, " | "))
	}

	pdfData, err := os.ReadFile(pdfPath)
	if err != nil {
		return nil, fmt.Errorf("read pandoc pdf output: %w", err)
	}

	if len(pdfData) == 0 {
		return nil, fmt.Errorf("pandoc produced empty PDF")
	}

	return pdfData, nil
}

// stripLeadingH1 removes a leading "# Heading" line (and following blank line)
// from markdown so the PDF's cover page isn't duplicated by an in-body title.
func stripLeadingH1(md string) string {
	trimmed := strings.TrimLeft(md, "\n")
	if !strings.HasPrefix(trimmed, "# ") {
		return md
	}
	if nl := strings.IndexByte(trimmed, '\n'); nl >= 0 {
		return strings.TrimLeft(trimmed[nl+1:], "\n")
	}
	return ""
}

// latexUnicodeReplacer maps Unicode math/typographic symbols that the LaTeX
// default font cannot render to readable ASCII/text equivalents. Without this,
// xelatex drops them to blank glyphs and pdflatex hard-fails the whole compile
// (exit 43). Invisible spaces/BOM use \u escapes so the source file stays clean.
var latexUnicodeReplacer = strings.NewReplacer(
	"≈", "~",
	"≠", "!=",
	"≤", "<=",
	"≥", ">=",
	"×", "x",
	"÷", "/",
	"±", "+/-",
	"∆", "delta",
	"λ", "lambda",
	"μ", "micro",
	"α", "alpha",
	"β", "beta",
	"γ", "gamma",
	"σ", "sigma",
	"Ω", "ohm",
	"∞", "infinity",
	"→", "->",
	"←", "<-",
	"↔", "<->",
	"∑", "sum",
	"√", "sqrt",
	"²", "^2",
	"³", "^3",
	"⁴", "^4",
	"≡", "===",
	"∼", "~",
	"\u2009", " ", // thin space
	"\u202F", " ", // narrow no-break space
	"\u00A0", " ", // no-break space
	"\uFEFF", "", // BOM / zero-width no-break
	"\u200B", "", // zero-width space
)

// normalizeUnicodeForLatex rewrites symbols the LaTeX font set can't render so
// exported PDFs never show blank glyphs or fail the pdflatex compile.
func normalizeUnicodeForLatex(s string) string {
	return latexUnicodeReplacer.Replace(s)
}

// pandocBrandHeader returns LaTeX preamble injected via --include-in-header:
// RigRun colors, a running header/footer with page numbers, and teal-accented
// section headings. Uses only standard packages (xcolor/fancyhdr/titlesec) so
// it compiles under stock pdflatex/MiKTeX — no Docker, no system fonts.
func pandocBrandHeader(title string) string {
	return fmt.Sprintf(`\usepackage{xcolor}
\definecolor{rigrunteal}{HTML}{4DACB0}
\definecolor{rigrundeep}{HTML}{14474A}
\definecolor{rigruntext}{HTML}{2D3436}
\definecolor{rigrunfooter}{HTML}{788A84}
\usepackage{fancyhdr}
\usepackage{lastpage}
\usepackage{titlesec}
\setlength{\headheight}{26pt}
\pagestyle{fancy}
\fancyhf{}
\renewcommand{\headrulewidth}{0.6pt}
\fancyhead[L]{\small\sffamily\color{rigrunfooter}RigRun Research}
\fancyhead[R]{\small\sffamily\color{rigrunfooter}%s}
\fancyfoot[C]{\small\sffamily\color{rigrunfooter}Page \thepage\ of \pageref{LastPage}}
\renewcommand{\headrule}{\hbox to\headwidth{\color{rigrunteal}\leaders\hrule height \headrulewidth\hfill}}
\titleformat{\section}{\Large\bfseries\sffamily\color{rigrundeep}}{\thesection}{1em}{}[{\color{rigrunteal}\titlerule[0.6pt]}]
\titleformat{\subsection}{\large\bfseries\sffamily\color{rigrundeep}}{\thesubsection}{1em}{}
`, latexEscape(title))
}

// pandocCoverPage returns a branded LaTeX titlepage injected via
// --include-before-body: report title, the original question as subtitle, a
// teal rule, source/query/date metadata, and the RigRun / Thornveil wordmark.
func pandocCoverPage(report *Report) string {
	subtitle := ""
	if report.Strategy != nil {
		subtitle = latexEscape(strings.TrimSpace(report.Strategy.Topic))
	}
	meta := fmt.Sprintf("%d sources \\textperiodcentered\\ %d queries", report.SourceCount, report.QueryCount)
	date := time.Now().Format("January 2, 2006")

	var b strings.Builder
	b.WriteString("\\begin{titlepage}\n\\centering\n\\vspace*{3cm}\n")
	b.WriteString(fmt.Sprintf("{\\sffamily\\bfseries\\color{rigrundeep}\\Huge %s\\par}\n", latexEscape(report.Title)))
	if subtitle != "" {
		b.WriteString("\\vspace{1.2cm}\n")
		b.WriteString(fmt.Sprintf("{\\sffamily\\large\\color{rigruntext} %s\\par}\n", subtitle))
	}
	b.WriteString("\\vspace{1.8cm}\n{\\color{rigrunteal}\\rule{0.45\\textwidth}{1.2pt}\\par}\n\\vspace{1.2cm}\n")
	// Trust badge: confidence + claim audit counts from the verification pass.
	if report.Verification != nil {
		v := report.Verification
		b.WriteString(fmt.Sprintf("{\\sffamily\\bfseries\\color{rigrundeep}\\large Confidence %d\\%%\\par}\n", int(v.Confidence*100+0.5)))
		b.WriteString(fmt.Sprintf("{\\sffamily\\color{rigrunfooter} %d claims supported \\textperiodcentered\\ %d flagged\\par}\n", v.Supported, v.Flagged))
		b.WriteString("\\vspace{0.8cm}\n")
	}
	b.WriteString(fmt.Sprintf("{\\sffamily\\color{rigruntext} %s\\par}\n", meta))
	b.WriteString(fmt.Sprintf("{\\sffamily\\color{rigrunfooter} %s\\par}\n", date))
	b.WriteString("\\vfill\n")
	b.WriteString("{\\sffamily\\bfseries\\color{rigrunteal}\\Large RigRun Research\\par}\n")
	b.WriteString("{\\sffamily\\small\\color{rigrunfooter} Generated locally by RigRun \\textbullet\\ Thornveil\\par}\n")
	b.WriteString("\\end{titlepage}\n")
	return b.String()
}

// OFFICE EXPORTS (DOCX / PPTX via pandoc)

// CompileDOCX renders the report markdown to a Word .docx via pandoc (native,
// no LaTeX engine required). The report already carries its own Contents and
// References sections, so we pass document metadata for Word properties but do
// not add pandoc's own TOC.
func (c *PDFCompiler) CompileDOCX(report *Report) ([]byte, error) {
	return c.compilePandocOffice(report, "docx")
}

// CompilePPTX renders the report to a PowerPoint .pptx via pandoc. Pandoc maps
// the report's headings to slides; the result is a serviceable outline deck.
func (c *PDFCompiler) CompilePPTX(report *Report) ([]byte, error) {
	return c.compilePandocOffice(report, "pptx")
}

// ErrOfficeConverterMissing reports that the external Office converter is not
// installed on this machine.
var ErrOfficeConverterMissing = stderrors.New("office document converter not available")

// OfficeExportAvailable reports whether Word and Slides export can run here.
func OfficeExportAvailable() bool {
	_, err := exec.LookPath("pandoc")
	return err == nil
}

// compilePandocOffice is the shared pandoc invocation for office formats.
func (c *PDFCompiler) compilePandocOffice(report *Report, format string) ([]byte, error) {
	pandocPath, err := exec.LookPath("pandoc")
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrOfficeConverterMissing, err)
	}

	tmpDir, err := os.MkdirTemp("", "rigrun-office-*")
	if err != nil {
		return nil, fmt.Errorf("create temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	// Pandoc title-block metadata sets the document title/date properties.
	meta := fmt.Sprintf("%% %s\n%% RigRun Research\n%% %s\n\n",
		sanitizeTitleLine(report.Title), time.Now().Format("January 2, 2006"))

	var docMarkdown string
	if format == "pptx" {
		// A wall of prose per slide is unreadable; build a real outline deck.
		docMarkdown = buildSlideMarkdown(report)
	} else {
		docMarkdown = meta + sanitizeCitationsForExport(report.Content)
	}

	mdPath := filepath.Join(tmpDir, "report.md")
	if err := os.WriteFile(mdPath, []byte(docMarkdown), 0644); err != nil {
		return nil, fmt.Errorf("write markdown: %w", err)
	}

	outPath := filepath.Join(tmpDir, "report."+format)
	args := []string{mdPath, "-o", outPath, "--standalone"}
	if format == "pptx" {
		// Slide level 1 → each "# Slide" becomes a slide (buildSlideMarkdown
		// emits one H1 per slide).
		args = append(args, "--slide-level=1")
		// Brand the deck with the RigRun-themed reference template (teal accents,
		// deep-teal titles) instead of pandoc's plain default.
		if len(brandedPPTXReference) > 0 {
			refPath := filepath.Join(tmpDir, "rigrun-reference.pptx")
			if err := os.WriteFile(refPath, brandedPPTXReference, 0644); err == nil {
				args = append(args, "--reference-doc="+refPath)
			}
		}
	}
	cmd := exec.Command(pandocPath, args...)
	cmd.Dir = tmpDir
	if output, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("pandoc %s failed: %w\nOutput: %s", format, err, truncateOutput(output, 400))
	}

	data, err := os.ReadFile(outPath)
	if err != nil {
		return nil, fmt.Errorf("read %s output: %w", format, err)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("pandoc produced empty %s", format)
	}
	return data, nil
}

// sanitizeTitleLine strips newlines so a title is safe in a pandoc % title line.
func sanitizeTitleLine(s string) string {
	return strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(s, "\r", " "), "\n", " "))
}

// citationMarkerRe matches the pipeline's inline citation markers.
var citationMarkerRe = regexp.MustCompile(`\[\^cite:(\d+)\]`)

// sanitizeCitationsForExport converts the internal [^cite:N] markers into clean
// superscript [N] references for pandoc exports. The desktop renderer turns the
// markers into chips, but pandoc renders the raw "[^cite:N]" as literal text
// (it's an undefined footnote ref), which looks broken in PDF/Word/Slides.
func sanitizeCitationsForExport(md string) string {
	// Collapse runs of adjacent markers ("[^cite:1][^cite:2]") to one group,
	// then render as a single superscript "[1, 2]".
	out := citationMarkerRe.ReplaceAllString(md, "^[$1]^")
	// Merge "^[1]^^[2]^" → "^[1, 2]^" for readability.
	mergeRe := regexp.MustCompile(`\^\[(\d+)\]\^\^\[(\d+)\]\^`)
	for i := 0; i < 4; i++ {
		out = mergeRe.ReplaceAllString(out, "^[$1, $2]^")
	}
	return out
}

// buildSlideMarkdown turns a research report into a clean PowerPoint outline:
// a title slide, an Executive Summary slide, one slide per section with the
// prose trimmed to a few bullets, a Key Takeaways slide, and a sources/trust
// closer. Drops the in-doc Contents/References (slides aren't a reference doc).
func buildSlideMarkdown(report *Report) string {
	var b strings.Builder
	// Title slide (pandoc title block).
	b.WriteString(fmt.Sprintf("%% %s\n%% RigRun Research\n%% %s\n\n",
		sanitizeTitleLine(report.Title), time.Now().Format("January 2, 2006")))

	body := stripLeadingH1(report.Content)
	sections := splitMarkdownSections(body)
	for _, sec := range sections {
		title := strings.TrimSpace(sec.title)
		low := strings.ToLower(title)
		if title == "" || low == "contents" || low == "references" {
			continue // not slide material
		}
		bullets := bulletizeForSlide(sec.body, 6)
		if len(bullets) == 0 {
			continue
		}
		b.WriteString("# " + title + "\n\n")
		for _, bl := range bullets {
			b.WriteString("- " + sanitizeCitationsForExport(bl) + "\n")
		}
		b.WriteString("\n")
	}

	// Closing slide: trust + scale.
	b.WriteString("# Sources & Confidence\n\n")
	b.WriteString(fmt.Sprintf("- %d sources across %d search queries\n", report.SourceCount, report.QueryCount))
	if report.Verification != nil {
		v := report.Verification
		b.WriteString(fmt.Sprintf("- Confidence %d%% — %d claims supported, %d flagged\n",
			int(v.Confidence*100+0.5), v.Supported, v.Flagged))
	}
	b.WriteString("- Generated locally by RigRun · Thornveil\n")
	return b.String()
}

type mdSection struct {
	title string
	body  string
}

// splitMarkdownSections splits markdown on level-2 (##) headings.
func splitMarkdownSections(md string) []mdSection {
	var out []mdSection
	var cur *mdSection
	for _, line := range strings.Split(md, "\n") {
		if strings.HasPrefix(line, "## ") {
			if cur != nil {
				out = append(out, *cur)
			}
			cur = &mdSection{title: strings.TrimSpace(strings.TrimPrefix(line, "## "))}
			continue
		}
		if cur != nil {
			cur.body += line + "\n"
		}
	}
	if cur != nil {
		out = append(out, *cur)
	}
	return out
}

// bulletizeForSlide turns a section's prose into at most max concise bullets.
// Existing list items are kept; paragraphs are reduced to their first sentence.
func bulletizeForSlide(body string, max int) []string {
	var bullets []string
	for _, raw := range strings.Split(body, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" {
			continue
		}
		// Keep existing bullets (strip the marker).
		if strings.HasPrefix(line, "- ") || strings.HasPrefix(line, "* ") {
			bullets = append(bullets, trimBullet(line[2:]))
		} else if !strings.HasPrefix(line, "#") {
			// Paragraph → first sentence (keeps slides scannable).
			bullets = append(bullets, trimBullet(firstSentence(line)))
		}
		if len(bullets) >= max {
			break
		}
	}
	return bullets
}

func firstSentence(s string) string {
	for i, r := range s {
		if (r == '.' || r == '!' || r == '?') && i > 40 {
			return strings.TrimSpace(s[:i+1])
		}
	}
	return s
}

func trimBullet(s string) string {
	s = strings.TrimSpace(s)
	if len(s) > 240 {
		s = strings.TrimSpace(s[:240]) + "…"
	}
	return s
}

// METHOD 3: WKHTMLTOPDF (HTML -> PDF)

// compileWkhtmltopdf converts HTML content to PDF using wkhtmltopdf.
func (c *PDFCompiler) compileWkhtmltopdf(html string) ([]byte, error) {
	wkPath, err := exec.LookPath("wkhtmltopdf")
	if err != nil {
		return nil, fmt.Errorf("wkhtmltopdf not found in PATH: %w", err)
	}
	log.Printf("[pdf] found wkhtmltopdf at: %s", wkPath)

	tmpDir, err := os.MkdirTemp("", "rigrun-wk-*")
	if err != nil {
		return nil, fmt.Errorf("create temp dir: %w", err)
	}
	defer os.RemoveAll(tmpDir)

	htmlPath := filepath.Join(tmpDir, "report.html")
	if err := os.WriteFile(htmlPath, []byte(html), 0644); err != nil {
		return nil, fmt.Errorf("write html file: %w", err)
	}

	pdfPath := filepath.Join(tmpDir, "report.pdf")

	args := []string{
		"--enable-local-file-access",
		"--page-size", "A4",
		"--margin-top", "20mm",
		"--margin-bottom", "20mm",
		"--margin-left", "15mm",
		"--margin-right", "15mm",
		"--encoding", "UTF-8",
		"--title", "Research Report",
		htmlPath,
		pdfPath,
	}

	cmd := exec.Command(wkPath, args...)
	cmd.Dir = tmpDir

	output, err := cmd.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("wkhtmltopdf: %w\nOutput: %s", err, truncateOutput(output, 500))
	}

	pdfData, err := os.ReadFile(pdfPath)
	if err != nil {
		return nil, fmt.Errorf("read wkhtmltopdf output: %w", err)
	}

	if len(pdfData) == 0 {
		return nil, fmt.Errorf("wkhtmltopdf produced empty PDF")
	}

	return pdfData, nil
}

// HTML CONVERSION (for wkhtmltopdf and HTML fallback)

// MarkdownToHTML converts a research report from markdown to a self-contained
// styled HTML document. Used as input for wkhtmltopdf and as the final fallback
// when all PDF generation methods fail.
func MarkdownToHTML(title, markdownContent string, sources []Source, sourceCount int) string {
	dateStr := time.Now().Format("January 2, 2006")

	var out strings.Builder
	out.WriteString(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>`)
	out.WriteString(htmlEscape(title))
	out.WriteString(`</title>
<style>
  :root { --teal: #008080; --bg: #fdfdfd; --text: #222; --border: #ccc; }
  body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
         max-width: 900px; margin: 0 auto; padding: 40px 20px;
         color: var(--text); background: var(--bg); line-height: 1.6; }
  h1 { color: var(--teal); font-size: 2em; border-bottom: 3px solid var(--teal);
       padding-bottom: 10px; margin-bottom: 5px; }
  h2 { color: var(--teal); font-size: 1.5em; margin-top: 2em;
       border-bottom: 1px solid var(--border); padding-bottom: 5px; }
  h3 { color: #005f5f; font-size: 1.2em; margin-top: 1.5em; }
  .meta { color: #666; font-size: 0.9em; margin-bottom: 2em; }
  blockquote { border-left: 4px solid var(--teal); margin: 1em 0; padding: 0.5em 1em;
               background: #f0fafa; color: #333; }
  code { background: #f4f4f4; padding: 2px 6px; border-radius: 3px; font-size: 0.9em; }
  pre { background: #f4f4f4; padding: 16px; border-radius: 6px; overflow-x: auto;
        border: 1px solid var(--border); }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; }
  th { background: #e0f0f0; color: var(--teal); text-align: left;
       padding: 10px 12px; border: 1px solid var(--border); font-weight: 600; }
  td { padding: 8px 12px; border: 1px solid var(--border); }
  tr:nth-child(even) td { background: #f9f9f9; }
  a { color: var(--teal); }
  .footnote { font-size: 0.85em; color: #555; vertical-align: super; }
  ul, ol { padding-left: 1.5em; }
  li { margin-bottom: 0.3em; }
  hr { border: none; border-top: 1px solid var(--border); margin: 2em 0; }
  .sources { margin-top: 3em; padding-top: 1em; border-top: 2px solid var(--teal); }
  .sources h2 { border-bottom: none; }
  .source-item { font-size: 0.9em; margin-bottom: 0.5em; }
</style>
</head>
<body>
`)
	out.WriteString(fmt.Sprintf("<h1>%s</h1>\n", htmlEscape(title)))
	out.WriteString(fmt.Sprintf("<div class=\"meta\">%s &mdash; %d sources</div>\n", htmlEscape(dateStr), sourceCount))

	// Convert markdown body to HTML (simple but effective conversion).
	out.WriteString(markdownToHTMLBody(markdownContent, sources))

	// Sources section.
	if len(sources) > 0 {
		out.WriteString("<div class=\"sources\">\n<h2>Sources</h2>\n")
		for _, s := range sources {
			domain := s.Domain
			if domain == "" {
				domain = "source"
			}
			out.WriteString(fmt.Sprintf("<div class=\"source-item\">[%d] <a href=\"%s\">%s</a> (%s)</div>\n",
				s.ID, htmlEscape(s.URL), htmlEscape(s.Title), htmlEscape(domain)))
		}
		out.WriteString("</div>\n")
	}

	out.WriteString("</body>\n</html>")
	return out.String()
}

// MarkdownToHTMLWithErrorBanner wraps MarkdownToHTML but adds a visible error
// banner at the top explaining that PDF generation failed and showing which
// methods were attempted.
func MarkdownToHTMLWithErrorBanner(title, markdownContent string, sources []Source,
	sourceCount int, errors []FallbackError) string {

	dateStr := time.Now().Format("January 2, 2006")

	var out strings.Builder
	out.WriteString(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>`)
	out.WriteString(htmlEscape(title))
	out.WriteString(`</title>
<style>
  :root { --teal: #008080; --bg: #fdfdfd; --text: #222; --border: #ccc; }
  body { font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
         max-width: 900px; margin: 0 auto; padding: 40px 20px;
         color: var(--text); background: var(--bg); line-height: 1.6; }
  h1 { color: var(--teal); font-size: 2em; border-bottom: 3px solid var(--teal);
       padding-bottom: 10px; margin-bottom: 5px; }
  h2 { color: var(--teal); font-size: 1.5em; margin-top: 2em;
       border-bottom: 1px solid var(--border); padding-bottom: 5px; }
  h3 { color: #005f5f; font-size: 1.2em; margin-top: 1.5em; }
  .meta { color: #666; font-size: 0.9em; margin-bottom: 2em; }
  .error-banner { background: #fff3cd; border: 1px solid #ffc107; border-radius: 6px;
                  padding: 16px 20px; margin-bottom: 2em; }
  .error-banner h3 { color: #856404; margin: 0 0 8px 0; font-size: 1em; }
  .error-banner p { margin: 4px 0; font-size: 0.9em; color: #856404; }
  .error-banner .method { font-family: monospace; font-weight: 600; }
  .error-banner .reason { color: #6c5b00; font-style: italic; }
  blockquote { border-left: 4px solid var(--teal); margin: 1em 0; padding: 0.5em 1em;
               background: #f0fafa; color: #333; }
  code { background: #f4f4f4; padding: 2px 6px; border-radius: 3px; font-size: 0.9em; }
  pre { background: #f4f4f4; padding: 16px; border-radius: 6px; overflow-x: auto;
        border: 1px solid var(--border); }
  pre code { background: none; padding: 0; }
  table { border-collapse: collapse; width: 100%; margin: 1em 0; }
  th { background: #e0f0f0; color: var(--teal); text-align: left;
       padding: 10px 12px; border: 1px solid var(--border); font-weight: 600; }
  td { padding: 8px 12px; border: 1px solid var(--border); }
  tr:nth-child(even) td { background: #f9f9f9; }
  a { color: var(--teal); }
  .footnote { font-size: 0.85em; color: #555; vertical-align: super; }
  ul, ol { padding-left: 1.5em; }
  li { margin-bottom: 0.3em; }
  hr { border: none; border-top: 1px solid var(--border); margin: 2em 0; }
  .sources { margin-top: 3em; padding-top: 1em; border-top: 2px solid var(--teal); }
  .sources h2 { border-bottom: none; }
  .source-item { font-size: 0.9em; margin-bottom: 0.5em; }
</style>
</head>
<body>
`)

	// THE BANNER -- FINISH.md P0-441 / P0-354 / P0-194.
	//
	// It used to read: "Install one of the following to enable PDF export:
	// Docker (for pdflatex), pandoc, or wkhtmltopdf." Four third-party
	// products to go and acquire, written into a DOCUMENT RigRun hands the
	// user -- so the errand does not merely appear on a screen, it is saved to
	// disk and re-read every time the file is opened.
	//
	// THE DEPENDENCY DECISION, argued rather than assumed, because "install
	// everything" is not the answer and neither is silence:
	//
	//   Docker      not installed by RigRun. ~700 MB, needs WSL2 or Hyper-V, a
	//               reboot, and acceptance of ITS licence in ITS window -- so
	//               RigRun could not honestly claim to do it for you. Its
	//               terms are also not free for large organisations, which is
	//               this product's target population.
	//   pandoc      a MUCH weaker case for the exemption: one ~150 MB binary,
	//               cleanly redistributable. The reason is not "we cannot ship
	//               it", it is that shipping it would NOT CLOSE THE GAP --
	//               pandoc makes a PDF by shelling out to a TeX engine, and a
	//               TeX distribution is 2-6 GB. Spending a user's bandwidth to
	//               arrive at the same refusal is worse than refusing now.
	//   wkhtmltopdf archived upstream in 2023; its own README argues against
	//               new use. Shipping an installer for an unmaintained HTML
	//               renderer would be a security decision taken for
	//               convenience.
	//
	// So this is the third answer, and it is a legitimate one rather than a
	// cop-out ONLY because it names what still works: the reader is holding
	// the complete report already. That is the same shape the export button
	// now uses -- "PDF unavailable - Download HTML" BEFORE the click, rather
	// than an apology after it.
	//
	// THE PER-METHOD ERROR LIST IS GONE, and that is the other half of the
	// row. `e.Error` is a THIRD PARTY'S stderr -- pdflatex's, pandoc's, the
	// Docker daemon's -- pasted into a document a user keeps. That is
	// [[P0-353]]'s exact shape ("Run 'docker run --help'" reaching a user from
	// Docker's own output). The METHOD NAMES stay, because what RigRun tried
	// is RigRun's own fact and a reader is entitled to it; the stderr goes to
	// the server log, where compileWkhtmltopdf, compilePandoc and the Docker
	// path already write it.
	out.WriteString("<div class=\"error-banner\">\n")
	out.WriteString("<h3>This report is HTML, not PDF</h3>\n")
	out.WriteString("<p>No way of typesetting a PDF was available on this machine, so RigRun produced ")
	out.WriteString("the report as a web page instead. Nothing is missing: the whole report, its ")
	out.WriteString("sources and its citations are below, and this file can be printed or saved to ")
	out.WriteString("PDF from any browser.</p>\n")
	imageAbsent := false
	methods := make([]string, 0, len(errors))
	for _, e := range errors {
		if e.Reason == "image_absent" {
			imageAbsent = true
			continue
		}
		methods = append(methods, htmlEscape(string(e.Method)))
	}
	if imageAbsent {
		out.WriteString("<p>The PDF typesetter RigRun can use is not on this computer. It is several gigabytes, so RigRun did not fetch it.</p>\n")
	}
	if len(methods) > 0 {
		out.WriteString(fmt.Sprintf("<p><span class=\"method\">Tried:</span> <span class=\"reason\">%s</span></p>\n",
			strings.Join(methods, ", ")))
	}
	out.WriteString("</div>\n")

	out.WriteString(fmt.Sprintf("<h1>%s</h1>\n", htmlEscape(title)))
	out.WriteString(fmt.Sprintf("<div class=\"meta\">%s &mdash; %d sources</div>\n", htmlEscape(dateStr), sourceCount))

	out.WriteString(markdownToHTMLBody(markdownContent, sources))

	if len(sources) > 0 {
		out.WriteString("<div class=\"sources\">\n<h2>Sources</h2>\n")
		for _, s := range sources {
			domain := s.Domain
			if domain == "" {
				domain = "source"
			}
			out.WriteString(fmt.Sprintf("<div class=\"source-item\">[%d] <a href=\"%s\">%s</a> (%s)</div>\n",
				s.ID, htmlEscape(s.URL), htmlEscape(s.Title), htmlEscape(domain)))
		}
		out.WriteString("</div>\n")
	}

	out.WriteString("</body>\n</html>")
	return out.String()
}

// markdownToHTMLBody performs a simple markdown-to-HTML conversion for the
// report body. This is intentionally basic -- handles headings, bold, italic,
// code, links, lists, blockquotes, tables, and horizontal rules.
func markdownToHTMLBody(md string, sources []Source) string {
	lines := strings.Split(md, "\n")
	var out strings.Builder
	inCode := false
	inList := "" // "ul" or "ol" or ""
	inBlockquote := false

	for i := 0; i < len(lines); i++ {
		raw := lines[i]
		trimmed := strings.TrimSpace(raw)

		// Code fences.
		if strings.HasPrefix(trimmed, "```") {
			if inCode {
				out.WriteString("</code></pre>\n")
				inCode = false
			} else {
				closeHTMLList(&out, &inList)
				closeHTMLBlockquote(&out, &inBlockquote)
				lang := strings.TrimSpace(strings.TrimPrefix(trimmed, "```"))
				if lang != "" {
					out.WriteString(fmt.Sprintf("<pre><code class=\"language-%s\">", htmlEscape(lang)))
				} else {
					out.WriteString("<pre><code>")
				}
				inCode = true
			}
			continue
		}
		if inCode {
			out.WriteString(htmlEscape(raw) + "\n")
			continue
		}

		// Blank line.
		if trimmed == "" {
			closeHTMLList(&out, &inList)
			closeHTMLBlockquote(&out, &inBlockquote)
			continue
		}

		// Horizontal rule.
		if trimmed == "---" || trimmed == "***" || trimmed == "___" {
			closeHTMLList(&out, &inList)
			closeHTMLBlockquote(&out, &inBlockquote)
			out.WriteString("<hr>\n")
			continue
		}

		// Blockquote.
		if strings.HasPrefix(trimmed, "> ") {
			closeHTMLList(&out, &inList)
			if !inBlockquote {
				out.WriteString("<blockquote>\n")
				inBlockquote = true
			}
			content := strings.TrimPrefix(trimmed, "> ")
			out.WriteString("<p>" + inlineMarkdownToHTML(content, sources) + "</p>\n")
			continue
		}
		if inBlockquote && !strings.HasPrefix(trimmed, ">") {
			closeHTMLBlockquote(&out, &inBlockquote)
		}

		// Headings.
		if strings.HasPrefix(trimmed, "### ") {
			closeHTMLList(&out, &inList)
			closeHTMLBlockquote(&out, &inBlockquote)
			text := strings.TrimPrefix(trimmed, "### ")
			out.WriteString(fmt.Sprintf("<h3>%s</h3>\n", inlineMarkdownToHTML(text, sources)))
			continue
		}
		if strings.HasPrefix(trimmed, "## ") {
			closeHTMLList(&out, &inList)
			closeHTMLBlockquote(&out, &inBlockquote)
			text := strings.TrimPrefix(trimmed, "## ")
			out.WriteString(fmt.Sprintf("<h2>%s</h2>\n", inlineMarkdownToHTML(text, sources)))
			continue
		}
		if strings.HasPrefix(trimmed, "# ") {
			closeHTMLList(&out, &inList)
			closeHTMLBlockquote(&out, &inBlockquote)
			text := strings.TrimPrefix(trimmed, "# ")
			out.WriteString(fmt.Sprintf("<h2>%s</h2>\n", inlineMarkdownToHTML(text, sources)))
			continue
		}

		// Markdown table.
		if strings.Contains(trimmed, "|") && i+1 < len(lines) {
			nextTrimmed := strings.TrimSpace(lines[i+1])
			if isTableSeparator(nextTrimmed) {
				closeHTMLList(&out, &inList)
				closeHTMLBlockquote(&out, &inBlockquote)
				headerCells := parseTableCells(trimmed)
				i++ // skip separator
				out.WriteString("<table>\n<thead><tr>\n")
				for _, cell := range headerCells {
					out.WriteString(fmt.Sprintf("  <th>%s</th>\n", inlineMarkdownToHTML(cell, sources)))
				}
				out.WriteString("</tr></thead>\n<tbody>\n")
				for i+1 < len(lines) {
					nextLine := strings.TrimSpace(lines[i+1])
					if !strings.Contains(nextLine, "|") || nextLine == "" {
						break
					}
					i++
					cells := parseTableCells(nextLine)
					out.WriteString("<tr>\n")
					for j := 0; j < len(headerCells); j++ {
						cellContent := ""
						if j < len(cells) {
							cellContent = inlineMarkdownToHTML(cells[j], sources)
						}
						out.WriteString(fmt.Sprintf("  <td>%s</td>\n", cellContent))
					}
					out.WriteString("</tr>\n")
				}
				out.WriteString("</tbody>\n</table>\n")
				continue
			}
		}

		// Unordered list.
		if strings.HasPrefix(trimmed, "- ") || strings.HasPrefix(trimmed, "* ") {
			closeHTMLBlockquote(&out, &inBlockquote)
			if inList != "ul" {
				closeHTMLList(&out, &inList)
				out.WriteString("<ul>\n")
				inList = "ul"
			}
			out.WriteString(fmt.Sprintf("  <li>%s</li>\n", inlineMarkdownToHTML(trimmed[2:], sources)))
			continue
		}

		// Ordered list.
		if m := reOrderedItem.FindStringSubmatch(trimmed); len(m) >= 2 {
			closeHTMLBlockquote(&out, &inBlockquote)
			if inList != "ol" {
				closeHTMLList(&out, &inList)
				out.WriteString("<ol>\n")
				inList = "ol"
			}
			out.WriteString(fmt.Sprintf("  <li>%s</li>\n", inlineMarkdownToHTML(m[1], sources)))
			continue
		}

		// Paragraph.
		closeHTMLList(&out, &inList)
		closeHTMLBlockquote(&out, &inBlockquote)
		out.WriteString("<p>" + inlineMarkdownToHTML(trimmed, sources) + "</p>\n")
	}

	closeHTMLList(&out, &inList)
	closeHTMLBlockquote(&out, &inBlockquote)
	return out.String()
}

// inlineMarkdownToHTML converts inline markdown formatting to HTML.
func inlineMarkdownToHTML(text string, sources []Source) string {
	// Citations [^cite:N].
	text = reCite.ReplaceAllStringFunc(text, func(m string) string {
		sub := reCite.FindStringSubmatch(m)
		if len(sub) < 2 {
			return m
		}
		id := sub[1]
		for _, s := range sources {
			if fmt.Sprintf("%d", s.ID) == id {
				domain := s.Domain
				if domain == "" {
					domain = "source"
				}
				return fmt.Sprintf("<sup class=\"footnote\">[<a href=\"%s\" title=\"%s\">%s</a>]</sup>",
					htmlEscape(s.URL), htmlEscape(s.Title), htmlEscape(domain))
			}
		}
		return fmt.Sprintf("<sup>[%s]</sup>", id)
	})

	// Links [text](url).
	text = reLinkMD.ReplaceAllStringFunc(text, func(m string) string {
		sub := reLinkMD.FindStringSubmatch(m)
		if len(sub) < 3 {
			return m
		}
		return fmt.Sprintf("<a href=\"%s\">%s</a>", htmlEscape(sub[2]), htmlEscape(sub[1]))
	})

	// Inline code `code`.
	text = reCodeInline.ReplaceAllStringFunc(text, func(m string) string {
		sub := reCodeInline.FindStringSubmatch(m)
		if len(sub) < 2 {
			return m
		}
		return "<code>" + htmlEscape(sub[1]) + "</code>"
	})

	// Bold **text**.
	text = reBoldMD.ReplaceAllString(text, "<strong>$1</strong>")

	// Italic *text* (after bold to avoid conflicts).
	// Use a simpler approach for HTML -- just match single asterisks.
	text = strings.ReplaceAll(text, "  ", " ") // normalize double spaces

	return text
}

func closeHTMLList(out *strings.Builder, inList *string) {
	if *inList != "" {
		out.WriteString(fmt.Sprintf("</%s>\n", *inList))
		*inList = ""
	}
}

func closeHTMLBlockquote(out *strings.Builder, inBlockquote *bool) {
	if *inBlockquote {
		out.WriteString("</blockquote>\n")
		*inBlockquote = false
	}
}

// htmlEscape escapes HTML special characters.
func htmlEscape(s string) string {
	s = strings.ReplaceAll(s, "&", "&amp;")
	s = strings.ReplaceAll(s, "<", "&lt;")
	s = strings.ReplaceAll(s, ">", "&gt;")
	s = strings.ReplaceAll(s, "\"", "&quot;")
	return s
}

// HELPERS

// toDockerPath converts a Windows path to a Docker-compatible mount path.
// e.g., "C:\Users\User\AppData\Local\Temp\rigrun-pdf-123" -> "/c/Users/User/AppData/Local/Temp/rigrun-pdf-123"
func toDockerPath(winPath string) string {
	p := strings.ReplaceAll(winPath, `\`, "/")
	if len(p) >= 2 && p[1] == ':' {
		p = "/" + strings.ToLower(string(p[0])) + p[2:]
	}
	return p
}

// truncateOutput truncates command output for log messages.
func truncateOutput(output []byte, maxLen int) string {
	s := string(output)
	if len(s) > maxLen {
		return s[:maxLen] + "..."
	}
	return s
}

// summarizeFallbackErrors creates a one-line summary of all fallback errors.
func summarizeFallbackErrors(errors []FallbackError) string {
	parts := make([]string, len(errors))
	for i, e := range errors {
		reason := e.Error
		if len(reason) > 80 {
			reason = reason[:80] + "..."
		}
		parts[i] = fmt.Sprintf("%s: %s", e.Method, reason)
	}
	return strings.Join(parts, "; ")
}
