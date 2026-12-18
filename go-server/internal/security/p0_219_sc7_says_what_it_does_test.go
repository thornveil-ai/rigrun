// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// FINISH.md P0-219 -- "SC-7 ENFORCES, OR THE PRODUCT SAYS IT DOES NOT."
//
// The row's acceptance is a disjunction and only one half was ever in reach.
// Enforcing is blocked by three things this row does not own ([[P0-229]],
// [[P0-230]] and the allow-list gap), and turning enforcement on before them
// would break the product rather than protect it: the enforcement point covers
// internal/llm and internal/updater but not internal/cloud, internal/tools/web
// or internal/discovery/probe, all of which set their own Transport -- so it
// fails CLOSED on local egress and stays fail-OPEN on the third-party egress
// SC-7 exists for.
//
// So the product says it does not. README.md's SC-7 row read "Network
// isolation modes, air-gapped operation" -- an unqualified implementation
// claim for a mechanism registered DORMANT -- while `BoundaryStats.
// TransportEnforced` reported the truth at runtime. The runtime was honest and
// the document was not.
//
// This test is what keeps the two together, and it is deliberately TWO-SIDED,
// because both drifts are real:
//
//	* if the README claim comes back while the transport is still dormant,
//	  the document is lying again;
//	* if somebody WIRES the transport up and leaves the README saying it is
//	  not enforced, the document is wrong in the other direction -- and that
//	  is the more dangerous one, because a reader would under-trust a control
//	  that had started working and nobody would look.
//
// WHAT IT CANNOT SEE: it reads a source file and a document. It does not drive
// an outbound request, so it proves the WIRING is absent, not that no other
// mechanism anywhere blocks egress. The classification egress ceiling
// (EGRESS_BLOCKED ... reason=ac4_ceiling, internal/tools) genuinely does refuse
// outbound calls and is named in the corrected README row as the separate
// control it is.

func readmePath(t *testing.T) string {
	t.Helper()
	dir, err := filepath.Abs(".")
	if err != nil {
		t.Fatalf("abs: %v", err)
	}
	for i := 0; i < 8; i++ {
		if _, err := os.Stat(filepath.Join(dir, "go-server", "go.mod")); err == nil {
			return filepath.Join(dir, "docs", "compliance", "README-SECURITY-NOTES.md")
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	t.Fatalf("COULD NOT CHECK: no repository root found above the package directory")
	return ""
}

// transportIsWired reports whether anything in the product calls
// MonitorConnections, which is the only caller of EnforceTransport, which is
// the only thing that installs BoundaryTransport. So "is SC-7 enforced at the
// transport" reduces to "does anything call MonitorConnections".
//
// It reads source rather than calling EnforceTransport, because calling it
// would BE the wiring this function exists to detect the absence of.
//
// THE FIRST VERSION OF THIS FUNCTION WAS WRONG, and the falsification is what
// found it: it skipped every line beginning with `func `, to ignore the
// declaration, and a one-line wrapper --
//
//	func (b *BoundaryProtection) wireItUp() { b.MonitorConnections() }
//
// -- begins with `func ` and calls it. The planted wiring went undetected and
// the test reported clean. The declaration is now excluded BY ITS OWN TEXT
// rather than by a shape that a caller can also have, and the scan covers the
// whole non-test tree rather than one file, because a caller may live in any
// package.
func transportIsWired(t *testing.T) bool {
	t.Helper()

	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("COULD NOT CHECK: %v", err)
	}
	const decl = "func (b *BoundaryProtection) MonitorConnections()"

	callers := 0
	scanned := 0
	walkErr := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return nil
		}
		if info.IsDir() {
			if name := info.Name(); name == "vendor" || name == "testdata" || name == ".git" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			return nil
		}
		scanned++
		for _, line := range strings.Split(strings.ReplaceAll(string(raw), "\r\n", "\n"), "\n") {
			trimmed := strings.TrimSpace(line)
			if strings.HasPrefix(trimmed, "//") || strings.HasPrefix(trimmed, "*") {
				continue
			}
			if !strings.Contains(trimmed, "MonitorConnections(") {
				continue
			}
			if strings.Contains(trimmed, decl) {
				continue // the declaration itself
			}
			callers++
		}
		return nil
	})
	if walkErr != nil || scanned < 50 {
		t.Fatalf("COULD NOT CHECK: the walk of %s scanned %d file(s) (err=%v). "+
			"A scan that found almost nothing has not found the tree clean.", root, scanned, walkErr)
	}
	return callers > 0
}

func TestP0_219_TheSC7ClaimMatchesTheWiring(t *testing.T) {
	wired := transportIsWired(t)

	raw, err := os.ReadFile(readmePath(t))
	if err != nil {
		t.Fatalf("COULD NOT CHECK: README.md is unreadable (%v)", err)
	}
	text := string(raw)

	const row = "| SC-7 | Boundary Protection |"
	i := strings.Index(text, row)
	if i < 0 {
		t.Fatalf("COULD NOT CHECK: README.md has no `%s` row, so this measured nothing", row)
	}
	end := strings.IndexByte(text[i:], '\n')
	if end < 0 {
		end = len(text) - i
	}
	claim := text[i : i+end]

	const disclaimer = "transport-level boundary is NOT enforced"

	switch {
	case !wired && !strings.Contains(claim, disclaimer):
		t.Errorf("README.md's SC-7 row does not say the transport-level boundary is "+
			"unenforced, and nothing calls MonitorConnections, so it is not enforced.\n"+
			"row: %s\n\n"+
			"P0-219's acceptance is \"SC-7 enforces, or the product says it does not\". "+
			"BoundaryStats.TransportEnforced already reports this truthfully at runtime; "+
			"this row is the document catching up.", claim)
	case wired && strings.Contains(claim, disclaimer):
		t.Errorf("something now calls MonitorConnections, so BoundaryTransport IS installed, "+
			"but README.md's SC-7 row still says the transport-level boundary is not "+
			"enforced.\nrow: %s\n\n"+
			"This is the drift in the dangerous direction: a control that started working "+
			"while the document tells readers to disregard it. Before rewriting this row, "+
			"check the three blockers P0-219 names -- enabling enforcement fails CLOSED on "+
			"local egress and stays fail-OPEN on the cloud egress unless internal/cloud, "+
			"internal/tools/web.go and internal/discovery/probe.go were moved onto the "+
			"shared transport too.", claim)
	}
}

// TestP0_219_TransportEnforcedReportsTheSameFact checks the RUNTIME half, which
// is the one that was already honest, so that the document and the API cannot
// come apart after this row closes.
func TestP0_219_TransportEnforcedReportsTheSameFact(t *testing.T) {
	// http.DefaultTransport is process-global. This test only READS it and
	// installs nothing, which is what keeps it from becoming the wiring it is
	// asserting the absence of.
	_, installed := http.DefaultTransport.(*BoundaryTransport)
	if installed {
		t.Skip("a BoundaryTransport is installed on http.DefaultTransport in this test " +
			"process, so the default state cannot be observed here")
	}

	b := NewBoundaryProtection()
	if b == nil {
		t.Fatal("COULD NOT CHECK: NewBoundaryProtection returned nil")
	}
	stats := b.GetStats()
	if stats.TransportEnforced {
		t.Errorf("BoundaryStats.TransportEnforced is true while no BoundaryTransport is "+
			"installed on http.DefaultTransport. That field is the runtime half of "+
			"P0-219's claim and it is the half that has always been honest; if it starts "+
			"agreeing with the old README text instead of with the wiring, the product "+
			"has no truthful report of SC-7 left. stats=%+v", stats)
	}
}
