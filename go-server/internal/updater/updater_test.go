// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package updater

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type mockHTTPClient struct {
	doFunc func(req *http.Request) (*http.Response, error)
}

func (m *mockHTTPClient) Do(req *http.Request) (*http.Response, error) {
	return m.doFunc(req)
}

func mockReleaseResponse(tagName, body string) *http.Response {
	release := ReleaseInfo{
		TagName:     tagName,
		Name:        "Release " + tagName,
		Body:        body,
		PublishedAt: "2026-01-29T00:00:00Z",
		Assets: []ReleaseAsset{
			{
				Name:               platformAssetName(),
				Size:               1024000,
				BrowserDownloadURL: "https://example.com/download/" + platformAssetName(),
			},
			{
				Name:               "checksums.txt",
				Size:               512,
				BrowserDownloadURL: "https://example.com/download/checksums.txt",
			},
		},
	}
	data, _ := json.Marshal(release)
	return &http.Response{
		StatusCode: 200,
		Body:       io.NopCloser(bytes.NewReader(data)),
		Header:     make(http.Header),
	}
}

func TestCompareVersions(t *testing.T) {
	tests := []struct {
		name     string
		a, b     string
		expected int
	}{
		{"equal", "1.0.0", "1.0.0", 0},
		{"a greater major", "2.0.0", "1.0.0", 1},
		{"b greater major", "1.0.0", "2.0.0", -1},
		{"a greater minor", "1.2.0", "1.1.0", 1},
		{"b greater minor", "1.1.0", "1.2.0", -1},
		{"a greater patch", "1.0.2", "1.0.1", 1},
		{"b greater patch", "1.0.1", "1.0.2", -1},
		{"with v prefix", "v1.2.3", "1.2.3", 0},
		{"both v prefix", "v2.0.0", "v1.9.9", 1},
		{"pre-release ignored", "1.1.0-beta", "1.0.9", 1},
		{"complex version", "1.10.0", "1.9.9", 1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result := CompareVersions(tt.a, tt.b)
			if result != tt.expected {
				t.Errorf("CompareVersions(%q, %q) = %d, want %d", tt.a, tt.b, result, tt.expected)
			}
		})
	}
}

func TestNormalizeVersion(t *testing.T) {
	tests := []struct {
		input    string
		expected string
	}{
		{"v1.0.0", "1.0.0"},
		{"1.0.0", "1.0.0"},
		{"  v2.1.3  ", "2.1.3"},
	}
	for _, tt := range tests {
		result := normalizeVersion(tt.input)
		if result != tt.expected {
			t.Errorf("normalizeVersion(%q) = %q, want %q", tt.input, result, tt.expected)
		}
	}
}

func TestOfflineModeSkipsCheck(t *testing.T) {
	u := New(Config{
		Enabled:        true,
		OfflineMode:    true,
		CurrentVersion: "1.0.0",
	})
	release, err := u.CheckForUpdate()
	if err == nil {
		t.Error("expected error when offline, got nil")
	}
	if release != nil {
		t.Error("expected nil release when offline")
	}
	if !strings.Contains(err.Error(), "offline") {
		t.Errorf("expected error to mention offline, got: %s", err.Error())
	}
}

func TestOfflineModeSkipsGetLatestRelease(t *testing.T) {
	u := New(Config{
		Enabled:        true,
		OfflineMode:    true,
		CurrentVersion: "1.0.0",
	})
	_, err := u.GetLatestRelease()
	if err == nil {
		t.Error("expected error when offline")
	}
}

func TestOfflineModeSkipsDownload(t *testing.T) {
	u := New(Config{
		Enabled:        true,
		OfflineMode:    true,
		CurrentVersion: "1.0.0",
	})
	_, err := u.DownloadUpdate(&ReleaseInfo{})
	if err == nil {
		t.Error("expected error when offline")
	}
}

func TestDisabledUpdaterSkipsCheck(t *testing.T) {
	u := New(Config{
		Enabled:        false,
		OfflineMode:    false,
		CurrentVersion: "1.0.0",
	})
	release, err := u.CheckForUpdate()
	if err == nil {
		t.Error("expected error when disabled, got nil")
	}
	if release != nil {
		t.Error("expected nil release when disabled")
	}
}

func TestVerifyUpdateValidChecksum(t *testing.T) {
	u := New(Config{CurrentVersion: "1.0.0"})
	tmpDir := t.TempDir()
	tmpFile := filepath.Join(tmpDir, "test-binary")
	content := []byte("test binary content for checksum verification")
	if err := os.WriteFile(tmpFile, content, 0644); err != nil {
		t.Fatal(err)
	}
	h := sha256.Sum256(content)
	expectedChecksum := hex.EncodeToString(h[:])
	err := u.VerifyUpdate(tmpFile, expectedChecksum)
	if err != nil {
		t.Errorf("expected valid checksum to pass, got error: %v", err)
	}
}

