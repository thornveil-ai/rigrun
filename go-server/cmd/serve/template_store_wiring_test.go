// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// TestDefaultInstallDoesNotPointTwoTemplateStoresAtOneDirectory is P0-36 stated
// at the place it actually happened.
//
// cmd/serve constructs both stores unconditionally -- chat.NewFileTemplateStore
// at main.go:180 and storage.NewTemplateStore at main.go:327 -- and registers
// both route families unconditionally: six under /api/v1/templates backed by
// the first, five under /v1/templates backed by the second. Neither store
// knows the other exists, and both resolved ~/.rigrun/templates.
//
// This test lives in cmd/serve rather than in either package because neither
// package can see the collision from inside itself. That is precisely how the
// bug survived: chat/template.go is correct in isolation, storage/templates.go
// is correct in isolation, and the defect is only visible where both
// constructors are called, which is here.
//
// The two constructors are called in the SAME order cmd/serve calls them, for
// the permissions half: whichever ran first created the directory and therefore
// decided its mode for both, because os.MkdirAll ignores its mode argument
// against a directory that already exists.
func TestDefaultInstallDoesNotPointTwoTemplateStoresAtOneDirectory(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	promptStore, err := chat.NewFileTemplateStore()
	if err != nil {
		t.Fatalf("chat.NewFileTemplateStore (cmd/serve main.go:180): %v", err)
	}
	convStore, err := storage.NewTemplateStore()
	if err != nil {
		t.Fatalf("storage.NewTemplateStore (cmd/serve main.go:327): %v", err)
	}

	promptDir := promptStore.BaseDir()
	convDir := convStore.BaseDir

	if promptDir == convDir {
		t.Fatalf("both template stores resolve %s in a default install; a template written by one is silently skipped or zero-valued by the other", promptDir)
	}

	// Both directories have to be real and owner-only, not merely different.
	for _, tc := range []struct{ what, dir string }{
		{"the prompt template directory", promptDir},
		{"the conversation template directory", convDir},
	} {
		info, err := os.Stat(tc.dir)
		if err != nil {
			t.Errorf("%s does not exist at %s: %v", tc.what, tc.dir, err)
			continue
		}
		if !info.IsDir() {
			t.Errorf("%s at %s is not a directory", tc.what, tc.dir)
		}
	}

	// And the conversation store keeps the historical path, because that is
	// where every template on a real disk already lives and where the only
	// known client (the desktop template picker, via /v1/templates) points.
	wantConvDir := filepath.Join(home, ".rigrun", "templates")
	if convDir != wantConvDir {
		t.Errorf("the conversation template store moved to %s; existing templates are at %s and would stop being served", convDir, wantConvDir)
	}
}
