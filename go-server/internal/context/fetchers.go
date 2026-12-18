// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package context provides the @ mention system for including context in messages.
package context

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/index"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// ERRORS

var (
	// ErrFileNotFound is returned when a file doesn't exist.
	ErrFileNotFound = errors.New("file not found")

	// ErrFileTooLarge is returned when a file exceeds size limits.
	ErrFileTooLarge = errors.New("file too large")

	// ErrClipboardEmpty is returned when the clipboard is empty.
	ErrClipboardEmpty = errors.New("clipboard is empty")

	// ErrClipboardUnavailable is returned when clipboard access fails.
	ErrClipboardUnavailable = errors.New("clipboard unavailable")

	// ErrNotGitRepo is returned when not in a git repository.
	ErrNotGitRepo = errors.New("not a git repository")

	// ErrNoError is returned when there's no stored error.
	ErrNoError = errors.New("no recent error stored")

	// ErrCodebaseUnavailable is returned when @codebase cannot be answered
	// from a real index. It is surfaced instead of substituting a directory
	// listing: an ungrounded answer that looks grounded is worse than a
	// visible failure, because nothing downstream can detect it.
	ErrCodebaseUnavailable = errors.New("codebase index unavailable")

	// ErrCodebaseEmpty is returned when indexing succeeded but produced
	// nothing, which in practice means the root is wrong.
	ErrCodebaseEmpty = errors.New("codebase index is empty")
)

// defaultMaxCodebaseResults caps how many symbol hits a single
// @codebase:<query> mention injects into a prompt.
const defaultMaxCodebaseResults = 25

// FETCHER CONFIG

// FetcherConfig holds configuration for context fetchers.
type FetcherConfig struct {
	// MaxFileSize is the maximum file size to read (default: 100KB)
	MaxFileSize int64

	// MaxLines is the maximum number of lines to read (default: 1000)
	MaxLines int

	// CodebaseRoot is the repository indexed for @codebase.
	// Empty means WorkingDirectory.
	CodebaseRoot string

	// CodebaseRefresh is how stale the index may be before @codebase
	// re-indexes. Zero means "use the configured default" (see
	// RIGRUN_CODEBASE_REFRESH); negative disables automatic re-indexing.
	CodebaseRefresh time.Duration

	// CodebaseTimeout bounds a single indexing pass triggered by a mention.
	// Zero means "use the configured default" (RIGRUN_CODEBASE_TIMEOUT).
	CodebaseTimeout time.Duration

	// MaxCodebaseResults caps the symbol hits returned for @codebase:<query>.
	MaxCodebaseResults int

	// WorkingDirectory is the base directory for relative paths
	WorkingDirectory string

	// GitCommitCount is the number of commits to show for @git
	GitCommitCount int

	// IgnorePatterns for @codebase (gitignore-style)
	IgnorePatterns []string
}

// DefaultConfig returns the default fetcher configuration.
func DefaultConfig() *FetcherConfig {
	wd, _ := os.Getwd()

	// The codebase root is resolved here rather than at fetch time so that
	// RIGRUN_CODEBASE_ROOT is honoured by every caller that takes the default
	// config - which, since NewExpander(nil) is how both the TUI and the CLI
	// build their fetcher, is every caller in the product.
	codebaseRoot := wd
	if root, err := index.DefaultRoot(); err == nil && root != "" {
		codebaseRoot = root
	}

	return &FetcherConfig{
		MaxFileSize:      100 * 1024, // 100KB
		MaxLines:         1000,
		WorkingDirectory: wd,
		GitCommitCount:   10,

		CodebaseRoot:       codebaseRoot,
		CodebaseRefresh:    index.Refresh(),
		CodebaseTimeout:    index.Timeout(),
		MaxCodebaseResults: defaultMaxCodebaseResults,
		IgnorePatterns: []string{
			".git",
			"node_modules",
			"__pycache__",
			".venv",
			"vendor",
			"dist",
			"build",
			".idea",
			".vscode",
		},
	}
}

