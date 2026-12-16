// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestMarkdownToLaTeX(t *testing.T) {
	sources := []Source{
		{ID: 1, Title: "Test Source", URL: "https://example.com", Domain: "example.com"},
		{ID: 2, Title: "Another Source", URL: "https://test.org/page", Domain: "test.org"},
	}

	md := `# Zero Trust Architecture Report

## Executive Summary

This report covers the latest developments in zero trust [^cite:1].

## Key Findings

### Network Segmentation

Organizations implementing **micro-segmentation** have seen a 40% reduction in breach impact [^cite:2].

- Use identity-based access controls
- Implement continuous verification
- Monitor all network traffic

### Implementation Timeline

1. Assess current architecture
2. Define trust boundaries
3. Deploy monitoring tools

## Key Takeaways

- Zero trust is essential for modern defense networks
- Implementation requires 12-18 months typically
`

	latex := MarkdownToLaTeX("Zero Trust Architecture Report", md, sources, 2)

	// Basic sanity checks.
	if len(latex) == 0 {
		t.Fatal("LaTeX output is empty")
	}

	// Should contain preamble markers.
	if !containsStr(latex, `\documentclass`) {
		t.Error("Missing \\documentclass")
	}
	if !containsStr(latex, `\begin{document}`) {
		t.Error("Missing \\begin{document}")
	}
	if !containsStr(latex, `\end{document}`) {
		t.Error("Missing \\end{document}")
	}

	// Should contain section headings.
	if !containsStr(latex, `\section{`) {
		t.Error("Missing \\section")
	}
	if !containsStr(latex, `\subsection{`) {
		t.Error("Missing \\subsection")
	}
	if !containsStr(latex, `\subsubsection{`) {
		t.Error("Missing \\subsubsection")
	}

	// Should contain footnote citations with domain format.
	if !containsStr(latex, `\footnote{`) {
		t.Error("Missing \\footnote for citations")
	}
	if !containsStr(latex, `\texttt{example.com}`) {
		t.Error("Missing domain in footnote")
	}

	// Should contain bold text.
	if !containsStr(latex, `\textbf{`) {
		t.Error("Missing \\textbf for bold")
	}

	// Should contain lists.
	if !containsStr(latex, `\begin{itemize}`) {
		t.Error("Missing \\begin{itemize}")
	}
	if !containsStr(latex, `\begin{enumerate}`) {
		t.Error("Missing \\begin{enumerate}")
	}

	// Write to temp for manual inspection.
	os.WriteFile("testdata_report.tex", []byte(latex), 0644)
	t.Logf("LaTeX output: %d bytes", len(latex))
}

func TestLatexEscapeGreekLetters(t *testing.T) {
	// Verify Greek letters are converted to LaTeX math mode.
	input := "β-thalassemia affects α-globin and γ-interferon"
	result := latexEscape(input)

	if !containsSubstring(result, "$\\beta$") {
		t.Errorf("Expected $\\beta$ in output, got: %s", result)
	}
	if !containsSubstring(result, "$\\alpha$") {
		t.Errorf("Expected $\\alpha$ in output, got: %s", result)
	}
	if !containsSubstring(result, "$\\gamma$") {
		t.Errorf("Expected $\\gamma$ in output, got: %s", result)
	}
}

func TestLatexEscapeMathSymbols(t *testing.T) {
	input := "growth ≥ 5% and error ≤ 0.1 with ± 0.05"
	result := latexEscape(input)

	if !containsSubstring(result, "$\\geq$") {
		t.Errorf("Expected $\\geq$ in output, got: %s", result)
	}
	if !containsSubstring(result, "$\\leq$") {
		t.Errorf("Expected $\\leq$ in output, got: %s", result)
	}
	if !containsSubstring(result, "$\\pm$") {
		t.Errorf("Expected $\\pm$ in output, got: %s", result)
	}
}

func TestPDFCompilation(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Skipping: Windows CI Docker cannot run Linux containers")
	}
	if testing.Short() {
		t.Skip("Skipping PDF compilation test (requires Docker)")
	}
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skip("Skipping: docker not in PATH")
	}
	if out, err := exec.Command("docker", "info").CombinedOutput(); err != nil {
		t.Skipf("Skipping: Docker not available: %s", string(out[:min(len(out), 100)]))
	}

	sources := []Source{
		{ID: 1, Title: "Example Source", URL: "https://example.com", Domain: "example.com"},
	}

	md := `# Test Report

## Overview

This is a test report with a citation [^cite:1].
The β-thalassemia gene therapy showed ≥ 90% efficacy with a ± 5% margin.
En dash: 2020–2025, em dash — important, "smart quotes" and 'apostrophes'.

- Item one
- Item two
`

	latex := MarkdownToLaTeX("Test Report", md, sources, 1)

	compiler := DefaultPDFCompiler()
	pdfData, err := compiler.CompileLaTeX(latex)
	if errors.Is(err, ErrTypesetterImageAbsent) {
		t.Skip("Skipping: typesetter Docker image is not present locally")
	}
	if err != nil {
		t.Fatalf("PDF compilation failed: %v", err)
	}

	if len(pdfData) < 1000 {
		t.Errorf("PDF too small: %d bytes", len(pdfData))
	}

	// Check PDF header.
	if string(pdfData[:5]) != "%PDF-" {
		t.Error("Output is not a valid PDF (missing %PDF- header)")
	}

	t.Logf("PDF compiled: %d bytes", len(pdfData))
}

