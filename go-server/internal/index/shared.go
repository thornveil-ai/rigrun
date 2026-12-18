// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package index

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/thornveil-ai/rigrun/internal/envutil"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Shared codebase index.
//
// Every consumer of this package used to have to construct a *CodebaseIndex
// itself and hand it in - and not one of them did. Fetcher.SetCodebaseIndex
// had zero callers, so @codebase always saw a nil index; Context.CodebaseIndex
// was never assigned, so /index and /search always took their nil branch. The
// subsystem was complete, tested, and unreachable.
//
// The fix is to delete the wiring step: callers ask for the index for a root
// and get one, created on first use. A process-wide registry is required
// rather than merely convenient, because the index is a single SQLite file and
// SQLite tolerates exactly one writer. Two independently constructed
// CodebaseIndex values pointed at the same root would contend on every write.

// Environment variables that configure indexing. All are optional; the
// zero-configuration defaults index the current working directory.
const (
	// EnvRoot overrides the directory that is indexed. Default: cwd.
	EnvRoot = "RIGRUN_CODEBASE_ROOT"

	// EnvDatabase overrides the SQLite file the index is stored in.
	// Default: ~/.rigrun/codebase/<name>-<hash>.db
	EnvDatabase = "RIGRUN_CODEBASE_DB"

	// EnvMaxFileSize overrides the per-file size cap, in bytes. Default: 10MB.
	EnvMaxFileSize = "RIGRUN_CODEBASE_MAX_FILE_SIZE"

	// EnvRefresh overrides how stale an index may be before a read re-indexes,
	// as a Go duration ("5m", "1h", or "0" to disable automatic refresh).
	// Default: 15m.
	EnvRefresh = "RIGRUN_CODEBASE_REFRESH"

	// EnvTimeout overrides the time budget for a single indexing pass, as a Go
	// duration. Default: 2m. Indexing this repository (865 files, 17k symbols)
	// takes well under a second.
	EnvTimeout = "RIGRUN_CODEBASE_TIMEOUT"

	// EnvWatch set to "1"/"true" starts a filesystem watcher that updates the
	// index incrementally. Off by default: the watcher falls back to a
	// tree-walking poll every five seconds when fsnotify is unavailable, and a
	// permanent background poll over the user's repository is not something a
	// single @codebase mention should switch on. Staleness is handled by
	// EnvRefresh instead, which does the work only when someone asks.
	EnvWatch = "RIGRUN_CODEBASE_WATCH"
)

// DefaultRefresh is how stale an index may be before a read triggers a
// re-index. Indexing is cheap (sub-second on a repository of this size), so
// this is short enough that @codebase reflects edits made minutes ago.
const DefaultRefresh = 15 * time.Minute

// DefaultTimeout bounds a single indexing pass.
const DefaultTimeout = 2 * time.Minute

// ErrIndexEmpty is returned when indexing completed but found no source files
// it could parse. This is an error and not an empty result on purpose: an
// empty "codebase summary" reads to both the user and the model as "this
// project has no code", which is almost never true and is indistinguishable
// from a misconfigured root.
var ErrIndexEmpty = errors.New("codebase index is empty")

var (
	sharedMu    sync.Mutex
	sharedIdx   = map[string]*CodebaseIndex{}
	sharedError = map[string]error{}
)

// DefaultRoot returns the directory that will be indexed when no root is
// given: RIGRUN_CODEBASE_ROOT if set, otherwise the current working directory.
func DefaultRoot() (string, error) {
	if r := os.Getenv(EnvRoot); r != "" {
		return filepath.Abs(r)
	}
	wd, err := os.Getwd()
	if err != nil {
		return "", fmt.Errorf("cannot determine working directory: %w", err)
	}
	return filepath.Abs(wd)
}

// SharedConfig returns the configuration used for shared indexes of root,
// with environment overrides applied.
//
// The database deliberately does not live inside the indexed repository (which
// is what DefaultConfig does). Writing a multi-megabyte SQLite file into a
// checkout the user did not ask us to touch is surprising, and it makes
// read-only or mounted source trees unindexable.
func SharedConfig(root string) (*Config, error) {
	cfg := DefaultConfig(root)
	dbPath, err := defaultDatabasePath(root)
	if err != nil {
		return nil, err
	}
	cfg.DatabasePath = dbPath
	cfg.EnableWatch = watchEnabled()

	if p := os.Getenv(EnvDatabase); p != "" {
		cfg.DatabasePath = p
	}
	if v := os.Getenv(EnvMaxFileSize); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil && n > 0 {
			cfg.MaxFileSize = n
		}
	}
	return cfg, nil
}

