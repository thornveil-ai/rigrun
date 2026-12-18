// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"crypto/tls"
	"testing"
	"time"
)

// Item 27: transport_test.go - SC-8 Transport Security Tests

func TestNewTransportSecurity_Defaults(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity()
	if ts == nil {
		t.Fatal("NewTransportSecurity returned nil")
	}
	if !ts.IsEnforceMode() {
		t.Error("expected enforce mode to be true by default")
	}
}

func TestNewTransportSecurity_WithEnforceMode(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity(WithEnforceMode(true))
	if !ts.IsEnforceMode() {
		t.Error("expected enforce mode true")
	}
}

func TestNewTransportSecurity_WithoutEnforcement(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity(WithoutEnforcement())
	if ts.IsEnforceMode() {
		t.Error("expected enforce mode false after WithoutEnforcement")
	}
}

func TestGetTLSConfig_NotNil(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity()
	cfg := ts.GetTLSConfig()
	if cfg == nil {
		t.Fatal("GetTLSConfig returned nil")
	}
}

// P0-51. DocumentedTLSFloor is the single source of truth for the TLS floor
// RigRun publishes. Every compliance document, every user-facing string and
// every gate reads this value (the docs gate does so via
// scripts/tls-floor.json, which is generated from it), so the floor has one
// value and drifting the code away from the prose is a build failure rather
// than a discrepancy.
//
// The floor is TLS 1.2, and that is a decision, not an oversight:
//
//   - Every constant and config default in the tree is already 1.2, with
//     ZERO exceptions. (An earlier census named deploy/configs/config-secret.toml
//     as a 1.3 exception; that file does not exist anywhere in the repository,
//     tracked or untracked. Verified 2026-08-24.)
//   - Raising the floor to 1.3 would refuse every TLS 1.2-only peer, which is
//     a compatibility decision with real operational cost -- older clients and
//     TLS-terminating middleboxes -- taken in exchange for nothing measurable,
//     since MaxVersion is already 1.3 and any modern peer negotiates 1.3 today.
//   - config.Validate deliberately accepts both TLS1.2 and TLS1.3, so an
//     operator who needs a 1.3-only posture already has one. Hardcoding 1.3
//     would remove that choice rather than add safety.
//
// A claim that matches the code is worth more than a claim that sounds better.
// Because the PKI endpoint now reports the version it actually negotiated
// (see internal/server/pki_tls_observed_test.go), a deployment talking 1.3 is
// visibly talking 1.3 -- without the product having to assert it in advance.
const DocumentedTLSFloor = tls.VersionTLS12

// TestGetTLSConfig_MinVersion is cited by name in docs/STIG_CHECKLIST.md and
// docs/TEST_PLAN.md as the evidence for RigRun's TLS floor.
//
// It previously asserted `cfg.MinVersion < tls.VersionTLS12` -- a floor under
// the floor. That assertion passes at 1.2 AND at 1.3, so it could not tell the
// two apart, which is precisely why documents citing it were able to claim a
// 1.3 minimum for years while the code enforced 1.2. It would also have passed
// on a server one full version below what those documents claimed.
//
// It now asserts equality with DocumentedTLSFloor, so it fails if the floor
// drops (the defect) and equally if the floor is raised without updating the
// published floor (the drift that created this mess).
func TestGetTLSConfig_MinVersion(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity()
	cfg := ts.GetTLSConfig()

	if cfg.MinVersion != DocumentedTLSFloor {
		t.Errorf("GetTLSConfig().MinVersion = %s (0x%04x), want exactly %s (0x%04x).\n"+
			"This test is cited as the evidence for RigRun's published TLS floor; if the floor "+
			"genuinely changed, change DocumentedTLSFloor and every document that publishes it "+
			"in the same commit -- do not relax this assertion.",
			tls.VersionName(cfg.MinVersion), cfg.MinVersion,
			tls.VersionName(DocumentedTLSFloor), DocumentedTLSFloor)
	}

	// Guard the guard: the constant the config is built from must itself be
	// the documented floor, or the check above is satisfied by a coincidence.
	if MinTLSVersion != DocumentedTLSFloor {
		t.Errorf("MinTLSVersion = %s, want %s -- the enforced constant and the documented floor have diverged",
			tls.VersionName(MinTLSVersion), tls.VersionName(DocumentedTLSFloor))
	}

	// A floor is only meaningful if something below it is actually refused.
	// Assert the negative directly rather than inferring it from the field.
	for _, below := range []uint16{tls.VersionTLS10, tls.VersionTLS11} {
		if cfg.MinVersion <= below {
			t.Errorf("MinVersion %s does not refuse %s", tls.VersionName(cfg.MinVersion), tls.VersionName(below))
		}
	}
}

func TestGetTLSConfig_HasCipherSuites(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity()
	cfg := ts.GetTLSConfig()
	if len(cfg.CipherSuites) == 0 {
		t.Error("expected non-empty cipher suites")
	}
}

func TestGetTLSConfig_NoWeakCiphers(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity()
	cfg := ts.GetTLSConfig()
	for _, suite := range cfg.CipherSuites {
		if _, weak := WeakCipherSuites[suite]; weak {
			t.Errorf("TLS config contains weak cipher suite: 0x%04x", suite)
		}
	}
}

func TestGetSecureTransport_NotNil(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity()
	transport := ts.GetSecureTransport()
	if transport == nil {
		t.Fatal("GetSecureTransport returned nil")
	}
}