// FETCHER

// Fetcher handles fetching content for @ mentions.
type Fetcher struct {
	config *FetcherConfig

	// LastError stores the last error for @error
	lastError string

	// FileCache for caching file reads (optional)
	fileCache *FileCache

	// CodebaseIndex for intelligent @codebase (optional)
	codebaseIndex *index.CodebaseIndex
}

// NewFetcher creates a new fetcher with the given config.
func NewFetcher(config *FetcherConfig) *Fetcher {
	if config == nil {
		config = DefaultConfig()
	}
	return &Fetcher{
		config:    config,
		fileCache: DefaultFileCache, // Use global cache by default
	}
}

// NewFetcherWithCache creates a new fetcher with a custom file cache.
func NewFetcherWithCache(config *FetcherConfig, cache *FileCache) *Fetcher {
	if config == nil {
		config = DefaultConfig()
	}
	return &Fetcher{
		config:    config,
		fileCache: cache,
	}
}

// SetFileCache sets the file cache to use.
func (f *Fetcher) SetFileCache(cache *FileCache) {
	f.fileCache = cache
}

// GetFileCacheStats returns file cache statistics.
func (f *Fetcher) GetFileCacheStats() FileCacheStats {
	if f.fileCache == nil {
		return FileCacheStats{}
	}
	return f.fileCache.Stats()
}

// SetCodebaseIndex sets the codebase index to use for @codebase mentions.
func (f *Fetcher) SetCodebaseIndex(idx *index.CodebaseIndex) {
	f.codebaseIndex = idx
}

// GetCodebaseIndex returns the codebase index if set.
func (f *Fetcher) GetCodebaseIndex() *index.CodebaseIndex {
	return f.codebaseIndex
}

// FetchAll fetches content for all mentions.
func (f *Fetcher) FetchAll(mentions []Mention) []Mention {
	result := make([]Mention, len(mentions))
	copy(result, mentions)

	for i := range result {
		f.Fetch(&result[i])
	}

	return result
}

// Fetch fetches content for a single mention.
func (f *Fetcher) Fetch(m *Mention) {
	switch m.Type {
	case MentionFile:
		m.Content, m.Error = f.FetchFile(m.Path)
	case MentionClipboard:
		m.Content, m.Error = f.FetchClipboard()
	case MentionGit:
		m.Content, m.Error = f.FetchGit(m.Range)
	case MentionCodebase:
		m.Content, m.Error = f.FetchCodebaseQuery(m.Query)
	case MentionLastError:
		m.Content, m.Error = f.FetchError()
	case MentionURL:
		m.Content, m.Error = f.FetchURL(m.URL)
	}
}

// FILE FETCHER

// FetchFile reads the contents of a file.
// Uses cache for faster repeated reads.
func (f *Fetcher) FetchFile(path string) (string, error) {
	// Resolve path
	if !filepath.IsAbs(path) {
		path = filepath.Join(f.config.WorkingDirectory, path)
	}

	// Check cache first (if available)
	if f.fileCache != nil {
		if content, _, cacheHit := f.fileCache.Get(path); cacheHit {
			return content, nil
		}
	}

	// Check if file exists
	info, err := os.Stat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return "", ErrFileNotFound
		}
		return "", err
	}

	// Check if it's a directory
	if info.IsDir() {
		return "", errors.New("path is a directory")
	}

	// Check size limit
	if info.Size() > f.config.MaxFileSize {
		return "", ErrFileTooLarge
	}

	// Read file
	content, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}

	// Convert to string and limit lines
	text := string(content)
	lines := strings.Split(text, "\n")

	truncated := false
	if len(lines) > f.config.MaxLines {
		lines = lines[:f.config.MaxLines]
		lines = append(lines, "... (truncated)")
		truncated = true
	}

	// Format with line numbers
	result := formatWithLineNumbers(lines, path)

	// Cache the result (only if not truncated)
	if f.fileCache != nil && !truncated {
		f.fileCache.Put(path, result, info.ModTime(), len(lines))
	}

	return result, nil
}

