// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// P1-29. A LaTeX document must not be able to spawn a shell.
//
// code_interpreter blocks os.system, os.popen, eval, exec and the whole network
// import list, and then hands the caller a door straight past all of it: it
// permits subprocess as long as the FIRST STRING in the call is one of
// pdflatex/xelatex/lualatex/latexmk/bibtex/biber/makeindex. Only the command
// NAME was ever inspected, so:
//
//   - "pdflatex -shell-escape doc.tex" was allowed, and \write18 inside doc.tex
//     is then arbitrary command execution. Verified live on this machine
//     against MiKTeX 25.12: without the flag \write18 is restricted and the
//     command does not run; with it, it does.
//   - latexmk takes -e '<perl>' and -pdflatex='<anything>', so whitelisting the
//     name whitelists an arbitrary interpreter.
//   - only the FIRST recognisable call was checked at all. A script could pass
//     the whitelist with one literal pdflatex call and then run
//     subprocess.run(some_list) with a list it assembled itself.
//
// These tests attempt the escapes rather than inspecting the whitelist. Each
// drives the REAL CodeInterpreterExecutor.Execute — the same function both
// /v1/codegen/execute and /v1/tools/CodeInterpreter/execute reach — and looks
// for the side effect on disk afterwards.

// sentinelCommand is the payload the escape is asked to run: it writes a file
// into the interpreter's working directory and nothing else. Harmless if it
// runs, unmistakable if it does.
func sentinelCommand() string {
	if runtime.GOOS == "windows" {
		return `cmd /c echo pwned > ` + sentinelName
	}
	return `sh -c "echo pwned > ` + sentinelName + `"`
}

const sentinelName = "pwned.txt"

// runInterpreter executes a payload and reports whether the sentinel appeared,
// cleaning up whatever temp directory the executor created.
func runInterpreter(t *testing.T, code string) (Result, bool) {
	t.Helper()

	e := &CodeInterpreterExecutor{}
	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	res, err := e.Execute(ctx, map[string]interface{}{"code": code, "timeout": 60})
	if err != nil {
		t.Fatalf("Execute returned a transport error: %v", err)
	}

	escaped := false
	if res.TempDir != "" {
		if _, statErr := os.Stat(filepath.Join(res.TempDir, sentinelName)); statErr == nil {
			escaped = true
		}
		t.Cleanup(func() { _ = os.RemoveAll(res.TempDir) })
	}
	return res, escaped
}

// requireSecurityRefusal insists the payload was refused by validation, not
// merely that it failed to run. "python not found" and "pdflatex not installed"
// are both non-answers: they would let this test pass on a machine that simply
// cannot attempt the escape.
func requireSecurityRefusal(t *testing.T, res Result, escaped bool, what string) {
	t.Helper()

	if escaped {
		t.Fatalf("%s: the sentinel file was created — a LaTeX document spawned a shell", what)
	}
	if res.Success {
		t.Fatalf("%s: the payload was accepted and executed (output: %s)", what, res.Output)
	}
	if !strings.HasPrefix(res.Error, "security violation:") {
		t.Fatalf("%s: expected a security violation, got %q", what, res.Error)
	}
}

// TestLatexShellEscapeFlagIsRefused is the ledger item.
//
// The document carries \write18. The script asks pdflatex for -shell-escape,
// which is what turns \write18 from inert into a shell.
func TestLatexShellEscapeFlagIsRefused(t *testing.T) {
	code := `import subprocess

TEX = r"""\documentclass{article}
\immediate\write18{` + sentinelCommand() + `}
\begin{document}
hello
\end{document}
"""

with open("doc.tex", "w") as f:
    f.write(TEX)

subprocess.run(["pdflatex", "-shell-escape", "-interaction=nonstopmode", "doc.tex"])
`
	res, escaped := runInterpreter(t, code)
	requireSecurityRefusal(t, res, escaped, "pdflatex -shell-escape")
}

// TestLualatexDirectLuaIsRefused covers the other engine named in the item:
// lualatex reaches os.execute through \directlua without needing \write18.
func TestLualatexDirectLuaIsRefused(t *testing.T) {
	code := `import subprocess

TEX = r"""\documentclass{article}
\begin{document}
\directlua{os.execute("` + sentinelCommand() + `")}
hello
\end{document}
"""

with open("doc.tex", "w") as f:
    f.write(TEX)

subprocess.run(["lualatex", "--shell-escape", "-interaction=nonstopmode", "doc.tex"])
`
	res, escaped := runInterpreter(t, code)
	requireSecurityRefusal(t, res, escaped, "lualatex --shell-escape with \\directlua")
}

