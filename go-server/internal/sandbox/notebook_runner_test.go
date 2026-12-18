// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"strings"
	"testing"
)

func TestSandboxExecuteCodeEchoesBareLastPythonExpression(t *testing.T) {
	args := buildContainerExecArgs("cid123", "python3", ".py", "/workspace/script.py")
	if len(args) < 5 || args[2] != "python3" || args[3] != "-c" || args[len(args)-1] != "/workspace/script.py" {
		t.Fatalf("expected python3 -c <runner> /workspace/script.py, got %v", args)
	}

	mgr := NewManager(DefaultManagerConfig())
	t.Cleanup(mgr.Cleanup)

	sb, err := mgr.CreateSandbox("i7_notebook_echo", "UNCLASSIFIED", DefaultSandboxConfig())
	if err != nil {
		t.Skipf("sandbox image unavailable (%v); skipping live container bare-expression test", err)
	}
	defer func() { _ = mgr.StopSandbox(sb.ID) }()

	const wantDigest = "f6e1a784bc89c69a3c35ccae237959b4ab6c9caf64cefbc8acc9b63b75ec602a"
	res, err := mgr.ExecuteCode(sb.ID, ExecRequest{
		Language: "python",
		Code:     "import hashlib\nhex_digest = hashlib.sha256(b'rigrun').hexdigest()\nhex_digest",
		Timeout:  15,
	})
	if err != nil {
		t.Fatalf("ExecuteCode failed: %v", err)
	}
	if res.ExitCode != 0 {
		t.Fatalf("ExitCode = %d, stderr = %s", res.ExitCode, res.Stderr)
	}
	if !strings.Contains(res.Stdout, wantDigest) {
		t.Fatalf("Stdout = %q, want echoed digest %q", res.Stdout, wantDigest)
	}
}