// FetchFileCached is like FetchFile but returns whether result was cached.
func (f *Fetcher) FetchFileCached(path string) (string, bool, error) {
	// Resolve path
	if !filepath.IsAbs(path) {
		path = filepath.Join(f.config.WorkingDirectory, path)
	}

	// Check cache first
	if f.fileCache != nil {
		if content, _, cacheHit := f.fileCache.Get(path); cacheHit {
			return content, true, nil
		}
	}

	// Fall back to regular fetch
	content, err := f.FetchFile(path)
	return content, false, err
}

// formatWithLineNumbers formats content with line numbers.
func formatWithLineNumbers(lines []string, path string) string {
	var sb strings.Builder

	// Header with filename
	sb.WriteString("File: ")
	sb.WriteString(path)
	sb.WriteString("\n")
	sb.WriteString(strings.Repeat("-", 40))
	sb.WriteString("\n")

	// Content with line numbers
	for i, line := range lines {
		lineNum := i + 1
		sb.WriteString(padInt(lineNum, 4))
		sb.WriteString("| ")
		sb.WriteString(line)
		sb.WriteString("\n")
	}

	return sb.String()
}

// padInt pads an integer to the specified width.
func padInt(n, width int) string {
	s := util.IntToString(n)
	for len(s) < width {
		s = " " + s
	}
	return s
}

// CLIPBOARD FETCHER

// clipboardTimeout is the default timeout for clipboard operations.
const clipboardTimeout = 5 * time.Second

// FetchClipboard reads the clipboard contents.
func (f *Fetcher) FetchClipboard() (string, error) {
	return f.FetchClipboardWithContext(context.Background())
}

// FetchClipboardWithContext reads the clipboard contents with context support.
// CANCELLATION: Context enables timeout and cancellation
func (f *Fetcher) FetchClipboardWithContext(ctx context.Context) (string, error) {
	// Create timeout context if none is set
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, clipboardTimeout)
		defer cancel()
	}

	// Try different clipboard commands based on platform
	var cmd *exec.Cmd

	// Try xclip first (Linux)
	if _, err := exec.LookPath("xclip"); err == nil {
		cmd = exec.CommandContext(ctx, "xclip", "-selection", "clipboard", "-o")
	} else if _, err := exec.LookPath("xsel"); err == nil {
		// Try xsel (Linux)
		cmd = exec.CommandContext(ctx, "xsel", "--clipboard", "--output")
	} else if _, err := exec.LookPath("pbpaste"); err == nil {
		// macOS
		cmd = exec.CommandContext(ctx, "pbpaste")
	} else if _, err := exec.LookPath("powershell.exe"); err == nil {
		// Windows
		cmd = exec.CommandContext(ctx, "powershell.exe", "-command", "Get-Clipboard")
	} else {
		return "", ErrClipboardUnavailable
	}

	output, err := cmd.Output()
	if err != nil {
		// Check for context cancellation
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		default:
		}
		return "", ErrClipboardUnavailable
	}

	content := strings.TrimSpace(string(output))
	if content == "" {
		return "", ErrClipboardEmpty
	}

	return "Clipboard content:\n" + strings.Repeat("-", 40) + "\n" + content, nil
}

// GIT FETCHER

// gitTimeout is the default timeout for git operations.
const gitTimeout = 10 * time.Second

// FetchGit fetches git context (commits, diff, status).
func (f *Fetcher) FetchGit(gitRange string) (string, error) {
	return f.FetchGitWithContext(context.Background(), gitRange)
}