func TestGetSecureTransport_TLSHandshakeTimeout(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity()
	transport := ts.GetSecureTransport()
	if transport.TLSHandshakeTimeout <= 0 {
		t.Error("expected positive TLS handshake timeout")
	}
}

func TestSetEnforceMode_Toggle(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity()
	ts.SetEnforceMode(false)
	if ts.IsEnforceMode() {
		t.Error("expected enforce mode false after setting false")
	}
	ts.SetEnforceMode(true)
	if !ts.IsEnforceMode() {
		t.Error("expected enforce mode true after setting true")
	}
}

func TestPinCertificate_Success(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity()
	certPEM := []byte("-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----")
	err := ts.PinCertificate("test-host", certPEM)
	if err != nil {
		t.Logf("PinCertificate returned error (may require valid PEM): %v", err)
	}
}

func TestGetPinnedCertificates_Empty(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity()
	pinned := ts.GetPinnedCertificates()
	if len(pinned) != 0 {
		t.Errorf("expected empty pinned certs, got %d", len(pinned))
	}
}

func TestUnpinCertificate(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity()
	ts.UnpinCertificate("nonexistent-host")
	// Should not panic
}

func TestGetApprovedCipherSuites_NonEmpty(t *testing.T) {
	t.Parallel()

	suites := GetApprovedCipherSuites()
	if len(suites) == 0 {
		t.Error("expected non-empty approved cipher suites")
	}
}

func TestGetApprovedCipherSuites_NoWeakCiphers(t *testing.T) {
	t.Parallel()

	suites := GetApprovedCipherSuites()
	for _, suite := range suites {
		if _, weak := WeakCipherSuites[suite]; weak {
			t.Errorf("approved list contains weak cipher: 0x%04x", suite)
		}
	}
}

// TestMinTLSVersionConstant is cited by docs/STIG_CHECKLIST.md alongside
// TestGetTLSConfig_MinVersion. Same correction: `< tls.VersionTLS12` could not
// distinguish a 1.2 floor from a 1.3 one.
func TestMinTLSVersionConstant(t *testing.T) {
	t.Parallel()

	if MinTLSVersion != DocumentedTLSFloor {
		t.Errorf("MinTLSVersion = %s, want exactly %s (DocumentedTLSFloor)",
			tls.VersionName(MinTLSVersion), tls.VersionName(DocumentedTLSFloor))
	}
}

// TestPreferredTLSVersionConstant is cited by docs/STIG_CHECKLIST.md:104 as
// validating TLS 1.3. It asserted `PreferredTLSVersion < tls.VersionTLS12`,
// which would have passed with the preferred version silently lowered to 1.2 --
// so the one constant that genuinely is 1.3 had no test defending it either.
func TestPreferredTLSVersionConstant(t *testing.T) {
	t.Parallel()

	if PreferredTLSVersion != tls.VersionTLS13 {
		t.Errorf("PreferredTLSVersion = %s, want exactly %s",
			tls.VersionName(PreferredTLSVersion), tls.VersionName(tls.VersionTLS13))
	}
	if PreferredTLSVersion <= MinTLSVersion {
		t.Errorf("PreferredTLSVersion %s must be above the floor %s to mean anything",
			tls.VersionName(PreferredTLSVersion), tls.VersionName(MinTLSVersion))
	}
}

func TestDefaultDialTimeoutConstant(t *testing.T) {
	t.Parallel()

	if DefaultDialTimeout <= 0 {
		t.Error("DefaultDialTimeout must be positive")
	}
}

func TestDefaultHandshakeTimeoutConstant(t *testing.T) {
	t.Parallel()

	if DefaultHandshakeTimeout <= 0 {
		t.Error("DefaultHandshakeTimeout must be positive")
	}
}

func TestWeakCipherSuites_NotEmpty(t *testing.T) {
	t.Parallel()

	if len(WeakCipherSuites) == 0 {
		t.Error("WeakCipherSuites map should not be empty")
	}
}

func TestWeakCipherSuites_ContainsKnownWeak(t *testing.T) {
	t.Parallel()

	knownWeak := []uint16{
		tls.TLS_RSA_WITH_RC4_128_SHA,
		tls.TLS_RSA_WITH_3DES_EDE_CBC_SHA,
	}
	for _, suite := range knownWeak {
		if _, found := WeakCipherSuites[suite]; !found {
			t.Errorf("WeakCipherSuites missing known weak cipher: 0x%04x", suite)
		}
	}
}

func TestFIPSCipherFiltering(t *testing.T) {
	t.Parallel()

	if !IsFIPSMode() {
		t.Skip("FIPS mode not enabled")
	}
	ts := NewTransportSecurity()
	cfg := ts.GetTLSConfig()
	for _, suite := range cfg.CipherSuites {
		name := tls.CipherSuiteName(suite)
		if name == "TLS_CHACHA20_POLY1305_SHA256" {
			t.Error("ChaCha20 cipher should not be present in FIPS mode")
		}
	}
}

func TestTransportTimeouts_Reasonable(t *testing.T) {
	t.Parallel()

	if DefaultDialTimeout > 60*time.Second {
		t.Error("DefaultDialTimeout seems too high (>60s)")
	}
	if DefaultHandshakeTimeout > 60*time.Second {
		t.Error("DefaultHandshakeTimeout seems too high (>60s)")
	}
}

func TestWithTransportAuditLogger_NilSafe(t *testing.T) {
	t.Parallel()

	ts := NewTransportSecurity(WithTransportAuditLogger(nil))
	if ts == nil {
		t.Fatal("NewTransportSecurity returned nil with nil audit logger")
	}
}