// defaultDatabasePath maps a root to a stable file under the user's rigrun
// directory. The basename is included so the files are recognisable by eye;
// the hash disambiguates same-named checkouts in different places.
// P0-66: the temp-directory fallback is gone. It turned a refusal from
// envutil.DataDir into a DIFFERENT, unguarded database, so the index quietly
// rebuilt itself somewhere else and the guard that refused was overruled by its
// own caller. An index we cannot place is an error to report, not a directory
// to invent.
func defaultDatabasePath(root string) (string, error) {
	clean := filepath.Clean(root)
	sum := sha256.Sum256([]byte(clean))
	file := sanitizeName(filepath.Base(clean)) + "-" + hex.EncodeToString(sum[:])[:12] + ".db"

	dir, err := envutil.DataPath("codebase")
	if err != nil {
		return "", fmt.Errorf("placing the shared codebase index: %w", err)
	}
	if dir == "" {
		return "", fmt.Errorf("placing the shared codebase index: envutil.DataPath returned an empty directory")
	}
	return filepath.Join(dir, file), nil
}

func sanitizeName(s string) string {
	out := make([]rune, 0, len(s))
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
			out = append(out, r)
		case r == '-', r == '_':
			out = append(out, r)
		default:
			out = append(out, '_')
		}
	}
	if len(out) == 0 {
		return "repo"
	}
	return string(out)
}

// watchEnabled reports whether the filesystem watcher is opted in.
func watchEnabled() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(EnvWatch))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

// Refresh returns the configured staleness window for automatic re-indexing.
func Refresh() time.Duration {
	if v := os.Getenv(EnvRefresh); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d >= 0 {
			return d
		}
	}
	return DefaultRefresh
}

// Timeout returns the configured time budget for a single indexing pass.
func Timeout() time.Duration {
	if v := os.Getenv(EnvTimeout); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			return d
		}
	}
	return DefaultTimeout
}

// Shared returns the process-wide index for root, creating it on first use.
// Passing an empty root uses DefaultRoot.
//
// A creation failure is cached alongside successes so a broken configuration
// reports the same error every time instead of retrying a failing sqlite open
// on every keystroke.
func Shared(root string) (*CodebaseIndex, error) {
	if root == "" {
		r, err := DefaultRoot()
		if err != nil {
			return nil, err
		}
		root = r
	}
	abs, err := filepath.Abs(root)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidPath, err)
	}
	key := filepath.Clean(abs)

	sharedMu.Lock()
	defer sharedMu.Unlock()

	if idx, ok := sharedIdx[key]; ok {
		return idx, nil
	}
	if cached, ok := sharedError[key]; ok {
		return nil, cached
	}

	cfg, err := SharedConfig(key)
	if err != nil {
		// Cached like any other open failure: a profile the process is not
		// allowed to touch does not become allowed by asking again, and
		// re-walking the guard on every search would turn one refusal into a
		// storm of identical ones.
		wrapped := fmt.Errorf("cannot open codebase index for %s: %w", key, err)
		sharedError[key] = wrapped
		return nil, wrapped
	}
	idx, err := NewCodebaseIndex(cfg)
	if err != nil {
		wrapped := fmt.Errorf("cannot open codebase index for %s: %w", key, err)
		sharedError[key] = wrapped
		return nil, wrapped
	}
	sharedIdx[key] = idx
	return idx, nil
}

// CloseShared closes and forgets every shared index. Intended for tests and
// for process shutdown; calling it while a search is in flight is not safe.
func CloseShared() {
	sharedMu.Lock()
	defer sharedMu.Unlock()
	for k, idx := range sharedIdx {
		idx.Close()
		delete(sharedIdx, k)
	}
	for k := range sharedError {
		delete(sharedError, k)
	}
}

// Root returns the directory this index covers.
func (idx *CodebaseIndex) Root() string {
	return idx.root
}

// DatabasePath returns the SQLite file backing this index.
func (idx *CodebaseIndex) DatabasePath() string {
	return idx.config.DatabasePath
}

// EnsureFresh indexes the codebase if it has never been indexed, or if the
// last index is older than maxAge. A maxAge of zero disables the staleness
// check, so an existing index is used as-is.
//
// It returns an error rather than proceeding with a stale-or-absent index:
// callers render the result into a prompt, and a summary built from nothing is
// indistinguishable from a summary built from a real index.
func (idx *CodebaseIndex) EnsureFresh(ctx context.Context, maxAge time.Duration) error {
	idx.mu.RLock()
	last := idx.lastIndexed
	idx.mu.RUnlock()

	if !last.IsZero() && (maxAge <= 0 || time.Since(last) < maxAge) {
		return nil
	}

	if err := idx.Index(ctx); err != nil {
		if errors.Is(err, ErrIndexing) && !last.IsZero() {
			// Another goroutine is refreshing and a usable index already
			// exists. Serving the slightly-stale one is honest; blocking the
			// user's message on a refresh they did not ask for is not.
			return nil
		}
		return err
	}

	if stats := idx.Stats(); stats.FileCount == 0 {
		return fmt.Errorf("%w: no parseable source files under %s", ErrIndexEmpty, idx.root)
	}
	return nil
}
