// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cache

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// P1-20 at the package level: the manager must always be able to say whether
// its semantic half can work, and must never sit in the state the item
// describes — configured-looking and permanently unable to hit — without
// saying so.

func TestFreshManagerReportsThatItHasNoEmbedder(t *testing.T) {
	m := NewCacheManager(nil, nil)

	st := m.SemanticState()
	if st.Active {
		t.Fatal("a manager with no embedding function reports semantic caching active")
	}
	if st.Reason != SemanticReasonNoEmbedder {
		t.Fatalf("reason = %q, want %q", st.Reason, SemanticReasonNoEmbedder)
	}

	// And it must not pretend otherwise once used.
	m.Store("a question", "an answer", "local")
	if n := m.SemanticCacheSize(); n != 0 {
		t.Fatalf("semantic cache holds %d entries with no embedder; Store should not have written one", n)
	}
	if _, hit := m.Lookup("a question that is different"); hit != CacheHitNone {
		t.Fatal("a semantic hit occurred with no embedding function installed")
	}
}

func TestEmbedderFailuresSwitchSemanticCachingOffWithAReason(t *testing.T) {
	m := NewCacheManager(nil, nil)
	boom := errors.New("connection refused")
	m.SetEmbeddingProvider("ollama:nomic-embed-text", func(string) ([]float64, error) {
		return nil, boom
	})

	if !m.SemanticState().Active {
		t.Fatal("semantic caching is not active immediately after installing an embedder")
	}

	for i := 0; i < semanticFailureLimit; i++ {
		m.Lookup("some query")
	}

	st := m.SemanticState()
	if st.Active {
		t.Fatalf("semantic caching still reports active after %d consecutive embedding failures", semanticFailureLimit)
	}
	if !strings.Contains(st.Reason, "connection refused") {
		t.Fatalf("reason %q does not carry the underlying error, so an operator cannot act on it", st.Reason)
	}
	if !strings.Contains(st.Reason, "ollama:nomic-embed-text") {
		t.Fatalf("reason %q does not name the provider", st.Reason)
	}
}

func TestATransientFailureDoesNotDisableSemanticCaching(t *testing.T) {
	m := NewCacheManager(nil, nil)
	fail := true
	m.SetEmbeddingProvider("flaky", func(text string) ([]float64, error) {
		if fail {
			fail = false
			return nil, errors.New("temporary")
		}
		return SimpleHashEmbedding(text)
	})

	m.Lookup("first")  // fails
	m.Lookup("second") // succeeds, clears the counter
	for i := 0; i < semanticFailureLimit-1; i++ {
		m.Lookup("more")
	}

	if st := m.SemanticState(); !st.Active {
		t.Fatalf("one transient failure disabled semantic caching: %q", st.Reason)
	}
}

func TestUnknownProviderIsRefusedRatherThanFallingBack(t *testing.T) {
	m := NewFromConfig(Config{
		Enabled:         true,
		SemanticEnabled: true,
		Provider:        "olama", // a typo
		Threshold:       SemanticDefaultThreshold,
		MaxEntries:      SemanticDefaultMaxSize,
	})

	st := m.SemanticState()
	if st.Active {
		t.Fatal("a misspelled provider silently produced a working embedder; " +
			"a typo must not decide which embedding model the cache uses")
	}
	if !strings.Contains(st.Reason, "olama") {
		t.Fatalf("reason %q does not quote the bad value back", st.Reason)
	}
}

func TestSemanticCanBeTurnedOffByEnvironment(t *testing.T) {
	t.Setenv(EnvSemantic, "off")

	m := NewFromEnv()
	st := m.SemanticState()
	if st.Active {
		t.Fatalf("%s=off did not disable semantic caching", EnvSemantic)
	}
	if !strings.Contains(st.Reason, EnvSemantic) {
		t.Fatalf("reason %q does not name the variable that caused it", st.Reason)
	}
}

