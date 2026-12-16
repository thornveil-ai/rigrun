// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package index

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeFixture(t *testing.T) string {
	t.Helper()
	root := t.TempDir()
	src := "package shop\n\n// Gadget is sold.\ntype Gadget struct{}\n\n// NewGadget builds one.\nfunc NewGadget() *Gadget { return &Gadget{} }\n"
	if err := os.WriteFile(filepath.Join(root, "gadget.go"), []byte(src), 0o600); err != nil {
		t.Fatal(err)
	}
	return root
}

func useShared(t *testing.T, root string) {
	t.Helper()
	t.Setenv(EnvRoot, root)
	t.Setenv(EnvDatabase, filepath.Join(t.TempDir(), "codebase.db"))
	t.Cleanup(CloseShared)
	CloseShared()
}

// TestShared_ReturnsSameInstance: the registry exists so that one SQLite file
// has exactly one writer. Handing out two indexes for one root would put two
// writers on it.
func TestShared_ReturnsSameInstance(t *testing.T) {
	root := writeFixture(t)
	useShared(t, root)

	a, err := Shared(root)
	if err != nil {
		t.Fatalf("Shared: %v", err)
	}
	b, err := Shared(root)
	if err != nil {
		t.Fatalf("Shared (second call): %v", err)
	}
	if a != b {
		t.Errorf("Shared returned two different indexes for the same root")
	}

	// An empty root resolves through RIGRUN_CODEBASE_ROOT to the same index.
	c, err := Shared("")
	if err != nil {
		t.Fatalf("Shared(\"\"): %v", err)
	}
	if c != a {
		t.Errorf("Shared(\"\") did not resolve to RIGRUN_CODEBASE_ROOT's index")
	}
}

// TestEnsureFresh_IndexesOnDemand: a never-indexed repository must index
// itself on first read, so nothing in the product has to remember to call
// Index() first. Forgetting to call it is precisely why this was dead.
func TestEnsureFresh_IndexesOnDemand(t *testing.T) {
	root := writeFixture(t)
	useShared(t, root)

	idx, err := Shared(root)
	if err != nil {
		t.Fatalf("Shared: %v", err)
	}
	if idx.IsIndexed() {
		t.Fatal("index reports itself indexed before anything indexed it")
	}
	if err := idx.EnsureFresh(context.Background(), DefaultRefresh); err != nil {
		t.Fatalf("EnsureFresh: %v", err)
	}

	results, err := idx.Search("NewGadget", nil)
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if len(results) != 1 {
		t.Fatalf("Search(NewGadget) returned %d results, want 1", len(results))
	}
	if results[0].Line != 7 {
		t.Errorf("NewGadget reported at line %d, want 7", results[0].Line)
	}
}

// TestEnsureFresh_EmptyRootIsAnError: indexing a directory with no parseable
// source is a configuration failure, not an empty success.
func TestEnsureFresh_EmptyRootIsAnError(t *testing.T) {
	root := t.TempDir()
	useShared(t, root)

	idx, err := Shared(root)
	if err != nil {
		t.Fatalf("Shared: %v", err)
	}
	err = idx.EnsureFresh(context.Background(), DefaultRefresh)
	if err == nil {
		t.Fatal("EnsureFresh over an empty root succeeded; want ErrIndexEmpty")
	}
	if !errors.Is(err, ErrIndexEmpty) {
		t.Errorf("EnsureFresh error = %v, want ErrIndexEmpty", err)
	}
}