func TestVerifyUpdateInvalidChecksum(t *testing.T) {
	u := New(Config{CurrentVersion: "1.0.0"})
	tmpDir := t.TempDir()
	tmpFile := filepath.Join(tmpDir, "test-binary")
	if err := os.WriteFile(tmpFile, []byte("content"), 0644); err != nil {
		t.Fatal(err)
	}
	err := u.VerifyUpdate(tmpFile, "0000000000000000000000000000000000000000000000000000000000000000")
	if err == nil {
		t.Error("expected checksum mismatch error, got nil")
	}
	if !strings.Contains(err.Error(), "mismatch") {
		t.Errorf("expected mismatch error, got: %v", err)
	}
}

func TestVerifyUpdateCaseInsensitive(t *testing.T) {
	u := New(Config{CurrentVersion: "1.0.0"})
	tmpDir := t.TempDir()
	tmpFile := filepath.Join(tmpDir, "test-binary")
	content := []byte("test content")
	if err := os.WriteFile(tmpFile, content, 0644); err != nil {
		t.Fatal(err)
	}
	h := sha256.Sum256(content)
	upperChecksum := strings.ToUpper(hex.EncodeToString(h[:]))
	err := u.VerifyUpdate(tmpFile, upperChecksum)
	if err != nil {
		t.Errorf("expected case-insensitive match to pass, got error: %v", err)
	}
}

func TestVerifyUpdateFileNotFound(t *testing.T) {
	u := New(Config{CurrentVersion: "1.0.0"})
	err := u.VerifyUpdate("/nonexistent/path", "abc123")
	if err == nil {
		t.Error("expected error for missing file, got nil")
	}
}

func TestGetUpdateInfoNewVersionAvailable(t *testing.T) {
	mock := &mockHTTPClient{
		doFunc: func(req *http.Request) (*http.Response, error) {
			return mockReleaseResponse("v2.0.0", "New features"), nil
		},
	}
	u := New(Config{
		Enabled:        true,
		CurrentVersion: "1.0.0",
		HTTPClient:     mock,
	})
	info, err := u.GetUpdateInfo()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if info == nil {
		t.Fatal("expected update info, got nil")
	}
	if info.LatestVersion != "2.0.0" {
		t.Errorf("expected version 2.0.0, got %s", info.LatestVersion)
	}
	if info.CurrentVersion != "1.0.0" {
		t.Errorf("expected current version 1.0.0, got %s", info.CurrentVersion)
	}
	if info.DownloadSize != 1024000 {
		t.Errorf("expected size 1024000, got %d", info.DownloadSize)
	}
}

func TestGetUpdateInfoAlreadyUpToDate(t *testing.T) {
	mock := &mockHTTPClient{
		doFunc: func(req *http.Request) (*http.Response, error) {
			return mockReleaseResponse("v1.0.0", "Current release"), nil
		},
	}
	u := New(Config{
		Enabled:        true,
		CurrentVersion: "1.0.0",
		HTTPClient:     mock,
	})
	info, err := u.GetUpdateInfo()
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if info != nil {
		t.Errorf("expected nil info when up-to-date, got %+v", info)
	}
}

func TestIsUpdateAvailable(t *testing.T) {
	mock := &mockHTTPClient{
		doFunc: func(req *http.Request) (*http.Response, error) {
			return mockReleaseResponse("v2.0.0", "New version"), nil
		},
	}
	u := New(Config{
		Enabled:        true,
		CurrentVersion: "1.0.0",
		HTTPClient:     mock,
	})
	if !u.IsUpdateAvailable() {
		t.Error("expected update to be available")
	}
}

func TestIsUpdateAvailableWhenCurrent(t *testing.T) {
	mock := &mockHTTPClient{
		doFunc: func(req *http.Request) (*http.Response, error) {
			return mockReleaseResponse("v1.0.0", ""), nil
		},
	}
	u := New(Config{
		Enabled:        true,
		CurrentVersion: "1.0.0",
		HTTPClient:     mock,
	})
	if u.IsUpdateAvailable() {
		t.Error("expected no update available when version matches")
	}
}

func TestCheckForUpdateAPIError(t *testing.T) {
	mock := &mockHTTPClient{
		doFunc: func(req *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode: 404,
				Body:       io.NopCloser(strings.NewReader("not found")),
				Header:     make(http.Header),
			}, nil
		},
	}
	u := New(Config{
		Enabled:        true,
		CurrentVersion: "1.0.0",
		HTTPClient:     mock,
	})
	_, err := u.CheckForUpdate()
	if err == nil {
		t.Error("expected error on 404, got nil")
	}
}

func TestPlatformAssetName(t *testing.T) {
	name := platformAssetName()
	if !strings.HasPrefix(name, "rigrun-") {
		t.Errorf("expected asset name to start with rigrun-, got %s", name)
	}
}

func TestParseVersion(t *testing.T) {
	tests := []struct {
		input    string
		expected [3]int
	}{
		{"1.2.3", [3]int{1, 2, 3}},
		{"0.0.1", [3]int{0, 0, 1}},
		{"10.20.30", [3]int{10, 20, 30}},
		{"1.0.0-beta", [3]int{1, 0, 0}},
		{"1.2", [3]int{1, 2, 0}},
		{"1", [3]int{1, 0, 0}},
	}
	for _, tt := range tests {
		result := parseVersion(tt.input)
		if result != tt.expected {
			t.Errorf("parseVersion(%q) = %v, want %v", tt.input, result, tt.expected)
		}
	}
}