func TestConfigFromEnvDefaultsNeedNoConfiguration(t *testing.T) {
	for _, k := range []string{EnvSemantic, EnvEmbedProvider, EnvEmbedURL, EnvEmbedModel,
		EnvThreshold, EnvMaxEntries, "RIGRUN_EMBED_URL", "RIGRUN_EMBED_MODEL"} {
		t.Setenv(k, "")
	}

	cfg := ConfigFromEnv()
	if !cfg.SemanticEnabled {
		t.Error("semantic caching is off by default; it should need no configuration to work")
	}
	if cfg.Provider != "ollama" {
		t.Errorf("default provider = %q, want ollama", cfg.Provider)
	}
	if cfg.EmbedURL != DefaultEmbedURL {
		t.Errorf("default embed URL = %q, want %q", cfg.EmbedURL, DefaultEmbedURL)
	}
	if cfg.EmbedModel != DefaultEmbedModel {
		t.Errorf("default embed model = %q, want %q", cfg.EmbedModel, DefaultEmbedModel)
	}
	if cfg.Threshold != SemanticDefaultThreshold {
		t.Errorf("default threshold = %v, want %v", cfg.Threshold, SemanticDefaultThreshold)
	}
}

func TestMemoryEmbedSettingsAreInheritedWhenCacheOnesAreUnset(t *testing.T) {
	t.Setenv(EnvEmbedURL, "")
	t.Setenv(EnvEmbedModel, "")
	t.Setenv("RIGRUN_EMBED_URL", "http://embedhost:9999")
	t.Setenv("RIGRUN_EMBED_MODEL", "all-minilm")

	cfg := ConfigFromEnv()
	if cfg.EmbedURL != "http://embedhost:9999" {
		t.Errorf("embed URL = %q; an operator who configured the memory embedder should not have to configure it twice", cfg.EmbedURL)
	}
	if cfg.EmbedModel != "all-minilm" {
		t.Errorf("embed model = %q, want all-minilm", cfg.EmbedModel)
	}
}

// TestFileConfigIsHonoured.
//
// config.example.toml has advertised [cache] semantic_enabled and
// semantic_threshold since long before P1-20, and nothing on the server ever
// read either: config.CacheConfig reached only `rigrun config`, for display.
// A knob the product documents and ignores is the same defect as a subsystem
// with no callers.
func TestFileConfigIsHonoured(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	for _, k := range []string{EnvSemantic, EnvThreshold, EnvMaxEntries, EnvEmbedProvider} {
		t.Setenv(k, "")
	}

	dir := filepath.Join(home, ".rigrun")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	body := "[cache]\nenabled = true\nttl_hours = 6\nmax_size = 4242\nsemantic_enabled = false\nsemantic_threshold = 0.71\n"
	if err := os.WriteFile(filepath.Join(dir, "config.toml"), []byte(body), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}

	cfg := ConfigFromEnv()
	if cfg.SemanticEnabled {
		t.Error("[cache] semantic_enabled = false was ignored")
	}
	if cfg.Threshold != 0.71 {
		t.Errorf("threshold = %v, want the configured 0.71", cfg.Threshold)
	}
	if cfg.MaxEntries != 4242 {
		t.Errorf("max entries = %d, want the configured 4242", cfg.MaxEntries)
	}
	if cfg.TTL != 6*time.Hour {
		t.Errorf("ttl = %v, want 6h", cfg.TTL)
	}
}

// TestEnvironmentBeatsTheFile pins the documented precedence.
func TestEnvironmentBeatsTheFile(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)

	dir := filepath.Join(home, ".rigrun")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.toml"),
		[]byte("[cache]\nenabled = true\nsemantic_enabled = false\nsemantic_threshold = 0.5\n"), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}

	t.Setenv(EnvThreshold, "0.88")
	cfg := ConfigFromEnv()
	if cfg.Threshold != 0.88 {
		t.Errorf("threshold = %v; the environment must override the file", cfg.Threshold)
	}
}