// FetchGitWithContext fetches git context with context support.
// CANCELLATION: Context enables timeout and cancellation
func (f *Fetcher) FetchGitWithContext(ctx context.Context, gitRange string) (string, error) {
	// Create timeout context if none is set
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, gitTimeout)
		defer cancel()
	}

	// Check if we're in a git repo
	if !f.isGitRepoWithContext(ctx) {
		return "", ErrNotGitRepo
	}

	var sb strings.Builder
	sb.WriteString("Git Context\n")
	sb.WriteString(strings.Repeat("=", 40))
	sb.WriteString("\n\n")

	// Get recent commits
	commits, err := f.getGitCommitsWithContext(ctx, gitRange)
	if err == nil && commits != "" {
		sb.WriteString("Recent Commits:\n")
		sb.WriteString(strings.Repeat("-", 40))
		sb.WriteString("\n")
		sb.WriteString(commits)
		sb.WriteString("\n")
	}

	// Get status
	status, err := f.getGitStatusWithContext(ctx)
	if err == nil && status != "" {
		sb.WriteString("\nStatus:\n")
		sb.WriteString(strings.Repeat("-", 40))
		sb.WriteString("\n")
		sb.WriteString(status)
		sb.WriteString("\n")
	}

	// Get diff summary
	diff, err := f.getGitDiffWithContext(ctx)
	if err == nil && diff != "" {
		sb.WriteString("\nChanges:\n")
		sb.WriteString(strings.Repeat("-", 40))
		sb.WriteString("\n")
		sb.WriteString(diff)
		sb.WriteString("\n")
	}

	result := sb.String()
	if result == "Git Context\n"+strings.Repeat("=", 40)+"\n\n" {
		return "No git information available", nil
	}

	return result, nil
}

// isGitRepo checks if the current directory is in a git repo.
func (f *Fetcher) isGitRepo() bool {
	return f.isGitRepoWithContext(context.Background())
}

// isGitRepoWithContext checks if the current directory is in a git repo with context support.
// CANCELLATION: Context enables timeout and cancellation
func (f *Fetcher) isGitRepoWithContext(ctx context.Context) bool {
	cmd := exec.CommandContext(ctx, "git", "rev-parse", "--git-dir")
	cmd.Dir = f.config.WorkingDirectory
	return cmd.Run() == nil
}

// getGitCommits returns recent commit history.
func (f *Fetcher) getGitCommits(gitRange string) (string, error) {
	return f.getGitCommitsWithContext(context.Background(), gitRange)
}

// getGitCommitsWithContext returns recent commit history with context support.
// CANCELLATION: Context enables timeout and cancellation
func (f *Fetcher) getGitCommitsWithContext(ctx context.Context, gitRange string) (string, error) {
	args := []string{"log", "--oneline"}

	if gitRange != "" {
		args = append(args, gitRange)
	} else {
		args = append(args, "-n", util.IntToString(f.config.GitCommitCount))
	}

	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = f.config.WorkingDirectory

	output, err := cmd.Output()
	if err != nil {
		// Check for context cancellation
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		default:
		}
		return "", err
	}

	return strings.TrimSpace(string(output)), nil
}

// getGitStatus returns the current git status.
func (f *Fetcher) getGitStatus() (string, error) {
	return f.getGitStatusWithContext(context.Background())
}

// getGitStatusWithContext returns the current git status with context support.
// CANCELLATION: Context enables timeout and cancellation
func (f *Fetcher) getGitStatusWithContext(ctx context.Context) (string, error) {
	cmd := exec.CommandContext(ctx, "git", "status", "--short")
	cmd.Dir = f.config.WorkingDirectory

	output, err := cmd.Output()
	if err != nil {
		// Check for context cancellation
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		default:
		}
		return "", err
	}

	return strings.TrimSpace(string(output)), nil
}

// getGitDiff returns a summary of changes.
func (f *Fetcher) getGitDiff() (string, error) {
	return f.getGitDiffWithContext(context.Background())
}

// getGitDiffWithContext returns a summary of changes with context support.
// CANCELLATION: Context enables timeout and cancellation
func (f *Fetcher) getGitDiffWithContext(ctx context.Context) (string, error) {
	cmd := exec.CommandContext(ctx, "git", "diff", "--stat")
	cmd.Dir = f.config.WorkingDirectory

	output, err := cmd.Output()
	if err != nil {
		// Check for context cancellation
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		default:
		}
		return "", err
	}

	return strings.TrimSpace(string(output)), nil
}

