// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package updater provides automatic update checking and self-update
// functionality for the RigRun TUI application.
//
// The updater checks the GitHub Releases API for newer versions,
// downloads updates, verifies SHA-256 checksums, and performs
// platform-aware binary replacement.
//
// By default, auto-update checking is disabled to support air-gapped
// and IL5 environments. It respects the offline_mode configuration
// and will never make network requests when offline mode is enabled.
package updater

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/offline"
)

const (
	DefaultCheckInterval = 24 * time.Hour

	// DefaultGitHubOwner/DefaultGitHubRepo name the public repository releases
	// are PUBLISHED from (`thornveil-ai/rigrun`). Day-to-day development
	// happens in a separate private repository, so this target must not be
	// re-derived from `git remote origin` (FINISH.md P0-2569).
	//
	// The feed returns 404 whenever `thornveil-ai/rigrun` has no published
	// Release; override with RIGRUN_UPDATE_REPO.
	DefaultGitHubOwner = "thornveil-ai"
	DefaultGitHubRepo  = "rigrun"

	// checksumAssetName is the name of the checksum list published on a
	// release. It is NOT free to choose: `.github/workflows/release.yml`
	// creates it, and the name here must be the name there.
	// p0_2724_asset_names_match_release_workflow_test.go parses the workflow
	// and fails on the commit that renames one without the other.
	checksumAssetName = "checksums-sha256.txt"
	DefaultUpdateURL  = config.DefaultGitHubAPIURL + "/repos/" + DefaultGitHubOwner + "/" + DefaultGitHubRepo + "/releases/latest"
)

// ReleasesURLForRepo builds the GitHub "latest release" API URL for an
// "owner/name" repository slug.
func ReleasesURLForRepo(slug string) string {
	return config.DefaultGitHubAPIURL + "/repos/" + slug + "/releases/latest"
}

// ConfigFromEnv resolves updater configuration from the environment so that
// there is exactly one place to configure update checking.
//
//	RIGRUN_UPDATE_REPO     "owner/name" slug        (default thornveil-ai/rigrun)
//	RIGRUN_UPDATE_URL      full API URL, wins over RIGRUN_UPDATE_REPO
//	RIGRUN_UPDATE_ENABLED  "0"/"false" disables update checking entirely
//
// OfflineMode is read from internal/offline, so an air-gapped deployment
// never has to configure the updater separately.
func ConfigFromEnv(currentVersion string) Config {
	cfg := Config{
		Enabled:        true,
		OfflineMode:    offline.IsOfflineMode(),
		CurrentVersion: currentVersion,
		UpdateURL:      DefaultUpdateURL,
	}
	if slug := strings.TrimSpace(os.Getenv("RIGRUN_UPDATE_REPO")); slug != "" {
		cfg.UpdateURL = ReleasesURLForRepo(slug)
	}
	if raw := strings.TrimSpace(os.Getenv("RIGRUN_UPDATE_URL")); raw != "" {
		cfg.UpdateURL = raw
	}
	switch strings.ToLower(strings.TrimSpace(os.Getenv("RIGRUN_UPDATE_ENABLED"))) {
	case "0", "false", "no", "off":
		cfg.Enabled = false
	}
	return cfg
}

// UpstreamStatusError is returned when the release host answered but refused.
//
// It exists so a caller can classify the failure WITHOUT string-matching a
// wrapped message. FINISH.md P0-2704: `/v1/admin/updates` handed the user the
// raw error text because that text was the only thing it had; a typed error
// lets the HTTP layer state the limit in plain English and keep the transport
// detail in the log where an operator can read it.
type UpstreamStatusError struct {
	StatusCode int
}

func (e *UpstreamStatusError) Error() string {
	return fmt.Sprintf("release host returned status %d", e.StatusCode)
}

type ReleaseInfo struct {
	TagName     string         `json:"tag_name"`
	Name        string         `json:"name"`
	HTMLURL     string         `json:"html_url"`
	Body        string         `json:"body"`
	PublishedAt string         `json:"published_at"`
	Assets      []ReleaseAsset `json:"assets"`
}

type ReleaseAsset struct {
	Name               string `json:"name"`
	Size               int64  `json:"size"`
	BrowserDownloadURL string `json:"browser_download_url"`
	ContentType        string `json:"content_type"`
}

type UpdateInfo struct {
	CurrentVersion string
	LatestVersion  string
	Changelog      string
	DownloadSize   int64
	DownloadURL    string
	ChecksumURL    string
	// ReleaseURL is the human-readable GitHub release page, for surfaces
	// that want to send a person to the release notes rather than
	// self-update a binary.
	ReleaseURL string
}

