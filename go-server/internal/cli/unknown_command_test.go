// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// unknown_command_test.go - P3-196.
//
// THE DEFECT, MEASURED. On a consented machine, the real binary:
//
//	$ rigrun serve
//	The full-screen terminal UI was retired; this is 'rigrun chat'. Run 'rigrun
//	help' for the full command list, or use the RigRun desktop app for rich chat.
//
//	rigrun interactive chat
//	──────────────────────────────
//	...
//	$ echo $?
//	0
//
// `serve` has never been a rigrun command. It sat in INSTALL.md for months
// because it APPEARED to work — something happened and the status was 0 — and
// no gate catches a documented command that works.
//
// WHY THE FIRST HALF WAS NOT ENOUGH. Parse() already returned CmdUnknown for an
// unrecognised word rather than CmdTUI. main.go had no case for it, so it fell
// into `default:`, and `default:` called runDefault, which started the chat.
// runDefault DID carry a typo check, but it only refused when SuggestCommand
// found a command within two edits: "doktor" was caught, "serve" was not. A
// refusal that depends on the typo being close enough is not a refusal.
//
// THREE HALVES, AND EACH ONE IS A PLACE THE FIX CAN COME APART: the parser must
// classify, the dispatch must route, and the process must exit non-zero. The
// tests below assert them separately because the defect lived in the seam.
package cli