// CODEBASE FETCHER

// codebaseIndexFor returns the index that backs @codebase for this fetcher.
//
// An index installed explicitly with SetCodebaseIndex wins. Otherwise one is
// obtained from the process-wide registry for the configured root, creating it
// on first use.
//
// The second half is the repair. SetCodebaseIndex had zero callers anywhere in
// the product, so f.codebaseIndex was always nil, so @codebase always took the
// "no index" branch and emitted a directory listing captioned as a codebase
// summary. Nothing surfaced that the index was absent - not to the user, and
// not to the model that consumed the result.
func (f *Fetcher) codebaseIndexFor() (*index.CodebaseIndex, error) {
	if f.codebaseIndex != nil {
		return f.codebaseIndex, nil
	}
	idx, err := index.Shared(f.codebaseRoot())
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrCodebaseUnavailable, err)
	}
	return idx, nil
}

// codebaseRoot is the directory @codebase indexes.
func (f *Fetcher) codebaseRoot() string {
	if f.config == nil {
		return ""
	}
	if f.config.CodebaseRoot != "" {
		return f.config.CodebaseRoot
	}
	return f.config.WorkingDirectory
}

// codebaseRefresh is the staleness window before a read re-indexes. Zero in the
// config means "use the configured default"; negative means "never re-index
// automatically".
func (f *Fetcher) codebaseRefresh() time.Duration {
	if f.config == nil || f.config.CodebaseRefresh == 0 {
		return index.Refresh()
	}
	return f.config.CodebaseRefresh
}

// codebaseTimeout bounds a single indexing pass triggered by a mention.
func (f *Fetcher) codebaseTimeout() time.Duration {
	if f.config == nil || f.config.CodebaseTimeout <= 0 {
		return index.Timeout()
	}
	return f.config.CodebaseTimeout
}

// FetchCodebase returns an index-backed overview of the codebase for @codebase.
func (f *Fetcher) FetchCodebase() (string, error) {
	return f.FetchCodebaseQuery("")
}

// FetchCodebaseQuery backs @codebase and @codebase:<symbol>.
//
// With an empty query it returns an overview (counts, languages, structure).
// With a query it returns real symbol hits with file and line numbers.
//
// It never degrades. If the index cannot be opened, cannot be built, or comes
// back empty, this returns an error and no content. That is deliberate and is
// the whole point of the change: the previous behaviour returned a plausible
// directory tree whether or not any indexing had happened, so a user could not
// tell an answer grounded in 17,000 indexed symbols from an answer grounded in
// nothing. A zero-match search is different and is reported as content, with
// the index size alongside it so "no matches" cannot be misread as "no index".
func (f *Fetcher) FetchCodebaseQuery(query string) (string, error) {
	idx, err := f.codebaseIndexFor()
	if err != nil {
		return "", err
	}

	ctx, cancel := context.WithTimeout(context.Background(), f.codebaseTimeout())
	defer cancel()

	if err := idx.EnsureFresh(ctx, f.codebaseRefresh()); err != nil {
		// Name the knobs in the message. A user who hits this - most often by
		// running from a directory far larger than they meant to index - has
		// to be able to fix it without reading source.
		return "", fmt.Errorf("%w: indexing %s failed: %v (set %s to the repository, or raise %s)",
			ErrCodebaseUnavailable, idx.Root(), err, index.EnvRoot, index.EnvTimeout)
	}

	stats := idx.Stats()
	if stats.FileCount == 0 {
		return "", fmt.Errorf("%w: no parseable source files under %s (set %s to point at your repository)",
			ErrCodebaseEmpty, idx.Root(), index.EnvRoot)
	}

	if strings.TrimSpace(query) != "" {
		return f.renderCodebaseSearch(idx, stats, strings.TrimSpace(query))
	}
	return f.renderCodebaseSummary(idx, stats)
}