type Config struct {
	Enabled        bool
	OfflineMode    bool
	CheckInterval  time.Duration
	UpdateURL      string
	CurrentVersion string
	HTTPClient     HTTPClient
}

type HTTPClient interface {
	Do(req *http.Request) (*http.Response, error)
}

type Updater struct {
	config Config
	client HTTPClient
}

func New(cfg Config) *Updater {
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 30 * time.Second}
	}
	if cfg.UpdateURL == "" {
		cfg.UpdateURL = DefaultUpdateURL
	}
	if cfg.CheckInterval == 0 {
		cfg.CheckInterval = DefaultCheckInterval
	}
	return &Updater{config: cfg, client: client}
}

func (u *Updater) CheckForUpdate() (*ReleaseInfo, error) {
	return u.CheckForUpdateContext(context.Background())
}

// CheckForUpdateContext is CheckForUpdate with caller-controlled cancellation.
//
// It returns (nil, nil) ONLY when the check ran and the running version is
// current. A check that could not run returns an error -- callers must not
// collapse those two outcomes into "up to date".
func (u *Updater) CheckForUpdateContext(ctx context.Context) (*ReleaseInfo, error) {
	if u.config.OfflineMode {
		return nil, fmt.Errorf("update check skipped: offline mode is enabled")
	}
	if !u.config.Enabled {
		return nil, fmt.Errorf("update check skipped: updater is disabled")
	}
	release, err := u.GetLatestReleaseContext(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to check for update: %w", err)
	}
	latestVersion := normalizeVersion(release.TagName)
	currentVersion := normalizeVersion(u.config.CurrentVersion)
	if CompareVersions(latestVersion, currentVersion) > 0 {
		return release, nil
	}
	return nil, nil
}

func (u *Updater) IsUpdateAvailable() bool {
	release, err := u.CheckForUpdate()
	return err == nil && release != nil
}

func (u *Updater) GetLatestRelease() (*ReleaseInfo, error) {
	return u.GetLatestReleaseContext(context.Background())
}

// GetLatestReleaseContext is GetLatestRelease with caller-controlled cancellation.
func (u *Updater) GetLatestReleaseContext(ctx context.Context) (*ReleaseInfo, error) {
	if u.config.OfflineMode {
		return nil, fmt.Errorf("cannot fetch release: offline mode is enabled")
	}
	req, err := http.NewRequestWithContext(ctx, "GET", u.config.UpdateURL, nil)
	if err != nil {
		return nil, fmt.Errorf("creating request: %w", err)
	}
	req.Header.Set("Accept", "application/vnd.github.v3+json")
	req.Header.Set("User-Agent", "rigrun-updater/"+u.config.CurrentVersion)
	resp, err := u.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetching release: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, &UpstreamStatusError{StatusCode: resp.StatusCode}
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, fmt.Errorf("reading response: %w", err)
	}
	var release ReleaseInfo
	if err := json.Unmarshal(body, &release); err != nil {
		return nil, fmt.Errorf("parsing release JSON: %w", err)
	}
	return &release, nil
}

func (u *Updater) GetUpdateInfo() (*UpdateInfo, error) {
	return u.GetUpdateInfoContext(context.Background())
}

// GetUpdateInfoContext is GetUpdateInfo with caller-controlled cancellation.
// Returns (nil, nil) when the check ran and no newer release exists.
func (u *Updater) GetUpdateInfoContext(ctx context.Context) (*UpdateInfo, error) {
	release, err := u.CheckForUpdateContext(ctx)
	if err != nil {
		return nil, err
	}
	if release == nil {
		return nil, nil
	}
	info := &UpdateInfo{
		CurrentVersion: u.config.CurrentVersion,
		LatestVersion:  normalizeVersion(release.TagName),
		Changelog:      release.Body,
		ReleaseURL:     release.HTMLURL,
	}
	assetName := platformAssetName()
	checksumName := checksumAssetName
	for _, asset := range release.Assets {
		if asset.Name == assetName {
			info.DownloadURL = asset.BrowserDownloadURL
			info.DownloadSize = asset.Size
		}
		if asset.Name == checksumName {
			info.ChecksumURL = asset.BrowserDownloadURL
		}
	}
	return info, nil
}