func containsStr(s, sub string) bool {
	return len(s) >= len(sub) && (s == sub || len(s) > 0 && containsSubstring(s, sub))
}

func containsSubstring(s, sub string) bool {
	for i := 0; i <= len(s)-len(sub); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}

func TestCompilePdflatex_PATHFakeDockerNeverRunsMissingImage(t *testing.T) {
	binDir := t.TempDir()
	logFile := filepath.Join(t.TempDir(), "docker_calls.log")
	if runtime.GOOS == "windows" {
		cmdPath := filepath.Join(binDir, "docker.cmd")
		script := "@echo off\r\necho %*>>\"" + logFile + "\"\r\nif \"%~1\"==\"info\" exit /b 0\r\nexit /b 1\r\n"
		if err := os.WriteFile(cmdPath, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
	} else {
		shPath := filepath.Join(binDir, "docker")
		script := "#!/bin/sh\necho \"$*\" >> \"" + logFile + "\"\nif [ \"$1\" = \"info\" ]; then exit 0; fi\nexit 1\n"
		if err := os.WriteFile(shPath, []byte(script), 0755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", binDir+string(os.PathListSeparator)+os.Getenv("PATH"))
	_, _ = context.Background(), errors.New

	c := DefaultPDFCompiler()
	_, _ = c.compilePdflatex("\\documentclass{article}\\begin{document}x\\end{document}")

	raw, _ := os.ReadFile(logFile)
	for _, ln := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		ln = strings.TrimSpace(ln)
		if strings.HasPrefix(ln, "run ") || strings.HasPrefix(ln, "pull ") {
			t.Fatalf("compilePdflatex invoked docker %q when image was absent; calls:\n%s", ln, string(raw))
		}
	}
}

func TestCompilePdflatex_NeverRunsAnImageThatIsNotLocal(t *testing.T) {
	var calls [][]string
	fake := func(_ context.Context, args ...string) ([]byte, error) {
		cp := append([]string(nil), args...)
		calls = append(calls, cp)
		if len(args) > 0 && args[0] == "info" {
			return []byte("Server Version: 27.0"), nil
		}
		if len(args) >= 2 && args[0] == "image" && args[1] == "inspect" {
			return []byte("No such image"), errors.New("exit status 1")
		}
		return nil, nil
	}

	c := &PDFCompiler{DockerImage: "texlive/texlive:latest", docker: fake}
	_, err := c.compilePdflatex("x")
	if !errors.Is(err, ErrTypesetterImageAbsent) {
		t.Fatalf("expected ErrTypesetterImageAbsent, got %v", err)
	}
	for _, call := range calls {
		if len(call) > 0 && (call[0] == "run" || call[0] == "pull") {
			t.Fatalf("unexpected docker %v when image was absent; all calls: %v", call, calls)
		}
	}
}

func TestRunPdflatex_ForbidsAnImplicitPull(t *testing.T) {
	var runArgs []string
	fake := func(_ context.Context, args ...string) ([]byte, error) {
		if len(args) > 0 && args[0] == "run" {
			runArgs = append([]string(nil), args...)
		}
		return nil, nil
	}

	c := &PDFCompiler{DockerImage: "texlive/texlive:latest", docker: fake}
	if err := c.runPdflatex(t.TempDir()); err != nil {
		t.Fatalf("runPdflatex returned error: %v", err)
	}
	if len(runArgs) == 0 {
		t.Fatal("expected docker run invocation")
	}
	pullIdx, imgIdx := -1, -1
	for i, a := range runArgs {
		if a == "--pull=never" {
			pullIdx = i
		}
		if a == "texlive/texlive:latest" {
			imgIdx = i
		}
	}
	if pullIdx < 0 || imgIdx < 0 || pullIdx >= imgIdx {
		t.Fatalf("expected --pull=never before image name in docker run args: %v", runArgs)
	}
}

func TestHTMLFallbackSaysWhyWhenTheImageIsAbsent(t *testing.T) {
	page := MarkdownToHTMLWithErrorBanner("T", "body", nil, 0, []FallbackError{
		{Method: PDFMethodPdflatex, Reason: "image_absent"},
		{Method: PDFMethodPandoc, Error: "missing"},
	})
	if !strings.Contains(page, "did not fetch it") {
		t.Errorf("expected image-absent explanation in banner, got:\n%s", page)
	}
	if !strings.Contains(page, "pandoc") || strings.Contains(page, "pdflatex") {
		t.Errorf("expected Tried: to list pandoc and omit pdflatex, got:\n%s", page)
	}

	pagePlain := MarkdownToHTMLWithErrorBanner("T", "body", nil, 0, []FallbackError{
		{Method: PDFMethodPdflatex, Error: "latex error"},
		{Method: PDFMethodPandoc, Error: "missing"},
	})
	if strings.Contains(pagePlain, "did not fetch it") {
		t.Errorf("did not expect image-absent explanation when Reason is empty:\n%s", pagePlain)
	}
	if !strings.Contains(pagePlain, "pdflatex") {
		t.Errorf("expected pdflatex in Tried: when Reason is empty:\n%s", pagePlain)
	}
}
