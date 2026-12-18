// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// sse_subpackage_census_test.go — P0-212.
//
// THE REASON THIS FILE EXISTS. sse_path_census_test.go scans ONE directory:
// package server. Two of the three SSE handlers P0-212 had to fix —
// sandboxapi.handleSandboxExecStream and imagegenapi.handleImageGenGenerate —
// live in sibling packages under internal/server/, so the census that was
// written to make an unclassified handler impossible could not see them and
// reported a clean bill of health while they had no liveness at all.
//
// That is a worse failure than the one the original census fixed. The chat
// handler was unclassified and nobody had looked; these two were unclassified
// AND a test asserted that everything was classified. A census whose scope is
// narrower than the thing it certifies is a rubber stamp.
//
// They were also unreachable from the fix, not merely overlooked: beginSSEStream
// and extendSSEDeadline were unexported, so no amount of diligence inside
// package server could have armed them. The mechanism moved to
// internal/streaming (ExtendWriteDeadline / BeginStream) for that reason, and
// package server's helpers delegate to it — one implementation, two spellings,
// both recognised by the scanner.

package server

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// armedSubpackageSSEHandlers stream and take themselves off the absolute
// http.Server.WriteTimeout by calling streaming.BeginStream.
var armedSubpackageSSEHandlers = map[string]string{
	"handleSandboxExecStream": "POST /v1/sandbox/{id}/exec/stream — a code execution allowed to run 300s (P0-212)",
	"handleImageGenGenerate":  "POST /v1/imagegen/generate — a diffusion run bounded by generationTimeout (P0-212)",
}

// unarmedSubpackageSSEHandlers stream WITHOUT arming, and are therefore capped
// at the absolute serverWriteTimeout however healthy they are. Each entry is a
// KNOWN DEFECT with a stated consequence, not an exemption.
var unarmedSubpackageSSEHandlers = map[string]string{}

// serviceSubpackages are the directories this census covers: every immediate
// subdirectory of the package server directory that contains Go source.
//
// Derived from the filesystem rather than listed, for the same reason the
// original census parses source rather than reading a registry: a package that
// forgets to add itself to a list is precisely the failure being guarded
// against.
func serviceSubpackages(t *testing.T) []string {
	t.Helper()

	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("reading the package directory: %v", err)
	}

	var dirs []string
	for _, e := range entries {
		if !e.IsDir() || strings.HasPrefix(e.Name(), ".") || e.Name() == "testdata" {
			continue
		}
		files, readErr := os.ReadDir(e.Name())
		if readErr != nil {
			t.Fatalf("reading %s: %v", e.Name(), readErr)
		}
		for _, f := range files {
			if !f.IsDir() && strings.HasSuffix(f.Name(), ".go") {
				dirs = append(dirs, e.Name())
				break
			}
		}
	}
	sort.Strings(dirs)
	return dirs
}

// TestEverySSEPathInTheServiceSubpackagesIsClassified is the census for the
// directories the original one could not see.
func TestEverySSEPathInTheServiceSubpackagesIsClassified(t *testing.T) {
	t.Parallel()

	dirs := serviceSubpackages(t)
	if len(dirs) == 0 {
		// Loudly: a census that scanned nothing must fail, not pass. This is
		// the exact assertion the original census makes, and the exact thing
		// its own directory-scoped scan could not make about these packages.
		t.Fatal("no service subpackages found — the scanner is broken, not the tree")
	}

	var (
		unclassified []string
		scanned      int
	)
	for _, dir := range dirs {
		for _, fn := range sseHandlersInPackage(t, dir) {
			scanned++
			where := filepath.ToSlash(filepath.Join(dir, fn.file)) + ":" + itoa(fn.line)

			_, armed := armedSubpackageSSEHandlers[fn.name]
			_, unarmed := unarmedSubpackageSSEHandlers[fn.name]
			switch {
			case armed && unarmed:
				t.Errorf("%s is listed both as armed and as unarmed", fn.name)
			case armed && !fn.callsBeginSSEStream:
				t.Errorf("%s is listed as arming its write deadline but does not call "+
					"streaming.BeginStream.\n  %s\n"+
					"  Its stream now dies at the absolute WriteTimeout no matter how well it is going.",
					fn.name, where)
			case unarmed && fn.callsBeginSSEStream:
				t.Errorf("%s now arms its write deadline — move it from "+
					"unarmedSubpackageSSEHandlers to armedSubpackageSSEHandlers.\n  %s",
					fn.name, where)
			case !armed && !unarmed:
				unclassified = append(unclassified, fn.name+"  ("+where+")")
			}
		}
	}

	if scanned == 0 {
		t.Fatalf("scanned %d subpackage(s) and found no streaming handler in any of them — "+
			"sandboxapi and imagegenapi both have one, so the scanner is not working", len(dirs))
	}

	if len(unclassified) > 0 {
		sort.Strings(unclassified)
		t.Errorf("%d streaming handler(s) in the service subpackages are in neither list:\n  %s\n\n"+
			"Decide, do not skip. Either call streaming.BeginStream so the stream outlives the\n"+
			"absolute %v WriteTimeout, or add it to unarmedSubpackageSSEHandlers with the\n"+
			"consequence spelled out.",
			len(unclassified), strings.Join(unclassified, "\n  "), serverWriteTimeout)
	}
}

// TestSubpackageCensusListsOnlyHandlersThatExist keeps the lists from rotting
// into a record of handlers that were renamed or deleted.
func TestSubpackageCensusListsOnlyHandlersThatExist(t *testing.T) {
	t.Parallel()

	present := map[string]bool{}
	for _, dir := range serviceSubpackages(t) {
		for _, fn := range sseHandlersInPackage(t, dir) {
			present[fn.name] = true
		}
	}

	for _, list := range []struct {
		name    string
		entries map[string]string
	}{
		{"armedSubpackageSSEHandlers", armedSubpackageSSEHandlers},
		{"unarmedSubpackageSSEHandlers", unarmedSubpackageSSEHandlers},
	} {
		for name := range list.entries {
			if !present[name] {
				t.Errorf("%s names %q, which is no longer a streaming handler in any service subpackage",
					list.name, name)
			}
		}
	}
}

// TestEverySubpackageSSEWriterRearmsTheDeadline is the other half.
//
// Arming alone is worse than doing nothing: it replaces a 300-second absolute
// cap with a 90-second window, and a stream that never rearms that window dies
// SOONER than it did before. So every frame writer in these packages has to
// roll the deadline forward.
func TestEverySubpackageSSEWriterRearmsTheDeadline(t *testing.T) {
	t.Parallel()

	var (
		offenders []string
		scanned   int
	)
	for _, dir := range serviceSubpackages(t) {
		for _, fn := range sseWritersInPackage(t, dir) {
			scanned++
			if fn.rearms {
				continue
			}
			offenders = append(offenders,
				fn.name+"  ("+filepath.ToSlash(filepath.Join(dir, fn.file))+":"+itoa(fn.line)+")")
		}
	}

	if scanned == 0 {
		t.Fatal("no SSE writers found in any service subpackage — the scanner is broken, not the tree")
	}

	if len(offenders) > 0 {
		sort.Strings(offenders)
		t.Errorf("%d function(s) write SSE frames without rolling the write deadline forward:\n  %s\n\n"+
			"Call streaming.ExtendWriteDeadline(w) before the write. A stream whose handler arms a\n"+
			"%v window and then stops rearming it dies SOONER than one that never touched the\n"+
			"deadline at all.",
			len(offenders), strings.Join(offenders, "\n  "), SSEWriteWindow)
	}
}