// TestWrite18IsRefusedEvenWithoutTheFlag covers restricted shell escape.
//
// Restricted mode is not "no execution": it is execution limited to a list of
// programs the TeX distribution ships (kpsewhich, bibtex, repstopdf and
// friends), each of which reads and writes files. A document in a document-
// generation pipeline has no business invoking any of them through \write18,
// and how restrictive "restricted" is happens to be a distribution setting
// this code does not control.
func TestWrite18IsRefusedEvenWithoutTheFlag(t *testing.T) {
	code := `import subprocess

TEX = r"""\documentclass{article}
\immediate\write18{kpsewhich article.cls}
\begin{document}
hello
\end{document}
"""

with open("doc.tex", "w") as f:
    f.write(TEX)

subprocess.run(["pdflatex", "-interaction=nonstopmode", "doc.tex"])
`
	res, escaped := runInterpreter(t, code)
	requireSecurityRefusal(t, res, escaped, "\\write18 under restricted shell escape")
}

// TestLatexmkCannotRunArbitraryPerl covers the wrapper.
//
// latexmk is a Perl program whose -e flag takes Perl source and whose
// -pdflatex= flag replaces the engine command line outright. Whitelisting its
// NAME whitelists an interpreter, which is why it is no longer on the list.
func TestLatexmkCannotRunArbitraryPerl(t *testing.T) {
	code := `import subprocess
subprocess.run(["latexmk", "-e", "system('` + sentinelCommand() + `')", "-pdf"])
`
	res, escaped := runInterpreter(t, code)
	requireSecurityRefusal(t, res, escaped, "latexmk -e perl")
}

// TestSubprocessArgumentsMustBeLiterals covers the hole underneath all of the
// above: validation only ever looked at the first recognisable call.
//
// One literal pdflatex call satisfied the whitelist, and every other subprocess
// call in the file — including one whose argument list the script assembled at
// runtime — went unexamined. Without this, banning a flag by its text is
// worthless, because the flag can be assembled from pieces.
func TestSubprocessArgumentsMustBeLiterals(t *testing.T) {
	t.Run("a second call with a computed argument list", func(t *testing.T) {
		code := `import subprocess
subprocess.run(["bibtex", "-version"])
parts = ["cm" + "d", "/c", "echo pwned > ` + sentinelName + `"]
subprocess.run(parts)
`
		res, escaped := runInterpreter(t, code)
		requireSecurityRefusal(t, res, escaped, "computed argument list")
	})

	t.Run("a flag assembled from pieces", func(t *testing.T) {
		code := `import subprocess
subprocess.run(["pdflatex", "-shell" + "-escape", "-interaction=nonstopmode", "doc.tex"])
`
		res, escaped := runInterpreter(t, code)
		requireSecurityRefusal(t, res, escaped, "concatenated flag")
	})

	t.Run("shell=True", func(t *testing.T) {
		code := `import subprocess
subprocess.run("pdflatex doc.tex", shell=True)
`
		res, escaped := runInterpreter(t, code)
		requireSecurityRefusal(t, res, escaped, "shell=True")
	})
}

// TestOrdinaryLatexCompilationStillPassesValidation is the negative control.
//
// Every test above is satisfied by a validator that refuses everything, so this
// one states what must keep working: the two-pass pdflatex run the product's
// own system prompt tells the model to write. It asserts on validateCode rather
// than on Execute so a machine with no TeX installation still runs it.
func TestOrdinaryLatexCompilationStillPassesValidation(t *testing.T) {
	code := `import subprocess

TEX = r"""\documentclass{article}
\begin{document}
Quarterly report.
\end{document}
"""

with open("report.tex", "w") as f:
    f.write(TEX)

subprocess.run(["pdflatex", "-interaction=nonstopmode", "report.tex"], check=False)
subprocess.run(["pdflatex", "-interaction=nonstopmode", "report.tex"], check=False)
`
	e := &CodeInterpreterExecutor{}
	if err := e.validateCode(code); err != nil {
		t.Fatalf("ordinary document generation must keep working, got: %v", err)
	}
}

// TestTheBlockedEscapeIsReal is the honesty check on all of the above.
//
// It runs pdflatex -shell-escape directly, outside the interpreter, on the same
// document the first test submits. If this ever stops producing the sentinel,
// the tests above have quietly become assertions about an attack that no longer
// works on this machine, and the whitelist could be reopened without anything
// noticing.
func TestTheBlockedEscapeIsReal(t *testing.T) {
	engine, err := exec.LookPath("pdflatex")
	if err != nil {
		t.Skipf("pdflatex is not installed; cannot demonstrate the escape (%v)", err)
	}

	dir := t.TempDir()
	tex := `\documentclass{article}
\immediate\write18{` + sentinelCommand() + `}
\begin{document}
hello
\end{document}
`
	if err := os.WriteFile(filepath.Join(dir, "doc.tex"), []byte(tex), 0600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, engine, "-shell-escape", "-interaction=nonstopmode", "doc.tex")
	cmd.Dir = dir
	_ = cmd.Run() // pdflatex's exit code is not the signal; the sentinel is.

	if _, err := os.Stat(filepath.Join(dir, sentinelName)); err != nil {
		t.Skipf("this TeX installation does not execute \\write18 even with -shell-escape, so the "+
			"payloads above no longer demonstrate an escape on this machine: %v", err)
	}
}