// renderCodebaseSearch renders symbol hits for @codebase:<query>.
func (f *Fetcher) renderCodebaseSearch(idx *index.CodebaseIndex, stats index.Stats, query string) (string, error) {
	opts := index.DefaultSearchOptions()
	opts.MaxResults = f.config.MaxCodebaseResults
	if opts.MaxResults <= 0 {
		opts.MaxResults = defaultMaxCodebaseResults
	}

	results, err := idx.Search(query, opts)
	if err != nil {
		return "", fmt.Errorf("%w: search for %q failed: %v", ErrCodebaseUnavailable, query, err)
	}

	var sb strings.Builder
	sb.WriteString("Codebase Search: " + query + "\n")
	sb.WriteString(strings.Repeat("=", 40))
	sb.WriteString("\n")
	sb.WriteString(codebaseProvenance(idx, stats))
	sb.WriteString("\n")

	if len(results) == 0 {
		// Not an error: the index is present and was searched. Restating its
		// size is what keeps this legible - an empty result from a real index
		// and an empty result from no index must not look the same.
		sb.WriteString(fmt.Sprintf("No symbol matches %q.\n", query))
		return sb.String(), nil
	}

	sb.WriteString(fmt.Sprintf("%d match(es):\n", len(results)))
	sb.WriteString(strings.Repeat("-", 40))
	sb.WriteString("\n")
	for _, r := range results {
		sb.WriteString(fmt.Sprintf("%s %s  %s:%d\n",
			r.Symbol.Type.String(), r.Symbol.Name, filepath.ToSlash(r.FilePath), r.Symbol.Line))
		if sig := strings.TrimSpace(r.Symbol.Signature); sig != "" {
			sb.WriteString("    " + sig + "\n")
		}
	}
	return sb.String(), nil
}

// renderCodebaseSummary renders the overview for a bare @codebase.
func (f *Fetcher) renderCodebaseSummary(idx *index.CodebaseIndex, stats index.Stats) (string, error) {
	var sb strings.Builder

	sb.WriteString("Codebase Index\n")
	sb.WriteString(strings.Repeat("=", 40))
	sb.WriteString("\n")
	sb.WriteString(codebaseProvenance(idx, stats))
	sb.WriteString("\n")

	if langStats, err := idx.GetLanguageStats(); err == nil && len(langStats) > 0 {
		langs := make([]string, 0, len(langStats))
		for lang := range langStats {
			langs = append(langs, lang)
		}
		sort.Strings(langs)

		sb.WriteString("Languages:\n")
		sb.WriteString(strings.Repeat("-", 40))
		sb.WriteString("\n")
		for _, lang := range langs {
			sb.WriteString(fmt.Sprintf("  %s: %d files\n", lang, langStats[lang]))
		}
		sb.WriteString("\n")
	}

	structure, err := idx.GetRepositoryStructure()
	if err != nil {
		return "", fmt.Errorf("%w: reading structure of %s failed: %v", ErrCodebaseUnavailable, idx.Root(), err)
	}
	if len(structure) > 0 {
		dirs := make([]string, 0, len(structure))
		for dir := range structure {
			if strings.Count(dir, "/") <= 1 {
				dirs = append(dirs, dir)
			}
		}
		sort.Strings(dirs)

		sb.WriteString("Repository Structure:\n")
		sb.WriteString(strings.Repeat("-", 40))
		sb.WriteString("\n")
		for _, dir := range dirs {
			files := structure[dir]
			sb.WriteString(fmt.Sprintf("  %s/  (%d files)\n", dir, len(files)))
			shown := 0
			for _, file := range files {
				if shown >= 3 {
					break
				}
				if file.SymbolCount > 0 {
					sb.WriteString(fmt.Sprintf("    - %s (%d symbols)\n", filepath.Base(file.Path), file.SymbolCount))
					shown++
				}
			}
			if len(files) > shown {
				sb.WriteString(fmt.Sprintf("    ... and %d more files\n", len(files)-shown))
			}
		}
		sb.WriteString("\n")
	}

	sb.WriteString("Tip: use @codebase:<symbol> to search this index by name.\n")
	sb.WriteString("Example: @codebase:NewServer finds server constructors.\n")
	return sb.String(), nil
}