// TestIndex_CancelledWalkIsNotACompleteIndex.
//
// Index() used to special-case context.Canceled out of the walk error, then
// fall through and COMMIT whatever it had visited, stamping last_full_index on
// it. A run cancelled after ten of a thousand files therefore reported itself
// as a complete index, and every later search silently missed the rest. This
// is the same silent-degradation shape as the nil-index fallback, one layer
// down.
func TestIndex_CancelledWalkIsNotACompleteIndex(t *testing.T) {
	root := writeFixture(t)
	useShared(t, root)

	idx, err := Shared(root)
	if err != nil {
		t.Fatalf("Shared: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	if err := idx.Index(ctx); err == nil {
		t.Fatal("Index with a cancelled context succeeded; want an error")
	} else if !errors.Is(err, context.Canceled) {
		t.Errorf("Index error = %v, want it to wrap context.Canceled", err)
	}

	if idx.IsIndexed() {
		t.Error("a cancelled index marked the codebase as indexed")
	}
	if got := idx.Stats().FileCount; got != 0 {
		t.Errorf("a cancelled index recorded %d files; want 0", got)
	}
}

// TestSharedConfig_EnvOverrides documents the configuration surface: every
// knob is an environment variable with a working default, and none of them
// requires reading source to discover.
func TestSharedConfig_EnvOverrides(t *testing.T) {
	root := t.TempDir()

	t.Run("defaults", func(t *testing.T) {
		cfg, err := SharedConfig(root)
		if err != nil {
			t.Fatalf("SharedConfig: %v", err)
		}
		if cfg.Root != root {
			t.Errorf("Root = %q, want %q", cfg.Root, root)
		}
		if strings.HasPrefix(cfg.DatabasePath, root) {
			t.Errorf("default database %q lives inside the indexed repository", cfg.DatabasePath)
		}
		if cfg.MaxFileSize != 10*1024*1024 {
			t.Errorf("MaxFileSize = %d, want 10MB", cfg.MaxFileSize)
		}
		// A single @codebase mention must not leave a permanent background
		// poll running over the user's repository.
		if cfg.EnableWatch {
			t.Error("filesystem watching is on by default; it must be opt-in via " + EnvWatch)
		}
		if Refresh() != DefaultRefresh {
			t.Errorf("Refresh() = %v, want %v", Refresh(), DefaultRefresh)
		}
		if Timeout() != DefaultTimeout {
			t.Errorf("Timeout() = %v, want %v", Timeout(), DefaultTimeout)
		}
	})

	t.Run("overrides", func(t *testing.T) {
		t.Setenv(EnvDatabase, filepath.Join(t.TempDir(), "custom.db"))
		t.Setenv(EnvMaxFileSize, "4096")
		t.Setenv(EnvRefresh, "90s")
		t.Setenv(EnvTimeout, "30s")

		cfg, err := SharedConfig(root)
		if err != nil {
			t.Fatalf("SharedConfig: %v", err)
		}
		if filepath.Base(cfg.DatabasePath) != "custom.db" {
			t.Errorf("%s ignored: database = %q", EnvDatabase, cfg.DatabasePath)
		}
		if cfg.MaxFileSize != 4096 {
			t.Errorf("%s ignored: MaxFileSize = %d", EnvMaxFileSize, cfg.MaxFileSize)
		}
		if Refresh() != 90*time.Second {
			t.Errorf("%s ignored: Refresh() = %v", EnvRefresh, Refresh())
		}
		if Timeout() != 30*time.Second {
			t.Errorf("%s ignored: Timeout() = %v", EnvTimeout, Timeout())
		}

		t.Setenv(EnvWatch, "true")
		watchCfg, err := SharedConfig(root)
		if err != nil {
			t.Fatalf("SharedConfig: %v", err)
		}
		if !watchCfg.EnableWatch {
			t.Errorf("%s ignored: watching still disabled", EnvWatch)
		}
	})

	t.Run("root override", func(t *testing.T) {
		other := t.TempDir()
		t.Setenv(EnvRoot, other)
		got, err := DefaultRoot()
		if err != nil {
			t.Fatalf("DefaultRoot: %v", err)
		}
		if got != other {
			t.Errorf("%s ignored: DefaultRoot() = %q, want %q", EnvRoot, got, other)
		}
	})
}
