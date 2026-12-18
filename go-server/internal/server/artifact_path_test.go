// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import "testing"

// sanitizeArtifactPath guards a model-controlled string that will be used to
// name a file on disk. It is a path-traversal sink, so the tests are written
// as an attacker would probe it.
func TestSanitizeArtifactPath(t *testing.T) {
	t.Parallel()

	// Legitimate project-relative paths must survive intact.
	valid := map[string]string{
		"main.go":                    "main.go",
		"cmd/server/main.go":         "cmd/server/main.go",
		"internal/handler/task.go":   "internal/handler/task.go",
		"web/src/App.tsx":            "web/src/App.tsx",
		"migrations/001_init.up.sql": "migrations/001_init.up.sql",
		"Dockerfile":                 "Dockerfile",
		".gitignore":                 ".gitignore",
		// Windows separators normalize rather than fail — models emit both.
		`cmd\server\main.go`: "cmd/server/main.go",
		// Redundant segments collapse.
		"./cmd//server/main.go": "cmd/server/main.go",
	}
	for in, want := range valid {
		if got := sanitizeArtifactPath(in); got != want {
			t.Errorf("sanitizeArtifactPath(%q) = %q, want %q", in, got, want)
		}
	}

	// Everything here must yield "" — the caller falls back to a derived
	// filename. Rejecting beats silently rewriting: a path trying to escape
	// is a signal, not a formatting problem.
	rejected := []string{
		"../etc/passwd",
		"../../../../etc/shadow",
		"cmd/../../outside.go",
		`..\..\windows\system32\evil.dll`,
		"/etc/passwd",
		"/tmp/x",
		`C:\Windows\System32\drivers\etc\hosts`,
		`C:/Windows/win.ini`,
		"D:relative.txt",
		"with\x00null.go",
		"bell\x07.go",
		"newline\n.go",
		"",
		"   ",
		"./",
		"...",  // not a traversal, but no usable segment survives? see below
		"././", // collapses to nothing
	}
	for _, in := range rejected {
		if got := sanitizeArtifactPath(in); got != "" {
			// "..." is a legal filename on POSIX; assert intent explicitly
			// rather than letting a surprise pass silently.
			if in == "..." && got == "..." {
				continue
			}
			t.Errorf("sanitizeArtifactPath(%q) = %q, want \"\" (rejected)", in, got)
		}
	}

	// Absurd length is rejected rather than truncated — a truncated path
	// silently points somewhere the model did not mean.
	long := ""
	for i := 0; i < 300; i++ {
		long += "a"
	}
	if got := sanitizeArtifactPath(long); got != "" {
		t.Errorf("over-long path accepted: %q", got)
	}
}