// codebaseProvenance states where the content came from. It is emitted with
// every @codebase result so the consumer can always tell which repository was
// indexed, how much of it, and when - the information whose absence made the
// old fallback undetectable.
func codebaseProvenance(idx *index.CodebaseIndex, stats index.Stats) string {
	var sb strings.Builder
	sb.WriteString("Root: " + filepath.ToSlash(idx.Root()) + "\n")
	sb.WriteString(fmt.Sprintf("Indexed: %d files, %d symbols", stats.FileCount, stats.SymbolCount))
	if !stats.LastIndexed.IsZero() {
		sb.WriteString(" as of " + stats.LastIndexed.Format("2006-01-02 15:04:05"))
	}
	sb.WriteString("\n")
	return sb.String()
}

// ERROR FETCHER

// FetchError returns the last stored error.
// It checks both the instance error and the global error storage.
func (f *Fetcher) FetchError() (string, error) {
	// Check instance error first
	if f.lastError != "" {
		return "Last Error:\n" + strings.Repeat("-", 40) + "\n" + f.lastError, nil
	}

	// Fall back to global error storage
	if globalLastError != "" {
		return "Last Error:\n" + strings.Repeat("-", 40) + "\n" + globalLastError, nil
	}

	return "", ErrNoError
}

// StoreError stores an error message for @error retrieval.
func (f *Fetcher) StoreError(err string) {
	f.lastError = err
}

// ClearError clears the stored error.
func (f *Fetcher) ClearError() {
	f.lastError = ""
}

// URL FETCHER

// fetchURLMaxSize is the maximum response body size for URL fetching (10MB).
const fetchURLMaxSize = 10 * 1024 * 1024

// fetchURLTimeout is the timeout for URL fetch requests.
const fetchURLTimeout = 30 * time.Second

// FetchURL fetches content from a URL with timeout and size limits.
func (f *Fetcher) FetchURL(rawURL string) (string, error) {
	if rawURL == "" {
		return "", fmt.Errorf("empty URL")
	}

	// Only allow http and https schemes.
	if !strings.HasPrefix(rawURL, "http://") && !strings.HasPrefix(rawURL, "https://") {
		return "", fmt.Errorf("unsupported URL scheme (only http/https allowed): %s", rawURL)
	}

	ctx, cancel := context.WithTimeout(context.Background(), fetchURLTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", fmt.Errorf("failed to create request: %w", err)
	}
	req.Header.Set("User-Agent", "RigRun/1.0")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("failed to fetch URL: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("URL returned status %d", resp.StatusCode)
	}

	// Validate content-type is text-based.
	ct := resp.Header.Get("Content-Type")
	if ct != "" && !strings.HasPrefix(ct, "text/") && !strings.Contains(ct, "json") && !strings.Contains(ct, "xml") {
		return "", fmt.Errorf("unsupported content type: %s", ct)
	}

	limited := io.LimitReader(resp.Body, fetchURLMaxSize+1)
	body, err := io.ReadAll(limited)
	if err != nil {
		return "", fmt.Errorf("failed to read response body: %w", err)
	}
	if len(body) > fetchURLMaxSize {
		return "", fmt.Errorf("response body exceeds %d byte limit", fetchURLMaxSize)
	}

	return string(body), nil
}

// GLOBAL ERROR STORAGE

// Global error storage for @error mentions
var globalLastError string

// StoreLastError stores the last error globally.
func StoreLastError(err string) {
	globalLastError = err
}

// GetLastError returns the last stored error.
func GetLastError() string {
	return globalLastError
}

// ClearLastError clears the global error storage.
func ClearLastError() {
	globalLastError = ""
}
