// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/index"
)

// P1-4: the codebase index had no HTTP surface, so desktop and mobile could
// not reach it at all.
//
// These requests go through s.router, not through the handler functions
// directly. Route registration is the thing that was missing, and a test that
// calls s.handleCodebaseSearch by hand would pass with the route unregistered
// - which is exactly the failure mode being fixed.

func codebaseFixture(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	src := "package shop\n\n// Sprocket turns.\ntype Sprocket struct{}\n\n// NewSprocket builds one.\nfunc NewSprocket() *Sprocket { return &Sprocket{} }\n"
	if err := os.WriteFile(filepath.Join(root, "sprocket.go"), []byte(src), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(index.EnvDatabase, filepath.Join(t.TempDir(), "codebase.db"))
	t.Cleanup(index.CloseShared)
	index.CloseShared()
	return root
}

func TestCodebaseSearchRoute_ReturnsRealSymbols(t *testing.T) {
	root := codebaseFixture(t)
	s := NewServer(0)

	req := httptest.NewRequest(http.MethodGet, "/v1/codebase/search?q=NewSprocket&root="+root, nil)
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("GET /v1/codebase/search = %d, want 200. body: %s", w.Code, w.Body.String())
	}

	var resp CodebaseSearchResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (body %s)", err, w.Body.String())
	}
	if resp.Count != 1 || len(resp.Results) != 1 {
		t.Fatalf("count = %d, results = %d, want 1 each. body: %s", resp.Count, len(resp.Results), w.Body.String())
	}

	hit := resp.Results[0]
	if hit.Name != "NewSprocket" {
		t.Errorf("hit.Name = %q, want NewSprocket", hit.Name)
	}
	if hit.File != "sprocket.go" {
		t.Errorf("hit.File = %q, want sprocket.go", hit.File)
	}
	if hit.Line != 7 {
		t.Errorf("hit.Line = %d, want 7", hit.Line)
	}

	// Provenance travels with every response so a zero-match answer can never
	// be mistaken for a missing index.
	if resp.Status.FileCount != 1 || resp.Status.SymbolCount != 3 {
		t.Errorf("status = %+v, want 1 file / 3 symbols", resp.Status)
	}
	if resp.Status.Root != root {
		t.Errorf("status.Root = %q, want %q", resp.Status.Root, root)
	}
}

func TestCodebaseIndexRoute_ReportsCounts(t *testing.T) {
	root := codebaseFixture(t)
	s := NewServer(0)

	req := httptest.NewRequest(http.MethodPost, "/v1/codebase/index?root="+root, nil)
	w := httptest.NewRecorder()
	s.router.ServeHTTP(w, req)

	if w.Code != http.StatusOK {
		t.Fatalf("POST /v1/codebase/index = %d, want 200. body: %s", w.Code, w.Body.String())
	}
	var resp CodebaseIndexResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (body %s)", err, w.Body.String())
	}
	if resp.Status.FileCount != 1 || resp.Status.SymbolCount != 3 {
		t.Errorf("status = %+v, want 1 file / 3 symbols", resp.Status)
	}
	if resp.Status.LastIndexed == "" {
		t.Error("status.LastIndexed is empty after a successful index")
	}
}

// TestCodebaseRoutes_FailLoudlyOnEmptyRoot: no fallback. A root with no source
// gets an error status, not 200 with an empty result list.
func TestCodebaseRoutes_FailLoudlyOnEmptyRoot(t *testing.T) {
	codebaseFixture(t)
	empty := t.TempDir()
	s := NewServer(0)

	for _, tc := range []struct {
		name   string
		method string
		path   string
	}{
		{"index", http.MethodPost, "/v1/codebase/index?root=" + empty},
		{"search", http.MethodGet, "/v1/codebase/search?q=Anything&root=" + empty},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			s.router.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
			if w.Code < 400 {
				t.Fatalf("%s %s = %d, want an error status. body: %s", tc.method, tc.path, w.Code, w.Body.String())
			}
			if !codebaseBodyNamesRoot(w.Body.String(), empty) {
				t.Errorf("error body does not name the root that was indexed: %s", w.Body.String())
			}
		})
	}
}

// codebaseBodyNamesRoot reports whether an error body names the root that was
// indexed. It checks both separators plus the JSON-escaped form, because the
// body carries the path as the OS produced it.
func codebaseBodyNamesRoot(body, root string) bool {
	if strings.Contains(body, root) || strings.Contains(body, filepath.ToSlash(root)) {
		return true
	}
	if b, err := json.Marshal(root); err == nil {
		return strings.Contains(body, string(b[1:len(b)-1]))
	}
	return false
}