func (u *Updater) DownloadUpdate(release *ReleaseInfo) (string, error) {
	if u.config.OfflineMode {
		return "", fmt.Errorf("cannot download update: offline mode is enabled")
	}
	assetName := platformAssetName()
	var downloadURL string
	for _, asset := range release.Assets {
		if asset.Name == assetName {
			downloadURL = asset.BrowserDownloadURL
			break
		}
	}
	if downloadURL == "" {
		return "", fmt.Errorf("no matching asset found for %s/%s (expected %s)", runtime.GOOS, runtime.GOARCH, assetName)
	}
	req, err := http.NewRequest("GET", downloadURL, nil)
	if err != nil {
		return "", fmt.Errorf("creating download request: %w", err)
	}
	req.Header.Set("User-Agent", "rigrun-updater/"+u.config.CurrentVersion)
	resp, err := u.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("downloading update: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("download returned status %d", resp.StatusCode)
	}
	tmpDir := os.TempDir()
	tmpFile, err := os.CreateTemp(tmpDir, "rigrun-update-*")
	if err != nil {
		return "", fmt.Errorf("creating temp file: %w", err)
	}
	defer tmpFile.Close()
	_, err = io.Copy(tmpFile, io.LimitReader(resp.Body, 200<<20))
	if err != nil {
		os.Remove(tmpFile.Name())
		return "", fmt.Errorf("writing update file: %w", err)
	}
	return tmpFile.Name(), nil
}

func (u *Updater) VerifyUpdate(path string, expectedChecksum string) error {
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("opening file for verification: %w", err)
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return fmt.Errorf("computing checksum: %w", err)
	}
	actualChecksum := hex.EncodeToString(h.Sum(nil))
	expectedChecksum = strings.TrimSpace(strings.ToLower(expectedChecksum))
	actualChecksum = strings.TrimSpace(strings.ToLower(actualChecksum))
	if actualChecksum != expectedChecksum {
		return fmt.Errorf("checksum mismatch: expected %s, got %s", expectedChecksum, actualChecksum)
	}
	return nil
}

// IsEmbeddedInDesktopBundle reports whether this executable is the copy of the
// server that ships INSIDE the Electron desktop bundle.
//
// FINISH.md [[P0-2989]]. `DownloadUpdate`, `VerifyUpdate` and `ApplyUpdate` had
// zero non-test callers, and the row asks for a caller or a stated decision.
// The decision, measured rather than asserted:
//
//	THIS PACKAGE IS THE STANDALONE SERVER'S SELF-UPDATER. `ApplyUpdate`
//	replaces `os.Executable()` in place. The only artefact RigRun ships today
//	is the Electron desktop bundle, and inside it that path is
//	`.../resources/backend/rigrun-server[.exe]` -- a file owned by a DIFFERENT
//	updater:
//
//	  * macOS. electron-builder.yml sets `hardenedRuntime: true` and names
//	    this binary in `mac.binaries` so it is signed with the bundle, and
//	    the release lane notarises the result. Swapping a nested Mach-O
//	    invalidates the bundle's signature; the next launch is refused by
//	    Gatekeeper and "Open Anyway" does not help, because the Team ID no
//	    longer matches. A successful self-update would brick the app.
//	  * Windows/Linux. electron-updater replaces the whole install tree on the
//	    next application update, so a swap here is silently reverted -- and
//	    between the two events the installed tree no longer matches what was
//	    signed and published.
//
// So wiring the desktop server to this would be worse than leaving it unwired,
// and "unwired" was only ever an accident. This makes it a REFUSAL: the
// functions keep their contract for a standalone install, and the one context
// where applying is unsafe answers with the reason instead of doing it.
//
// Detected structurally rather than by an environment variable on purpose. The
// property that makes the swap unsafe is WHERE THE BINARY LIVES, and a variable
// the desktop forgets to set would fail open.
func IsEmbeddedInDesktopBundle(executable string) bool {
	// Normalize Windows backslashes on every OS before Clean/ToSlash because
	// filepath.ToSlash only replaces os.PathSeparator ('/' on Unix).
	clean := filepath.ToSlash(filepath.Clean(strings.ReplaceAll(executable, "\\", "/")))
	// `<install>/resources/backend/rigrun-server(.exe)` on Windows and Linux,
	// `RigRun.app/Contents/Resources/backend/rigrun-server` on macOS. Matched
	// case-insensitively because macOS capitalises `Resources` and Windows
	// filesystems are case-insensitive anyway.
	lower := strings.ToLower(clean)
	return strings.Contains(lower, "/resources/backend/")
}