import (
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The parser classifies an unrecognised word, including one no suggestion can
// reach. "serve" is the measured case: nothing in validCommands is within the
// edit distance SuggestCommand allows, which is exactly why the old
// suggestion-shaped guard let it through.
func TestParseClassifiesAnUnknownCommand(t *testing.T) {
	original := os.Args
	t.Cleanup(func() { os.Args = original })

	for _, word := range []string{"serve", "hello", "doktor"} {
		os.Args = []string{"rigrun", word}
		cmd, args := Parse()
		if cmd != CmdUnknown {
			t.Fatalf("`rigrun %s` parsed as %v, want CmdUnknown — an unrecognised "+
				"word that reaches any other command opens a session and exits 0", word, cmd)
		}
		if len(args.Raw) == 0 || args.Raw[0] != word {
			t.Fatalf("`rigrun %s` lost the word it refused; Raw=%v — the refusal "+
				"has to be able to name what was typed", word, args.Raw)
		}
	}

	// The control: a real command must not be swept into the refusal.
	os.Args = []string{"rigrun", "doctor"}
	if cmd, _ := Parse(); cmd == CmdUnknown {
		t.Fatal("`rigrun doctor` was classified as unknown; the refusal is over-broad")
	}
}

// HandleUnknown refuses, names the word, and carries the usage exit code.
//
// The exit CODE is asserted here rather than only in the process test because
// the categorised codes in errors.go exist so a script can tell "you typed it
// wrong" (2) from "the command ran and failed" (6). An unknown command that
// returned a bare error would land in ExitGeneralError and lose that.
func TestHandleUnknownRefusesAndNamesTheWord(t *testing.T) {
	err := HandleUnknown(Args{Raw: []string{"serve"}})
	if err == nil {
		t.Fatal("HandleUnknown returned nil for `serve`; a command that does not " +
			"exist must not succeed")
	}
	if !strings.Contains(err.Error(), "serve") {
		t.Fatalf("the refusal does not name what was typed: %q", err.Error())
	}
	if code := GetExitCode(err); code != ExitUsageError {
		t.Fatalf("GetExitCode(unknown command) = %d, want ExitUsageError (%d)", code, ExitUsageError)
	}

	// A near miss says what was probably meant. This is the part that already
	// worked and must survive the move out of runDefault.
	err = HandleUnknown(Args{Raw: []string{"doktor"}})
	if err == nil || !strings.Contains(err.Error(), "doctor") {
		t.Fatalf("`doktor` did not suggest `doctor`: %v", err)
	}
}

// main.go ROUTES CmdUnknown, and does not route it into the chat.
//
// A source check, for the reason TestEveryCommandDispatchChecksItsError is one:
// the defect was an OMISSION — a missing case in a switch of thirty — and the
// suite was green throughout. The behavioural test below cannot run under
// -short because it compiles the binary, so this is the half that catches a
// re-deletion in a one-second run.
func TestMainDispatchesUnknownCommand(t *testing.T) {
	root := moduleRootForExitTest(t)
	source, err := os.ReadFile(filepath.Join(root, "main.go"))
	if err != nil {
		t.Fatalf("reading main.go: %v", err)
	}
	body := string(source)

	if !regexp.MustCompile(`case cli\.CmdUnknown:`).MatchString(body) {
		t.Fatal("main.go has no `case cli.CmdUnknown:` — Parse classifies the word " +
			"and nothing acts on the classification, so it falls to `default:` and " +
			"opens a chat session (P3-196)")
	}
	if !regexp.MustCompile(`case cli\.CmdUnknown:(?s).{0,900}?exitOnError\(cli\.HandleUnknown\(`).MatchString(body) {
		t.Fatal("main.go's CmdUnknown arm does not reach exitOnError(cli.HandleUnknown(...)); " +
			"a refusal whose error is discarded still exits 0")
	}

	// runDefault must not carry a second, weaker copy of the refusal. Two
	// implementations of \"is this a command\" is how the strict one gets
	// bypassed by the lenient one, which is what happened: the suggestion-based
	// check in runDefault was the only guard and it passed `serve`.
	runDefault := body[strings.Index(body, "func runDefault("):]
	if strings.Contains(runDefault, "SuggestCommand(") {
		t.Fatal("runDefault still calls SuggestCommand — the typo guard moved to " +
			"cli.HandleUnknown, and leaving a copy here restores the path where a " +
			"word too far from any command falls through into the chat")
	}
}

// The acceptance criterion literally: the real binary refuses and fails.
//
// It compiles the binary and reads the real exit status, because everything
// between HandleUnknown's error and the process's status — the dispatch arm,
// exitOnError, GetExitCode — is a link this defect actually lived in. HOME and
// USERPROFILE are redirected at the child so it cannot reach the developer's
// ~/.rigrun; AC-8 blocks every command until consent is recorded, and it blocks
// with a non-zero status, which would make this test pass for the wrong reason.
func TestUnknownCommandProcessExitsNonZeroAndStartsNoChat(t *testing.T) {
	if testing.Short() {
		t.Skip("compiles the rigrun binary; skipped under -short")
	}

	root := moduleRootForExitTest(t)
	bin := filepath.Join(t.TempDir(), "rigrun-p3-196.exe")
	build := exec.Command("go", "build", "-o", bin, ".")
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building the rigrun binary: %v\n%s", err, out)
	}

	home := t.TempDir()
	childEnv := append(os.Environ(), "HOME="+home, "USERPROFILE="+home)

	consent := exec.Command(bin, "consent", "accept")
	consent.Env = childEnv
	if out, err := consent.CombinedOutput(); err != nil {
		t.Fatalf("recording consent in the scratch home: %v\n%s", err, out)
	}

	// `serve` on purpose: the word from the row, and the one no suggestion
	// reaches. `hello` covers the ordinary case of a person typing a question.
	for _, word := range []string{"serve", "hello"} {
		cmd := exec.Command(bin, word)
		cmd.Env = childEnv
		cmd.Stdin = strings.NewReader("")
		out, _ := cmd.CombinedOutput()
		got := string(out)

		if code := cmd.ProcessState.ExitCode(); code == 0 {
			t.Fatalf("`rigrun %s` exited 0.\n"+
				"That is how `rigrun serve` survived in INSTALL.md: it did something, "+
				"so nothing could tell it was wrong (P3-196).\noutput:\n%s", word, got)
		} else if code != ExitUsageError {
			t.Errorf("`rigrun %s` exited %d, want ExitUsageError (%d) — a script "+
				"cannot tell a typo from a failed security check\noutput:\n%s",
				word, code, ExitUsageError, got)
		}
		if strings.Contains(got, "rigrun interactive chat") ||
			strings.Contains(got, "The full-screen terminal UI was retired") {
			t.Fatalf("`rigrun %s` opened a chat session:\n%s", word, got)
		}
		if !strings.Contains(got, word) {
			t.Errorf("`rigrun %s` refused without naming what was typed:\n%s", word, got)
		}
	}

	// The control: a bare `rigrun` still opens the chat. Point it at a local
	// stub Ollama so the control exercises the chat startup path even on CI
	// runners with no Ollama daemon installed.
	fakeOllama := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/tags":
			_, _ = w.Write([]byte(`{"models":[]}`))
		default:
			_, _ = w.Write([]byte(`{"version":"0.5.0"}`))
		}
	}))
	t.Cleanup(fakeOllama.Close)

	bare := exec.Command(bin, "--quiet")
	bare.Env = append(childEnv, "RIGRUN_OLLAMA_URL="+fakeOllama.URL)
	bare.Stdin = strings.NewReader("/quit\n")
	bareOut, _ := bare.CombinedOutput()
	if code := bare.ProcessState.ExitCode(); code != 0 {
		t.Fatalf("a bare `rigrun` now exits %d; the refusal caught the default path too\noutput:\n%s",
			code, bareOut)
	}
}
