// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cache

import (
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"
)

// P1-31, cache half. DefaultCachePath fell back to a path under the working
// directory when the home could not be resolved.
//
// The cache is not the master key, but it is not innocuous either: it holds
// prompt and response text, the same content internal/chat encrypts at rest.
// A fallback drops that text into whatever directory the binary was started
// from and nothing ever moves it.
//
// Driven through LoadOrCreate rather than only the resolver, because
// LoadOrCreate is the real entry point and the resolver agreeing with itself
// would not prove the cache file stays unwritten.
func TestCacheIsNeverPlacedRelativeToTheWorkingDirectory(t *testing.T) {
	cwd := t.TempDir()
	t.Chdir(cwd)
	t.Setenv("HOME", "")
	t.Setenv("USERPROFILE", "")
	t.Setenv("HOMEDRIVE", "")
	t.Setenv("HOMEPATH", "")
	if _, err := os.UserHomeDir(); err == nil {
		t.Skip("os.UserHomeDir still resolves with HOME and USERPROFILE empty; this platform cannot be made homeless")
	}

	path, err := DefaultCachePath()
	if err == nil {
		t.Errorf("with no resolvable home, DefaultCachePath answered %q instead of refusing", path)
	}
	if path != "" {
		t.Errorf("DefaultCachePath returned %q alongside its error; a caller that ignores the error still writes there", path)
	}

	c, err := LoadOrCreate(10, time.Minute)
	if err == nil {
		t.Error("LoadOrCreate succeeded with no resolvable home")
	}
	if c != nil {
		// An in-memory cache with nowhere to persist is acceptable; a cache
		// that persisted somewhere in the working directory is not, and the
		// directory check below is what decides that.
		c.Set("k", "v", "local")
	}

	entries, readErr := os.ReadDir(cwd)
	if readErr != nil {
		t.Fatalf("reading the working directory back: %v", readErr)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		sort.Strings(names)
		t.Fatalf("with no resolvable home the cache created %d entry/entries under the working directory %s: %v",
			len(names), cwd, names)
	}
}

// THE POSITIVE CONTROL for the case above (FINISH.md P3-190).
//
// Everything above is a refusal: no path, no cache, no file under the working
// directory. A DefaultCachePath that returned ("", err) unconditionally -- or a
// LoadOrCreate that never succeeded at all -- satisfies every one of those
// assertions perfectly, and the product would ship with no disk cache while its
// test suite reported the security property as held. That is the shape P0-88
// found in AC-4 and it is available here for the same reason: the file only
// ever asks for the thing it wants denied.
//
// So the other half, in the same package, through the same entry point: with a
// home that DOES resolve, a path must come back, it must be under that home,
// LoadOrCreate must succeed, and Save must actually put a file there.
func TestCacheIsPlacedUnderTheHomeWhenOneResolves(t *testing.T) {
	cwd := t.TempDir()
	home := t.TempDir()
	t.Chdir(cwd)
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	path, err := DefaultCachePath()
	if err != nil {
		t.Fatalf("POSITIVE CONTROL FAILED: DefaultCachePath refused with a resolvable home (%s): %v.\n"+
			"The refusal case above cannot distinguish enforcement from a resolver that never answers.", home, err)
	}
	if path == "" {
		t.Fatal("POSITIVE CONTROL FAILED: DefaultCachePath returned no error and no path")
	}
	if !strings.HasPrefix(filepath.Clean(path), filepath.Clean(home)) {
		t.Fatalf("POSITIVE CONTROL FAILED: cache path %q is not under the resolvable home %q", path, home)
	}

	c, err := LoadOrCreate(10, time.Minute)
	if err != nil {
		t.Fatalf("POSITIVE CONTROL FAILED: LoadOrCreate refused with a resolvable home: %v", err)
	}
	if c == nil {
		t.Fatal("POSITIVE CONTROL FAILED: LoadOrCreate returned no cache and no error")
	}

	c.Set("k", "v", "local")
	if err := c.SaveToFile(path); err != nil {
		t.Fatalf("POSITIVE CONTROL FAILED: Save to %s: %v", path, err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatalf("POSITIVE CONTROL FAILED: nothing was written at %s: %v.\n"+
			"If the cache cannot persist anywhere, \"it did not persist under the cwd\" is not evidence.", path, err)
	}

	// And the working directory stays empty even on the path that DOES write,
	// which is the property the refusal above is really about.
	entries, readErr := os.ReadDir(cwd)
	if readErr != nil {
		t.Fatalf("reading the working directory back: %v", readErr)
	}
	if len(entries) != 0 {
		names := make([]string, 0, len(entries))
		for _, e := range entries {
			names = append(names, e.Name())
		}
		sort.Strings(names)
		t.Fatalf("the cache wrote %d entry/entries under the working directory %s even with a resolvable home: %v",
			len(names), cwd, names)
	}
}