func (u *Updater) ApplyUpdate(updatePath string) error {
	currentBinary, err := os.Executable()
	if err != nil {
		return fmt.Errorf("locating current binary: %w", err)
	}
	currentBinary, err = filepath.EvalSymlinks(currentBinary)
	if err != nil {
		return fmt.Errorf("resolving symlinks: %w", err)
	}
	if IsEmbeddedInDesktopBundle(currentBinary) {
		return fmt.Errorf(
			"refusing to self-update %s: this server is packaged inside the RigRun desktop "+
				"application, which is updated as one signed bundle by electron-updater. "+
				"Replacing this binary in place invalidates the bundle signature on macOS and "+
				"is discarded by the next application update elsewhere. Update the application",
			currentBinary)
	}
	if runtime.GOOS == "windows" {
		return u.applyUpdateWindows(updatePath, currentBinary)
	}
	return u.applyUpdateUnix(updatePath, currentBinary)
}

func (u *Updater) applyUpdateUnix(updatePath, currentBinary string) error {
	info, err := os.Stat(currentBinary)
	if err != nil {
		return fmt.Errorf("stat current binary: %w", err)
	}
	if err := os.Chmod(updatePath, info.Mode()); err != nil {
		return fmt.Errorf("setting permissions: %w", err)
	}
	dir := filepath.Dir(currentBinary)
	newPath := filepath.Join(dir, ".rigrun-update-new")
	if err := copyFile(updatePath, newPath); err != nil {
		return fmt.Errorf("copying update: %w", err)
	}
	if err := os.Chmod(newPath, info.Mode()); err != nil {
		os.Remove(newPath)
		return fmt.Errorf("setting permissions on new binary: %w", err)
	}
	if err := os.Rename(newPath, currentBinary); err != nil {
		os.Remove(newPath)
		return fmt.Errorf("replacing binary: %w", err)
	}
	os.Remove(updatePath)
	return nil
}

func (u *Updater) applyUpdateWindows(updatePath, currentBinary string) error {
	dir := filepath.Dir(currentBinary)
	oldBinary := filepath.Join(dir, ".rigrun-old.exe")
	os.Remove(oldBinary)
	if err := os.Rename(currentBinary, oldBinary); err != nil {
		return fmt.Errorf("renaming current binary: %w", err)
	}
	if err := copyFile(updatePath, currentBinary); err != nil {
		os.Rename(oldBinary, currentBinary)
		return fmt.Errorf("installing new binary: %w", err)
	}
	os.Remove(updatePath)
	return nil
}

func copyFile(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.Create(dst)
	if err != nil {
		return err
	}
	defer out.Close()
	if _, err := io.Copy(out, in); err != nil {
		return err
	}
	return out.Close()
}

// PlatformAssetName is the release asset name the running platform's
// self-update looks for. Exported so that cmd/installer asks THIS package
// instead of spelling a second convention of its own: FINISH.md P0-2724 found
// THREE naming conventions in a tree that can only have one, and the comment
// that noticed the conflict compared the two that were both wrong.
func PlatformAssetName() string { return platformAssetName() }

func platformAssetName() string {
	return platformAssetNameFor(runtime.GOOS, runtime.GOARCH)
}

func platformAssetNameFor(goos, goarch string) string {
	ext := ""
	if goos == "windows" {
		ext = ".exe"
	}
	return fmt.Sprintf("rigrun-server-%s-%s%s", goos, goarch, ext)
}

func normalizeVersion(v string) string {
	return strings.TrimPrefix(strings.TrimSpace(v), "v")
}

// CompareVersions compares two semver version strings.
// Returns -1 if a < b, 0 if a == b, 1 if a > b.
func CompareVersions(a, b string) int {
	aParts := parseVersion(normalizeVersion(a))
	bParts := parseVersion(normalizeVersion(b))
	for i := 0; i < 3; i++ {
		if aParts[i] < bParts[i] {
			return -1
		}
		if aParts[i] > bParts[i] {
			return 1
		}
	}
	return 0
}

func parseVersion(v string) [3]int {
	var parts [3]int
	if idx := strings.Index(v, "-"); idx >= 0 {
		v = v[:idx]
	}
	segments := strings.Split(v, ".")
	for i := 0; i < 3 && i < len(segments); i++ {
		n := 0
		for _, c := range segments[i] {
			if c >= '0' && c <= '9' {
				n = n*10 + int(c-'0')
			}
		}
		parts[i] = n
	}
	return parts
}
