// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestCodeRunReportSaysSoWhenNothingWasPrinted(t *testing.T) {
	silent := codeRunReport(nil, "", "", 0, "")
	var silentParsed map[string]interface{}
	if err := json.Unmarshal([]byte(silent), &silentParsed); err != nil {
		t.Fatalf("codeRunReport silent output is not valid JSON (%v): %s", err, silent)
	}
	if gotExit, ok := silentParsed["exit_code"].(float64); !ok || int(gotExit) != 0 {
		t.Errorf("exit_code = %v (present=%v), want 0", silentParsed["exit_code"], ok)
	}
	if gotStdout, ok := silentParsed["stdout"].(string); !ok || gotStdout != "" {
		t.Errorf("stdout = %q (present=%v), want empty string", gotStdout, ok)
	}
	if gotStderr, ok := silentParsed["stderr"].(string); !ok || gotStderr != "" {
		t.Errorf("stderr = %q (present=%v), want empty string", gotStderr, ok)
	}
	filesVal, ok := silentParsed["files"].([]interface{})
	if !ok || filesVal == nil || len(filesVal) != 0 {
		t.Errorf("files = %#v, want []", silentParsed["files"])
	}
	note, ok := silentParsed["note"].(string)
	if !ok || !strings.Contains(note, "printed nothing") {
		t.Errorf("note = %q (present=%v), want message containing \"printed nothing\"", note, ok)
	}

	printed := codeRunReport(nil, "42\n", "", 0, "")
	var printedParsed map[string]interface{}
	if err := json.Unmarshal([]byte(printed), &printedParsed); err != nil {
		t.Fatalf("codeRunReport printed output is not valid JSON (%v): %s", err, printed)
	}
	if got := printedParsed["stdout"]; got != "42\n" {
		t.Errorf("stdout = %#v, want \"42\\n\"", got)
	}
	if _, hasNote := printedParsed["note"]; hasNote {
		t.Errorf("expected no note when stdout is non-empty; got %s", printed)
	}
}

func requirePython(t *testing.T, exec *CodeInterpreterExecutor) {
	t.Helper()
	if _, err := exec.resolvePythonPath(); err != nil {
		t.Skipf("Python not available on this machine: %v", err)
	}
}

func TestCodeInterpreterSilentRunIsNotEmpty(t *testing.T) {
	exec := &CodeInterpreterExecutor{}
	requirePython(t, exec)

	res, err := exec.Execute(context.Background(), map[string]interface{}{
		"code": "x = 1",
	})
	if err != nil {
		t.Fatalf("Execute returned unexpected error: %v", err)
	}
	if !res.Success {
		t.Fatalf("Execute returned Success=false: %s", res.Error)
	}
	if res.TempDir != "" {
		t.Cleanup(func() { _ = os.RemoveAll(res.TempDir) })
	}

	if res.Output == `{"files":null}` {
		t.Fatalf("silent run returned bare %s; model is given no exit code, no empty stdout, and no note", res.Output)
	}
	if !strings.Contains(res.Output, `"note"`) {
		t.Fatalf("silent run Output missing `\"note\"`: %s", res.Output)
	}

	var parsed map[string]interface{}
	if err := json.Unmarshal([]byte(res.Output), &parsed); err != nil {
		t.Fatalf("Output is not valid JSON (%v): %s", err, res.Output)
	}
	if gotExit, ok := parsed["exit_code"].(float64); !ok || int(gotExit) != 0 {
		t.Errorf("exit_code = %v (present=%v), want 0", parsed["exit_code"], ok)
	}
	if gotStdout, ok := parsed["stdout"].(string); !ok || gotStdout != "" {
		t.Errorf("stdout = %q (present=%v), want empty string", gotStdout, ok)
	}
	if gotStderr, ok := parsed["stderr"].(string); !ok || gotStderr != "" {
		t.Errorf("stderr = %q (present=%v), want empty string", gotStderr, ok)
	}
	filesVal, ok := parsed["files"].([]interface{})
	if !ok || filesVal == nil || len(filesVal) != 0 {
		t.Errorf("files = %#v, want non-null empty array []", parsed["files"])
	}
}

func TestCodeInterpreterEchoesBareLastExpressionLikeANotebook(t *testing.T) {
	exec := &CodeInterpreterExecutor{}
	requirePython(t, exec)

	const wantDigest = "f6e1a784bc89c69a3c35ccae237959b4ab6c9caf64cefbc8acc9b63b75ec602a"
	res, err := exec.Execute(context.Background(), map[string]interface{}{
		"code": "import hashlib\nhex_digest = hashlib.sha256(b'rigrun').hexdigest()\nhex_digest",
	})
	if err != nil {
		t.Fatalf("Execute returned unexpected error: %v", err)
	}
	if !res.Success {
		t.Fatalf("Execute returned Success=false: %s", res.Error)
	}
	if res.TempDir != "" {
		t.Cleanup(func() { _ = os.RemoveAll(res.TempDir) })
	}

	var parsed map[string]interface{}
	if err := json.Unmarshal([]byte(res.Output), &parsed); err != nil {
		t.Fatalf("Output is not valid JSON (%v): %s", err, res.Output)
	}
	stdout, _ := parsed["stdout"].(string)
	if !strings.Contains(stdout, wantDigest) {
		t.Fatalf("stdout = %q, want bare last expression echoed containing %q (raw=%s)", stdout, wantDigest, res.Output)
	}
	if _, hasNote := parsed["note"]; hasNote {
		t.Fatalf("expected no printed-nothing note when bare last expression was echoed: %s", res.Output)
	}

	// Ensure print(...) returning None does NOT append "None"
	resPrint, err := exec.Execute(context.Background(), map[string]interface{}{
		"code": "print('exact-line')",
	})
	if err != nil {
		t.Fatalf("Execute print returned error: %v", err)
	}
	if resPrint.TempDir != "" {
		t.Cleanup(func() { _ = os.RemoveAll(resPrint.TempDir) })
	}
	var parsedPrint map[string]interface{}
	_ = json.Unmarshal([]byte(resPrint.Output), &parsedPrint)
	if got := strings.TrimSpace(parsedPrint["stdout"].(string)); got != "exact-line" {
		t.Fatalf("print() stdout = %q, want %q without trailing None", got, "exact-line")
	}
}
