// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package config provides unified configuration loading and management for rigrun.
//
// Supports both TOML and JSON configuration formats, with sensible defaults,
// environment variable overrides, and validation.
//
// Configuration file locations (in order of precedence):
//   - ~/.rigrun/config.toml
//   - ~/.rigrun/config.json
//   - Built-in defaults
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/BurntSushi/toml"
	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// CONFIG STRUCTURES

// Config represents the complete rigrun configuration.
type Config struct {
	mu sync.RWMutex // protects concurrent Get/Set access

	// General settings
	Version      string `toml:"version" json:"version"`
	DefaultModel string `toml:"default_model" json:"default_model"`

	// DeploymentProfile controls security posture. Valid: "development", "production", "il5".
	DeploymentProfile string `toml:"deployment_profile" json:"deployment_profile"`

	// Routing configuration
	Routing RoutingConfig `toml:"routing" json:"routing"`

	// Local (Ollama) configuration
	Local LocalConfig `toml:"local" json:"local"`

	// Cloud (OpenRouter) configuration
	Cloud CloudConfig `toml:"cloud" json:"cloud"`

	// Security configuration
	Security SecurityConfig `toml:"security" json:"security"`

	// Consent configuration (IL5 AC-8 compliance)
	Consent ConsentConfig `toml:"consent" json:"consent"`

	// Cache configuration
	Cache CacheConfig `toml:"cache" json:"cache"`

	// P3-6: the [ui] section is gone. Theme, show_cost, show_tokens,
	// compact_mode, vim_mode, tutorial_completed and tutorial_step were read
	// only by the full-screen terminal UI, and when that was retired all seven
	// became keys a user could set that reached nothing -- the same defect
	// P1-20 found in [cache]. Removed rather than left inert.
	//
	// Existing config files keep working: DecodeFile ignores unknown keys, so
	// a stale [ui] section is skipped rather than rejected.

	// Sandbox configuration (code execution)
	Sandbox SandboxConfig `toml:"sandbox" json:"sandbox"`

	// Files configuration (upload scanning and per-user storage quota)
	Files FilesConfig `toml:"files" json:"files"`

	// Whisper configuration (voice input / speech-to-text).
	//
	// FINISH.md P3-73/P3-479. This section is the thing that did not exist.
	// `server.WhisperConfig` was a declared type the shipped binary never
	// assigned, so `/health` never carried a `whisper` key, the microphone
	// never rendered, and POST /v1/audio/transcribe answered 503 on every
	// install ever built. ADR 0002 recorded the opposite -- "deployment
	// operator must explicitly enable" -- and reached its disposition on the
	// strength of a switch that was not there.
	//
	// It is a real switch now. See WhisperConfig for how it is meant to be
	// SET, which is deliberately not "open this file in a text editor".
	Whisper WhisperConfig `toml:"whisper" json:"whisper"`
}

// WhisperConfig configures speech-to-text.
//
// HOW THIS IS MEANT TO BE SET, AND WHY THAT MATTERS (P0-194)
// ---------------------------------------------------------
// The owner's standing rule is that RigRun does its own setup and never sends
// a user to another application. A config section nobody can discover is a
// control that exists on paper -- which is the defect P3-73 started as, so
// shipping "edit ~/.rigrun/config.toml" as the ONLY way in would close the row
// by repeating it one layer down.
//
// So this struct is the PERSISTENCE FORMAT, not the user interface. In
// precedence order, the ways to set it are:
//
//	 1. RIGRUN_WHISPER_* in the environment  (operators, CI, containers)
//	 2. Settings > Capabilities > Voice input in the desktop app (PUT /v1/voice/config), which
//	    validates the engine, applies it to the running server with no
//	    restart, and writes it back HERE -- the same read-modify-write through
//	    config.Load/config.Save that SetParanoidMode uses, so the HTTP server
//	    and the CLI cannot end up with two ideas of where the setting lives.
//	 3. this section, hand-edited.
//
// (2) is the one a user is expected to use, and it is why (3) being present is
// configuration rather than homework: the file is where the app writes, not
// where the user is sent.
type WhisperConfig struct {
	// Enabled turns voice input on. Default false.
	//
	// Enabled is a REQUEST, not a promise: the server verifies the engine at
	// startup and on every change, and reports `whisper.status: "disabled"`
	// with a `reason` when this is true but the engine cannot actually run.
	// A capability that is switched on and broken must say so -- rendering a
	// microphone that fails on every click is the exact shape this repo
	// refuses.
	Enabled bool `toml:"enabled" json:"enabled"`

	// Engine is "local" (whisper.cpp on this machine) or "openai" (the
	// api.openai.com transcription endpoint). Default "local".
	//
	// "openai" uploads the recording off the machine and is gated in
	// handleTranscribeAudio by classification and paranoid/offline mode
	// (P0-82). "local" is on-box inference and is the default for that reason.
	Engine string `toml:"engine" json:"engine"`

	// BinaryPath is the whisper.cpp executable (whisper-cli, or main on older
	// builds). Empty means "look for one" -- see server.DetectWhisperEngine.
	BinaryPath string `toml:"binary_path" json:"binary_path"`

	// ModelDir is the directory holding the ggml model files.
	ModelDir string `toml:"model_dir" json:"model_dir"`

	// Model is the model basename, e.g. "base.en" for ggml-base.en.bin.
	Model string `toml:"model" json:"model"`
}

// Whisper engine names. Two spellings of one value is how a contract stops
// being one (P3-16), so these constants are the only place they are written.
const (
	WhisperEngineLocal  = "local"
	WhisperEngineOpenAI = "openai"
)

// DefaultWhisperModel is the model basename assumed when none is configured.
// base.en is ~142 MB and runs in real time on CPU; it is the smallest model
// that is worth transcribing English speech with.
const DefaultWhisperModel = "base.en"

// FilesConfig controls what happens to a file on its way into storage.
type FilesConfig struct {
	// VirusScan says whether uploads are scanned for malware. One of:
	//
	//	"off"      - nothing is scanned, ever (default; see below)
	//	"required" - every upload is scanned; an upload that CANNOT be
	//	             scanned is refused with 503, never accepted
	//
	// There is deliberately no third "scan if the scanner happens to be
	// running" setting. That would make enforcement depend on machine state
	// instead of operator intent, and it would fail open at exactly the moment
	// it matters - an attacker who can stop clamd would silently disable
	// scanning for everyone.
	//
	// "off" is the default because ClamAV is not installed on a stock RigRun
	// host, and defaulting to "required" would make every upload 503 out of
	// the box. "off" is not a fallback: it never consults whether a scanner is
	// reachable, it is logged at startup, and deployment_profile = "il5"
	// rejects it outright.
	//
	// Empty means the default. Overridden by RIGRUN_FILES_VIRUS_SCAN.
	VirusScan string `toml:"virus_scan" json:"virus_scan"`

	// ClamAVAddress is where clamd listens. Two forms:
	//
	//	"unix:/var/run/clamav/clamd.ctl"
	//	"tcp:127.0.0.1:3310"
	//
	// Empty means the platform default Unix socket. Only consulted when
	// VirusScan is "required". Overridden by RIGRUN_FILES_CLAMAV_ADDRESS.
	ClamAVAddress string `toml:"clamav_address" json:"clamav_address"`

	// StorageQuotaBytes caps the total bytes one user may hold in file
	// storage. An upload that would push the user over is REFUSED with 507.
	//
	//	0 or unset - the built-in default (files.DefaultStorageQuotaBytes)
	//	-1         - unlimited, an explicit opt-out
	//	> 0        - that many bytes
	//
	// 0 means "the default" rather than "unlimited" on purpose: an unset
	// quota must still be a quota, or the feature does not exist for anyone
	// who never edited a config file.
	//
	// Overridden by RIGRUN_FILES_STORAGE_QUOTA_BYTES.
	StorageQuotaBytes int64 `toml:"storage_quota_bytes" json:"storage_quota_bytes"`
}

// SandboxConfig controls how generated code is executed.
type SandboxConfig struct {
	// HostExecution says how far code execution directly on the host is
	// authorised, for use when no Docker sandbox is available. One of:
	//
	//	"never"        - code runs in a container or it does not run
	//	"unclassified" - host execution of UNCLASSIFIED code only (default)
	//	"cui"          - additionally allow CUI/FOUO on the host; only correct
	//	                 when the host itself is air-gapped, because the host
	//	                 cannot reproduce the container's --network none
	//
	// SECRET and above never execute, in any environment, under any setting.
	//
	// Empty means the default. Overridden by RIGRUN_SANDBOX_HOST_EXECUTION.
	HostExecution string `toml:"host_execution" json:"host_execution"`
}

// RoutingConfig contains query routing configuration.
type RoutingConfig struct {
	// DefaultMode is the default routing mode: "auto", "cloud", "local", "hybrid"
	// "auto" (default): Let OpenRouter decide the optimal model/route
	// "local": Force local Ollama only
	// "cloud": Force cloud only
	// "hybrid": Alias for "auto" (deprecated, kept for backwards compatibility)
	DefaultMode string `toml:"default_mode" json:"default_mode"`
	// MaxTier is the maximum tier to route to (e.g., "opus", "sonnet", "local")
	MaxTier string `toml:"max_tier" json:"max_tier"`
	// ParanoidMode blocks all cloud requests when true
	ParanoidMode bool `toml:"paranoid_mode" json:"paranoid_mode"`
	// OfflineMode blocks ALL network except localhost Ollama (IL5 SC-7 compliance)
	// When true: no cloud, no web fetch, no telemetry - only localhost:11434 allowed
	OfflineMode bool `toml:"offline_mode" json:"offline_mode"`

	// Auto mode configuration (used when DefaultMode is "auto" or "hybrid")
	// AutoPreferLocal hints to prefer local models when possible (cost savings)
	AutoPreferLocal bool `toml:"auto_prefer_local" json:"auto_prefer_local"`
	// AutoMaxCost is the maximum cost per query in cents for auto mode (0 = unlimited)
	AutoMaxCost float64 `toml:"auto_max_cost" json:"auto_max_cost"`
	// AutoFallback specifies what to do if OpenRouter is unavailable: "local" or "error"
	AutoFallback string `toml:"auto_fallback" json:"auto_fallback"`

	// DailyBudgetCents caps total cloud spend per calendar day, in cents.
	// 0 means unlimited. Once today's spend would exceed it, cloud requests
	// are REFUSED (HTTP 402) rather than quietly served by a cheaper model.
	//
	// Three ways to set it, in precedence order:
	//   1. RIGRUN_DAILY_BUDGET_CENTS=250  in the environment
	//   2. Settings -> Routing -> Budget Limits -> Daily Budget (cents),
	//      which takes effect immediately with no restart
	//   3. this key in ~/.rigrun/config.toml, or equivalently
	//      `rigrun config set daily_budget_cents 250`
	//
	// The running server uses whichever was applied most recently; the
	// Settings page reports the live limit alongside today's spend.
	DailyBudgetCents float64 `toml:"daily_budget_cents" json:"daily_budget_cents"`

	// SessionBudgetCents caps cloud spend for one run of the server, in cents.
	// 0 means unlimited. It is enforced exactly like DailyBudgetCents -- a
	// request that would exceed it is REFUSED (HTTP 402), never downgraded --
	// but it is deliberately NOT persisted across restarts, because a session
	// ends when the process does.
	//
	// P1-33: the Session Budget input has been in Settings -> Routing all
	// along with nothing behind it. Same three ways to set it as the daily
	// limit, same precedence order:
	//   1. RIGRUN_SESSION_BUDGET_CENTS=100  in the environment
	//   2. Settings -> Routing -> Session Budget (cents), immediate, no restart
	//   3. this key in ~/.rigrun/config.toml, or equivalently
	//      `rigrun config set session_budget_cents 100`
	SessionBudgetCents float64 `toml:"session_budget_cents" json:"session_budget_cents"`
}

// LocalConfig contains local Ollama configuration.
type LocalConfig struct {
	// OllamaURL is the URL of the Ollama server
	OllamaURL string `toml:"ollama_url" json:"ollama_url"`
	// OllamaModel is the default model to use with Ollama
	OllamaModel string `toml:"ollama_model" json:"ollama_model"`
	// VisionURL is the URL of the vision model server (for multimodal queries with images).
	// If empty, vision queries fall back to the main OllamaURL.
	VisionURL string `toml:"vision_url" json:"vision_url,omitempty"`
	// VisionModel is the model name for vision/multimodal queries.
	VisionModel string `toml:"vision_model" json:"vision_model,omitempty"`
}

// CloudConfig contains cloud provider (OpenRouter) configuration.
type CloudConfig struct {
	// OpenRouterKey is the OpenRouter API key
	OpenRouterKey string `toml:"openrouter_key" json:"openrouter_key"`
	// DefaultModel is the default cloud model to use
	DefaultModel string `toml:"default_model" json:"default_model"`
}

// SecurityConfig contains security-related configuration.
type SecurityConfig struct {
	// SessionTimeoutSecs is the session timeout in seconds.
	// IL5 AC-12 compliance: Valid range is 900-1800 seconds (15-30 minutes) per DoD STIG.
	// Values outside this range will be clamped to valid bounds.
	SessionTimeoutSecs int `toml:"session_timeout_secs" json:"session_timeout_secs"`
	// AuditEnabled enables audit logging
	AuditEnabled bool `toml:"audit_enabled" json:"audit_enabled"`
	// AuditLogPath is the path to the audit log file (empty = default ~/.rigrun/audit.log)
	AuditLogPath string `toml:"audit_log_path" json:"audit_log_path"`
	// BannerEnabled enables classification banner display
	BannerEnabled bool `toml:"banner_enabled" json:"banner_enabled"`
	// Classification is the default classification marking (e.g., "UNCLASSIFIED")
	Classification string `toml:"classification" json:"classification"`
	// ConsentRequired requires user to acknowledge consent banner (AC-8).
	// Default: true (required for IL5 compliance)
	ConsentRequired bool `toml:"consent_required" json:"consent_required"`

	// ==========================================================================
	// NIST 800-53 AC-11: Session Lock
	// ==========================================================================
	// SessionLockEnabled enables the session lock screen (AC-11).
	// When true, the session locks on inactivity timeout instead of terminating.
	// Default: true (required for IL5 compliance)
	SessionLockEnabled bool `toml:"session_lock_enabled" json:"session_lock_enabled"`
	// SessionLockMaxAttempts is the maximum unlock attempts before forced termination.
	// Default: 3
	SessionLockMaxAttempts int `toml:"session_lock_max_attempts" json:"session_lock_max_attempts"`

	// ==========================================================================
	// NIST 800-53 AC-5/AC-6: Separation of Duties & Least Privilege
	// ==========================================================================
	// UserID is the identifier for the current user (used for RBAC).
	// If not set, will be derived from system username or environment.
	UserID string `toml:"user_id" json:"user_id"`

	// ==========================================================================
	// NIST 800-53 AC-7: Unsuccessful Logon Attempts
	// ==========================================================================
	// MaxLoginAttempts is the maximum number of failed login attempts before lockout.
	// AC-7(a) requires a limit on consecutive invalid logon attempts.
	// Default: 3 (DoD STIG recommendation for IL5)
	MaxLoginAttempts int `toml:"max_login_attempts" json:"max_login_attempts"`
	// LockoutDurationMinutes is how long an account remains locked after max attempts.
	// AC-7(b) requires automatic lockout until released by administrator or timeout.
	// Default: 15 (DoD STIG recommendation for IL5)
	LockoutDurationMinutes int `toml:"lockout_duration_minutes" json:"lockout_duration_minutes"`
	// LockoutDurationSecs is the lockout duration in seconds (for CM-6 baseline).
	// Derived from LockoutDurationMinutes * 60. Default: 900 (15 minutes)
	LockoutDurationSecs int `toml:"lockout_duration_secs" json:"lockout_duration_secs"`
	// LockoutEnabled enables/disables the AC-7 lockout mechanism.
	// When disabled, failed attempts are still logged but lockout is not enforced.
	LockoutEnabled bool `toml:"lockout_enabled" json:"lockout_enabled"`

	// ==========================================================================
	// NIST 800-53 IA-2: Identification and Authentication
	// ==========================================================================
	// AuthSessionDurationHours is how long an authenticated session remains valid.
	// Default: 8 hours (standard workday)
	AuthSessionDurationHours int `toml:"auth_session_duration_hours" json:"auth_session_duration_hours"`
	// MFAEnabled enables multi-factor authentication requirement (IA-2(1)).
	// When true, MFA verification is required after initial authentication.
	MFAEnabled bool `toml:"mfa_enabled" json:"mfa_enabled"`
	// MFARequired enforces MFA for all sessions (IA-2(1) IL5 enforcement).
	// When true, users must complete MFA enrollment and verification.
	MFARequired bool `toml:"mfa_required" json:"mfa_required"`
	// MFAGracePeriodSecs is the grace period in seconds for MFA completion after login.
	// Default: 0 for IL5 (immediate MFA required). Set higher for non-IL5 environments.
	MFAGracePeriodSecs int `toml:"mfa_grace_period_secs" json:"mfa_grace_period_secs"`

	// ==========================================================================
	// NIST 800-53 AU-5: Response to Audit Processing Failures
	// ==========================================================================
	// HaltOnAuditFailure stops operations if audit logging fails (AU-5).
	// When true, operations will fail if audit logs cannot be written.
	HaltOnAuditFailure bool `toml:"halt_on_audit_failure" json:"halt_on_audit_failure"`
	// AuditCapacityWarningMB is the threshold for audit capacity warning (AU-5).
	// Default: 0 (auto-calculate as 80% of available storage)
	AuditCapacityWarningMB int64 `toml:"audit_capacity_warning_mb" json:"audit_capacity_warning_mb"`
	// AuditCapacityCriticalMB is the threshold for audit capacity critical alert (AU-5).
	// Default: 0 (auto-calculate as 90% of available storage)
	AuditCapacityCriticalMB int64 `toml:"audit_capacity_critical_mb" json:"audit_capacity_critical_mb"`

	// ==========================================================================
	// NIST 800-53 SI-7: Software, Firmware, and Information Integrity
	// ==========================================================================
	// IntegrityCheckOnStartup enables integrity verification at application startup (SI-7).
	// When true, rigrun will verify binary and config checksums before starting.
	IntegrityCheckOnStartup bool `toml:"integrity_check_on_startup" json:"integrity_check_on_startup"`
	// IntegrityChecksumFile is the path to the checksums file (SI-7).
	// Default: ~/.rigrun/checksums.json
	IntegrityChecksumFile string `toml:"integrity_checksum_file" json:"integrity_checksum_file"`

	// ==========================================================================
	// NIST 800-53 SC-28: Protection of Information at Rest
	// ==========================================================================
	// EncryptionEnabled indicates whether encryption is initialized and active.
	// When true, sensitive data at rest is encrypted using AES-256-GCM.
	EncryptionEnabled bool `toml:"encryption_enabled" json:"encryption_enabled"`
	// EncryptConfig indicates whether config sensitive fields are encrypted.
	// Encrypted values use ENC: prefix with base64-encoded ciphertext.
	EncryptConfig bool `toml:"encrypt_config" json:"encrypt_config"`
	// EncryptCache indicates whether the cache database is encrypted.
	EncryptCache bool `toml:"encrypt_cache" json:"encrypt_cache"`
	// EncryptAudit indicates whether audit logs are encrypted (optional).
	// For highly sensitive deployments, audit logs can also be encrypted.
	EncryptAudit bool `toml:"encrypt_audit" json:"encrypt_audit"`
	// AuditHMACKey is the hex-encoded HMAC-SHA256 key for audit log chain signing.
	// SECURITY: Must be at least 32 bytes (64 hex chars). If empty, a random key
	// is generated at startup (not persisted -- chain cannot be verified after restart).
	// Configure via RIGRUN_AUDIT_HMAC_KEY env var or this field.
	AuditHMACKey string `toml:"audit_hmac_key" json:"audit_hmac_key"`

	// ==========================================================================
	// NIST 800-53 SC-13: Cryptographic Protection
	// ==========================================================================
	// FIPSMode enables FIPS 140-2/3 compliant cryptographic operations (SC-13).
	// When true, only FIPS-approved algorithms are used for cryptographic operations.
	FIPSMode bool `toml:"fips_mode" json:"fips_mode"`

	// ==========================================================================
	// NIST 800-53 SC-13: Cryptographic Algorithms
	// ==========================================================================
	// AllowedCiphers specifies the allowed cipher suites for encryption (SC-13).
	// Default: "AES-256-GCM" (FIPS 140-2 validated)
	AllowedCiphers string `toml:"allowed_ciphers" json:"allowed_ciphers"`

	// ==========================================================================
	// NIST 800-53 SC-17: PKI Certificates
	// ==========================================================================
	// TLSMinVersion is the minimum TLS version for HTTPS connections (SC-17).
	// Valid values: "1.2" or "1.3". Default: "1.2" (FIPS requires TLS 1.2+).
	TLSMinVersion string `toml:"tls_min_version" json:"tls_min_version"`
	// CertificatePinning enables certificate pinning for HTTPS connections (SC-17).
	// When true, certificates must match pinned fingerprints for known hosts.
	CertificatePinning bool `toml:"certificate_pinning" json:"certificate_pinning"`
	// PinnedCertificates maps hostnames to SHA-256 certificate fingerprints (SC-17).
	// Format: {"openrouter.ai": "abc123..."}
	PinnedCertificates map[string]string `toml:"pinned_certificates" json:"pinned_certificates"`

	// ==========================================================================
	// NIST 800-53 IR-6: Incident Reporting
	// ==========================================================================
	// IncidentWebhook is an optional URL for external incident reporting.
	// When configured, new incidents are also sent to this webhook.
	IncidentWebhook string `toml:"incident_webhook" json:"incident_webhook"`

	// ==========================================================================
	// NIST 800-53 IR-4: Incident Handling / Automated Response
	// ==========================================================================
	// IncidentAutoResponse configures automatic actions triggered by incidents.
	IncidentAutoResponse IncidentAutoResponse `toml:"incident_auto_response" json:"incident_auto_response"`

	// ==========================================================================
	// NIST 800-53 IR-9: Information Spillage Response
	// ==========================================================================
	// SpillageDetection enables scanning for classification markers in content.
	// When true, content is scanned for potential spillage of classified information.
	SpillageDetection bool `toml:"spillage_detection" json:"spillage_detection"`
	// SpillageAction defines the action taken when spillage is detected.
	// Valid values: "warn" (log only), "block" (stop operation), "sanitize" (auto-redact).
	// Default: "warn"
	SpillageAction string `toml:"spillage_action" json:"spillage_action"`

	// ==========================================================================
	// NIST 800-53 AU-9: Protection of Audit Information
	// ==========================================================================
	// PolicyKey is the HMAC key for boundary policy file integrity verification.
	// SECURITY: Must be configured via RIGRUN_POLICY_KEY env var or this field.
	// No silent fallback to hardcoded values - will error if not configured.
	PolicyKey string `toml:"policy_key" json:"policy_key"`
}

// IncidentAutoResponse configures automatic actions triggered by incidents.
// IR-4: Incident response automation for IL5 environments.
type IncidentAutoResponse struct {
	// CriticalAction is the automatic response for CRITICAL incidents.
	// Values: "shutdown", "read_only", "notify_only"
	CriticalAction string `toml:"critical_action" json:"critical_action"`
	// CriticalThreshold is the number of CRITICAL incidents within CriticalWindowSecs
	// that triggers escalated action (full shutdown).
	CriticalThreshold int `toml:"critical_threshold" json:"critical_threshold"`
	// CriticalWindowSecs is the time window in seconds for threshold counting.
	CriticalWindowSecs int `toml:"critical_window_secs" json:"critical_window_secs"`
	// HighAction is the automatic response for HIGH severity incidents.
	// Values: "terminate_sessions", "notify_only"
	HighAction string `toml:"high_action" json:"high_action"`
	// WebhookURL is the endpoint for incident notification delivery.
	WebhookURL string `toml:"webhook_url" json:"webhook_url"`
	// WebhookHMACKey is the HMAC-SHA256 key for signing webhook payloads.
	WebhookHMACKey string `toml:"webhook_hmac_key" json:"webhook_hmac_key"`
}

// CacheConfig contains cache configuration.
type CacheConfig struct {
	// Enabled controls whether caching is active
	Enabled bool `toml:"enabled" json:"enabled"`
	// TTLHours is the time-to-live for cache entries in hours
	TTLHours int `toml:"ttl_hours" json:"ttl_hours"`
	// MaxSize is the maximum number of cache entries
	MaxSize int `toml:"max_size" json:"max_size"`
	// SemanticEnabled enables semantic (embedding-based) caching
	SemanticEnabled bool `toml:"semantic_enabled" json:"semantic_enabled"`
	// SemanticThreshold is the minimum similarity score for semantic cache hits (0.0-1.0)
	SemanticThreshold float64 `toml:"semantic_threshold" json:"semantic_threshold"`
}

// ConsentConfig contains DoD consent/system use notification settings.
// This supports IL5 compliance with NIST 800-53 AC-8 (System Use Notification).
type ConsentConfig struct {
	// Required indicates whether consent is required before use (IL5 mode)
	Required bool `toml:"required" json:"required"`
	// Accepted indicates whether the user has accepted the consent banner
	Accepted bool `toml:"accepted" json:"accepted"`
	// AcceptedAt is the timestamp when consent was accepted
	// P0-982: no `,omitempty` on the json tag. It never omitted a time.Time --
	// see httputil.NullableTime -- so removing it is byte-identical and removes
	// the claim that an unaccepted consent has no accepted_at field.
	AcceptedAt time.Time `toml:"accepted_at" json:"accepted_at"`
	// AcceptedBy is the OS username who accepted consent
	AcceptedBy string `toml:"accepted_by" json:"accepted_by,omitempty"`
	// BannerVersion is the version of the consent banner that was accepted
	BannerVersion string `toml:"banner_version" json:"banner_version,omitempty"`
	// HMACSignature is the HMAC-SHA256 hex digest over consent state fields (AU-9).
	HMACSignature string `toml:"hmac_signature" json:"hmac_signature,omitempty"`
}

// DEFAULT CONFIGURATION

// isDoDPosture reports whether this deployment declares itself a DoD/IL5 one.
//
// The desktop gates the AC-8 banner on NEXT_PUBLIC_RIGRUN_CONSENT_BANNER ===
// 'dod', inlined by Next at BUILD time (P0-73). This is the same declaration
// read at RUN time, so the notice and the enforcement cannot disagree -- which
// is exactly how the public build ended up enforcing a requirement it could not
// present.
//
// Absent or any other value means a general release: no banner, no gate.
func isDoDPosture() bool {
	return strings.EqualFold(os.Getenv("RIGRUN_CONSENT_BANNER"), "dod")
}

// Default returns a Config with sensible default values.
func Default() *Config {
	return &Config{
		Version:           "1.0.0",
		DefaultModel:      "gemma4:26b",
		DeploymentProfile: "production",

		Routing: RoutingConfig{
			DefaultMode:     "auto",
			MaxTier:         "opus",
			ParanoidMode:    false,
			AutoPreferLocal: false,
			AutoMaxCost:     0, // unlimited
			AutoFallback:    "local",
		},

		Local: LocalConfig{
			OllamaURL:   "http://127.0.0.1:11434",
			OllamaModel: "gemma4:26b",
		},

		Cloud: CloudConfig{
			OpenRouterKey: "",
			DefaultModel:  "anthropic/claude-3.5-sonnet",
		},

		Security: SecurityConfig{
			SessionTimeoutSecs:       1800, // 30 minutes - IL5 AC-12 max per DoD STIG (range: 15-30 min)
			AuditEnabled:             true,
			BannerEnabled:            false,
			Classification:           "UNCLASSIFIED",
			SessionLockEnabled:       true,     // AC-11: Session lock enabled by default for IL5
			SessionLockMaxAttempts:   3,        // AC-11: Max 3 unlock attempts before termination
			MaxLoginAttempts:         3,        // AC-7: Default 3 attempts before lockout
			LockoutDurationMinutes:   15,       // AC-7: Default 15 minute lockout
			LockoutDurationSecs:      900,      // AC-7: same policy in the unit CM-6 baselines read
			LockoutEnabled:           true,     // AC-7: Lockout enabled by default for IL5
			AuthSessionDurationHours: 8,        // IA-2: 8 hour session duration
			MFAEnabled:               true,     // IA-2(1): MFA enabled by default for IL5 compliance
			MFARequired:              true,     // IA-2(1): MFA required by default for IL5 compliance
			SpillageDetection:        true,     // IR-9: Spillage detection enabled by default
			SpillageAction:           "warn",   // IR-9: Default to warning only
			TLSMinVersion:            "TLS1.2", // SC-17: Minimum TLS 1.2 for FIPS compliance
			// SC-13. P0-522: this value lived ONLY inside SetDefaults, so
			// Default() returned a config whose allowed_ciphers was "" and the
			// function that fills in missing defaults invented one of its own.
			AllowedCiphers: "AES-256-GCM",
			// SC-28: Protection of Information at Rest - SECURITY: Encryption enabled by default for IL5
			EncryptionEnabled: true,  // SC-28: Encryption enabled by default for API keys
			EncryptConfig:     true,  // SC-28: Encrypt sensitive config fields by default
			EncryptCache:      true,  // SC-28: Cache encryption ENABLED by default for IL5 compliance
			EncryptAudit:      false, // SC-28: Audit encryption optional (for highly sensitive deployments)
			// IR-4: Incident Auto-Response defaults
			IncidentAutoResponse: IncidentAutoResponse{
				CriticalAction:     "read_only",
				CriticalThreshold:  3,
				CriticalWindowSecs: 300, // 5 minutes
				HighAction:         "notify_only",
			},
		},

		Consent: ConsentConfig{
			// This used to default to `true`, which meant the PUBLIC build
			// could not start at all on a fresh machine.
			//
			// preflight refuses when consent is required and unaccepted, and it
			// only offers to ask when canPrompt() -- which is IsTTY(). Electron
			// spawns the backend with stdio [ignore,pipe,pipe], so there is never
			// a TTY, the prompt never happens, and the process exits 1 with its
			// remedy written into a pipe the user never sees. P0-73 had already
			// removed the BANNER from public builds, so there was also no way to
			// accept: the notice cannot render and the requirement cannot clear.
			//
			// The enforcement now rides the SAME switch as the banner rather than
			// a different one. AC-8 is an IL5 control for government deployments;
			// a deployment that declares itself one gets it unchanged, and
			// 'rigrun consent accept' still writes its AU-12 record. Nothing is
			// auto-accepted: an acceptance nobody was shown is not consent, and
			// recording one would forge the audit trail the control exists for.
			Required:      isDoDPosture(),
			Accepted:      false,
			AcceptedAt:    time.Time{},
			AcceptedBy:    "",
			BannerVersion: "",
		},

		Cache: CacheConfig{
			Enabled:           true,
			TTLHours:          24,
			MaxSize:           10000,
			SemanticEnabled:   true,
			SemanticThreshold: 0.92,
		},

		Sandbox: SandboxConfig{
			// P0-6: the safe default. UNCLASSIFIED code may use the host
			// fallback; CUI and above require a real container, and SECRET and
			// above never execute at all.
			HostExecution: "unclassified",
		},

		Whisper: WhisperConfig{
			// OFF by default, and this is now a default rather than an
			// accident (P3-479). "local" is the default engine because it is
			// the one that does not upload the recording.
			Enabled: false,
			Engine:  WhisperEngineLocal,
			Model:   DefaultWhisperModel,
		},
	}
}

// CONFIG PATH HELPERS

// ConfigDir returns the rigrun configuration directory path.
func ConfigDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("could not determine home directory: %w", err)
	}
	return filepath.Join(home, ".rigrun"), nil
}

// ConfigPathTOML returns the path to the TOML config file.
func ConfigPathTOML() (string, error) {
	dir, err := ConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "config.toml"), nil
}

// ConfigPathJSON returns the path to the JSON config file.
func ConfigPathJSON() (string, error) {
	dir, err := ConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "config.json"), nil
}

// EnsureConfigDir ensures the config directory exists.
func EnsureConfigDir() error {
	dir, err := ConfigDir()
	if err != nil {
		return err
	}
	return os.MkdirAll(dir, 0755)
}

// ensureSecurePermissions checks and fixes permissions on config files.
// SECURITY: Config files should be 0600 (owner read/write only) to protect API keys.
func ensureSecurePermissions(path string) error {
	info, err := os.Stat(path)
	if err != nil {
		return err // File doesn't exist or not accessible
	}

	// Check current permissions
	mode := info.Mode().Perm()

	// If permissions are too permissive (anything other than 0600), fix them
	if mode != 0600 {
		if err := os.Chmod(path, 0600); err != nil {
			return fmt.Errorf("failed to fix insecure permissions (was %o): %w", mode, err)
		}
	}

	return nil
}

// LOAD FUNCTIONS

// Load loads configuration from the config file(s).
// Tries TOML first, then JSON, and falls back to defaults.
// Environment overrides are applied last.
// CONFIG: Comprehensive validation ensures safe configuration
func Load() (*Config, error) {
	cfg := Default()
	var loadErr error

	// LAYER 3 — the administrator's system config (FINISH.md P0-340).
	//
	// This layer was written, documented in two places as a control that
	// prevents user override, shipped in two deployment profiles, and called
	// by nothing. An administrator who deployed config-cui.toml to
	// %PROGRAMDATA%\rigrun\config.toml got none of it: measured on this
	// branch, with that profile deployed AND a user config overriding it,
	// config.Load returned classification=UNCLASSIFIED, paranoid=false,
	// audit_enabled=false. A user had switched audit logging off on a machine
	// an administrator had marked CUI.
	//
	// WHY THIS IS SMALLER THAN THE ROW'S ESTIMATE. P0-340 puts the blast
	// radius at "where every setting comes from", and that is the cost of
	// swapping Load for LoadConfigCascade wholesale — which is NOT what this
	// does, for five measured reasons: the cascade has no JSON fallback; it
	// does not call finalize, so it never runs ValidateSecurityProfile and
	// would silently regress P0-33; it applies five environment overrides this
	// binary does not currently honour, three of them security postures and
	// two of those defaulting ON so their only use is to switch a control OFF;
	// it runs SetDefaults AFTER the locks, so a lock to an empty value is
	// overwritten; and Merge is truthy-only, so a boolean can be merged true
	// but never false. This change takes the layer and the locks and leaves
	// all five alone.
	//
	// THREE OF THE FIVE ARE NOW CLOSED, AND THE FOURTH WAS THE BIGGER FINDING.
	// The fifth (Merge) went first — see below. The fourth, "it runs
	// SetDefaults AFTER the locks", was recorded here as a defect of the
	// CASCADE. It was a defect of THIS function too, and nobody noticed for a
	// wave, because finalize had the identical ordering: P0-520. Both are
	// fixed; the cascade's Merge calls are gone (P3-741). What is still
	// deliberately untouched is the JSON fallback difference and the five extra
	// environment overrides.
	//
	// THE FIFTH IS NOW CLOSED, AND IT WAS BIGGER THAN THAT SENTENCE SAID
	// (P0-451). "Merge is truthy-only" understates it: Merge also cannot carry
	// any zero value, and it names only about twenty of Config's fields. The
	// layer this comment wired up was therefore delivering 13 of the 43 keys
	// the shipped CUI profile sets — the rest arrived only if the
	// administrator had also listed them in admin_lock_fields, which made the
	// lock list the admin layer rather than a control on top of it. The system
	// layer now applies the keys the FILE DEFINED, from the decoder's own
	// metadata; see applySystemLayer. The other four differences above are
	// still deliberately untouched.
	//
	// The real blast radius: LoadSystemConfig returns (nil, nil) when no file
	// exists at SystemConfigPath, which is every default install and every
	// developer machine. On those, this is inert and Load behaves exactly as
	// before. It changes behaviour only for the population the docs address.
	//
	// A system config that exists and cannot be parsed is FATAL rather than
	// skipped. Reading past it would put the machine into the state this row
	// is about — an administrator's policy present on disk and not in force —
	// and this repo's rule for a security setting it cannot read is already
	// written twice (ResolveHostExecutionPolicy, ResolveUploadPolicy): refuse,
	// do not guess.
	sysCfg, sysErr := LoadSystemConfig()
	if sysErr != nil {
		return nil, fmt.Errorf("system configuration at %s could not be read, and it may lock "+
			"settings this machine is required to use; refusing to start on a policy nobody chose: %w",
			SystemConfigPath(), sysErr)
	}
	// P0-451. This was cfg.Merge(&sysCfg.Config), and Merge carried 13 of the
	// 43 keys the shipped CUI profile sets — see applySystemLayer for the
	// probe and the two live compliance drops it found.
	if err := applySystemLayer(cfg, sysCfg); err != nil {
		return nil, err
	}

	// Try TOML first
	tomlPath, err := ConfigPathTOML()
	if err == nil {
		if _, statErr := os.Stat(tomlPath); statErr == nil {
			if err := LoadTOML(cfg, tomlPath); err != nil {
				loadErr = fmt.Errorf("failed to load TOML config: %w", err)
			} else {
				if err := cfg.finalize(sysCfg); err != nil {
					return nil, err
				}
				return cfg, nil
			}
		}
	}

	// Try JSON as fallback
	jsonPath, err := ConfigPathJSON()
	if err == nil {
		if _, statErr := os.Stat(jsonPath); statErr == nil {
			if err := LoadJSON(cfg, jsonPath); err != nil {
				loadErr = fmt.Errorf("failed to load JSON config: %w", err)
			} else {
				if err := cfg.finalize(sysCfg); err != nil {
					return nil, err
				}
				return cfg, nil
			}
		}
	}

	// Apply environment overrides, migrate, and validate the default config
	if err := cfg.finalize(sysCfg); err != nil {
		return nil, err
	}

	// Return defaults (with any load error for informational purposes)
	return cfg, loadErr
}

// finalize applies environment overrides, migration and defaults, then
// validates the result — both the field-level rules and the deployment
// profile's invariants.
//
// P0-33: this exists because Load had three copies of that sequence, one per
// source, and ValidateSecurityProfile was in none of them. Three copies is how
// an invariant ends up enforced on the TOML path and not the JSON path, and
// nobody notices for a year. There is now one copy, so a rule added here
// cannot be enforced for some configurations and not others.
func (c *Config) finalize(sysCfg *SystemConfig) error {
	c.ApplyEnvOverrides()

	if err := c.Migrate(); err != nil {
		return fmt.Errorf("config migration failed: %w", err)
	}
	c.SetDefaults()

	// P0-520 — THE LOCK IS APPLIED HERE, AND IT WAS NOT.
	//
	// P0-340 put applyLockedFields after ApplyEnvOverrides and stopped there,
	// on the reasoning that the environment is the highest layer. It is not
	// the last one. SetDefaults ran after it, and SetDefaults is a LAYER — the
	// cascade diagram in the architecture document calls it layer 5, "built-in
	// defaults", the LOWEST priority — so an administrator who locked a field
	// to a zero value had it refilled by the weakest layer in the stack.
	//
	// docs/OFFLINE_INSTALL.md says "Because the restore runs LAST, neither a
	// user config nor an environment variable can win." That sentence was true
	// of the two layers it names and false of the one it does not. Both
	// documents are corrected; note that the architecture document is NOT
	// TRACKED BY GIT
	// (the bare `ARCHITECTURE.md` pattern at .gitignore:66 catches it, already
	// registered as `ref-absent` in check-nist-counts.mjs and
	// check-tls-floor.mjs), so that half of the correction exists only on a
	// working copy and OFFLINE_INSTALL.md is the one a reader will actually get.
	//
	// MEASURED on this branch before the move, by probing every leaf key whose
	// Default() value is non-zero: of 39 such keys, a LOCKED zero value
	// survived for 13 and was overwritten by the default for 26. The lock made
	// no difference to any of them — the locked and unlocked probes returned
	// the same 26. All 13 survivors are booleans, and only because SetDefaults
	// deliberately does not default booleans; every string, int and float an
	// administrator could lock to a zero value was silently replaced.
	//
	// WHAT THIS DID **NOT** DO, because measuring it is the difference between
	// a finding and a story: neither shipped profile was affected. Every key
	// config-cui.toml sets (43) and every key config-unclassified.toml sets
	// (40) arrives today, zero-valued ones included, because the zero values
	// they do write are all booleans. This is a defect in the mechanism that
	// bites the NEXT profile author, not a live drop in the two we ship.
	// TestP0520TheShippedProfilesWereNotTheVictim pins that distinction so the
	// row cannot be restated as a live incident later.
	//
	// WHAT THIS DOES NOT FIX, ON PURPOSE. An UNLOCKED zero from the system
	// layer is still completed by the defaults, and the row proposed carrying
	// definedKeys one layer further so it would not be. That rule cannot be
	// honestly implemented here — the user JSON layer has no decoder metadata
	// at all, SetDefaults has three other callers with no definedKeys to hand
	// it, and honouring `version = ""` or `local.ollama_url = ""` turns installs
	// that work today into installs that refuse to start. The line drawn
	// instead is a semantic one and it is documented in OFFLINE_INSTALL.md: an
	// unlocked setting is a preference the defaults may complete, a LOCKED
	// setting is a statement of an exact value. Lock it and the zero sticks.
	//
	// Inert when sysCfg is nil, which is every machine with no deployed
	// profile.
	applyLockedFields(c, sysCfg)

	// The locked values are the only ones in this struct that have not been
	// through Migrate — they were copied in verbatim above, after the call.
	// Migrate is idempotent (two string normalisations and a nil-map init), so
	// running it again costs nothing and means a locked "hybrid" or a locked
	// "1.2" is normalised exactly like every other layer's value.
	if err := c.Migrate(); err != nil {
		return fmt.Errorf("config migration failed after admin locks: %w", err)
	}

	if err := c.Validate(); err != nil {
		// P0-523 — THE REFUSAL HAS TO SURVIVE A CALLER THAT DROPS IT.
		//
		// Measured by driving the real cmd/serve binary, not the package: with
		// a system profile deployed to %PROGRAMDATA% and one setting Validate
		// rejects, config.Load returns an error, cmd/serve/main.go:214 tests it
		// with errors.As(*ProfileViolationError), finds it is not one, and
		// falls through WITHOUT LOGGING ANYTHING. Its three later Load calls
		// (885, 1015, 1119) each re-load, each get the same error, and each
		// skip their block. The server then runs with NONE of the
		// administrator's profile in force and says nothing at all.
		//
		// That is not this function's decision to reverse — whether an invalid
		// config file should be fatal is registered at that call site as a
		// separate choice, deliberately made. But the SILENCE is ours: a
		// configuration layer that refuses and then lets the refusal evaporate
		// has produced the same outcome as not refusing. So the refusal is also
		// said out loud, on the same reasoning and in the same form as
		// SYSTEM_CONFIG_UNKNOWN_KEY, and only when a system profile actually
		// exists — that is the case where somebody deployed policy and is about
		// to have all of it dropped.
		if sysCfg != nil {
			log.Printf("SYSTEM_CONFIG_NOT_IN_FORCE | path=%s | %v | an administrator profile is "+
				"deployed on this machine and the configuration it produces is invalid, so NONE of "+
				"it is in force",
				SystemConfigPath(), err)
		}
		return fmt.Errorf("invalid config: %w", err)
	}

	// P0-33: the deployment profile's own invariants. Returned unwrapped so a
	// caller can errors.As it to *ProfileViolationError and tell a requested-
	// but-undelivered security posture apart from a malformed file.
	return c.ValidateSecurityProfile()
}

// LoadTOML loads configuration from a TOML file.
// SECURITY: Checks and fixes file permissions on load.
func LoadTOML(cfg *Config, path string) error {
	// SECURITY: Check and fix file permissions if needed
	if err := ensureSecurePermissions(path); err != nil {
		// Log warning but don't fail - permissions might not be fixable on all systems
		fmt.Fprintf(os.Stderr, "Warning: could not ensure secure permissions on %s: %v\n", path, err)
	}

	_, err := toml.DecodeFile(path, cfg)
	if err != nil {
		return fmt.Errorf("failed to decode TOML file: %w", err)
	}
	return fillDefaults(cfg)
}

// LoadJSON loads configuration from a JSON file.
// SECURITY: Checks and fixes file permissions on load.
func LoadJSON(cfg *Config, path string) error {
	// SECURITY: Check and fix file permissions if needed
	if err := ensureSecurePermissions(path); err != nil {
		// Log warning but don't fail - permissions might not be fixable on all systems
		fmt.Fprintf(os.Stderr, "Warning: could not ensure secure permissions on %s: %v\n", path, err)
	}

	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("failed to read JSON file: %w", err)
	}
	if err := json.Unmarshal(data, cfg); err != nil {
		return fmt.Errorf("failed to decode JSON file: %w", err)
	}
	return fillDefaults(cfg)
}

// LoadFromPath loads configuration from a specific file path with full validation.
// CONFIG: Comprehensive validation ensures safe configuration
func LoadFromPath(path string) (*Config, error) {
	cfg := &Config{}

	// Determine file type and load accordingly
	if strings.HasSuffix(path, ".json") {
		if err := LoadJSON(cfg, path); err != nil {
			return nil, fmt.Errorf("failed to load JSON config from %s: %w", path, err)
		}
	} else {
		// Default to TOML
		if err := LoadTOML(cfg, path); err != nil {
			return nil, fmt.Errorf("failed to load TOML config from %s: %w", path, err)
		}
	}

	// Apply environment overrides
	cfg.ApplyEnvOverrides()

	// Apply migration, defaults, and validation
	if err := cfg.Migrate(); err != nil {
		return nil, fmt.Errorf("config migration failed: %w", err)
	}
	cfg.SetDefaults()
	if err := cfg.Validate(); err != nil {
		return nil, fmt.Errorf("invalid config: %w", err)
	}

	return cfg, nil
}

// fillDefaults fills in any missing values with defaults.
func fillDefaults(cfg *Config) error {
	defaults := Default()

	// General
	if cfg.Version == "" {
		cfg.Version = defaults.Version
	}
	if cfg.DefaultModel == "" {
		cfg.DefaultModel = defaults.DefaultModel
	}
	if cfg.DeploymentProfile == "" {
		cfg.DeploymentProfile = defaults.DeploymentProfile
	}

	// Routing
	if cfg.Routing.DefaultMode == "" {
		cfg.Routing.DefaultMode = defaults.Routing.DefaultMode
	}
	if cfg.Routing.MaxTier == "" {
		cfg.Routing.MaxTier = defaults.Routing.MaxTier
	}
	if cfg.Routing.AutoFallback == "" {
		cfg.Routing.AutoFallback = defaults.Routing.AutoFallback
	}

	// Local
	if cfg.Local.OllamaURL == "" {
		cfg.Local.OllamaURL = defaults.Local.OllamaURL
	}
	if cfg.Local.OllamaModel == "" {
		cfg.Local.OllamaModel = defaults.Local.OllamaModel
	}

	// Cloud
	if cfg.Cloud.DefaultModel == "" {
		cfg.Cloud.DefaultModel = defaults.Cloud.DefaultModel
	}

	// Security
	// IL5 AC-12 compliance: Session timeout cannot be 0 (disabled) or below minimum
	// Valid range: 900-1800 seconds (15-30 minutes)
	// P0-521. Unset takes the default; a stated value below the AC-12 floor is
	// Validate's to refuse by name, not this function's to widen. See
	// SetDefaults, where the same clamp lived.
	if cfg.Security.SessionTimeoutSecs == 0 {
		cfg.Security.SessionTimeoutSecs = defaults.Security.SessionTimeoutSecs
	}
	if cfg.Security.Classification == "" {
		cfg.Security.Classification = defaults.Security.Classification
	}

	// Cache
	if cfg.Cache.TTLHours == 0 {
		cfg.Cache.TTLHours = defaults.Cache.TTLHours
	}
	if cfg.Cache.MaxSize == 0 {
		cfg.Cache.MaxSize = defaults.Cache.MaxSize
	}
	if cfg.Cache.SemanticThreshold == 0 {
		cfg.Cache.SemanticThreshold = defaults.Cache.SemanticThreshold
	}

	return nil
}

// SAVE FUNCTIONS

// Save saves the configuration to the default TOML file.
func Save(cfg *Config) error {
	path, err := ConfigPathTOML()
	if err != nil {
		return err
	}
	return SaveTOML(cfg, path)
}

// SaveTOML saves the configuration to a TOML file.
// SECURITY: Creates config files with 0600 permissions (owner read/write only).
func SaveTOML(cfg *Config, path string) error {
	if err := EnsureConfigDir(); err != nil {
		return fmt.Errorf("failed to create config directory: %w", err)
	}

	// SECURITY: Create file with restrictive permissions (0600 = owner read/write only)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0600)
	if err != nil {
		return fmt.Errorf("failed to create config file: %w", err)
	}
	defer file.Close()

	// SECURITY: Ensure permissions are correct even if file already existed
	if err := os.Chmod(path, 0600); err != nil {
		return fmt.Errorf("failed to set config file permissions: %w", err)
	}

	// Write header comment
	fmt.Fprintln(file, "# rigrun configuration file")
	fmt.Fprintln(file, "# Generated by rigrun - edit with care")
	fmt.Fprintln(file, "#")
	fmt.Fprintln(file, "# Documentation: https://github.com/thornveil-ai/rigrun")
	fmt.Fprintln(file, "")

	encoder := toml.NewEncoder(file)
	if err := encoder.Encode(cfg); err != nil {
		return fmt.Errorf("failed to encode config: %w", err)
	}

	return nil
}

// SaveJSON saves the configuration to a JSON file.
// SECURITY: Creates config files with 0600 permissions (owner read/write only).
// RELIABILITY: Atomic write with fsync prevents data loss on crash
func SaveJSON(cfg *Config, path string) error {
	if err := EnsureConfigDir(); err != nil {
		return fmt.Errorf("failed to create config directory: %w", err)
	}

	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return fmt.Errorf("failed to encode config: %w", err)
	}

	// RELIABILITY: Atomic write with fsync prevents data loss on crash
	// SECURITY: Write with restrictive permissions (0600 = owner read/write only)
	if err := util.AtomicWriteFile(path, data, 0600); err != nil {
		return fmt.Errorf("failed to write config file: %w", err)
	}

	return nil
}

// VALIDATION

// CONFIG: Comprehensive validation ensures safe configuration

// ValidationError represents a configuration validation error.
type ValidationError struct {
	Field   string
	Message string
}

func (e ValidationError) Error() string {
	return fmt.Sprintf("%s: %s", e.Field, e.Message)
}

// ValidateErrors is a collection of validation errors.
type ValidateErrors []ValidationError

func (e ValidateErrors) Error() string {
	if len(e) == 0 {
		return "no validation errors"
	}
	var msgs []string
	for _, err := range e {
		msgs = append(msgs, err.Error())
	}
	return strings.Join(msgs, "; ")
}

// Validate validates the configuration and returns any errors.
// CONFIG: Comprehensive validation ensures safe configuration
// ValidConfigClassifications is the set of markings `security.classification`
// may name in config.toml.
//
// FINISH.md GATE-CONTRACT. This was a map literal declared INSIDE Validate(),
// and it was a seventh hand-maintained copy of the marking vocabulary that
// disagreed with the other six in both directions:
//
//   * it spelled the top level "TOP SECRET", with a SPACE, so the canonical
//     token every other layer uses -- `TOP_SECRET`, which is what
//     routingapi.ValidClassificationLevels accepts, what the X-Classification
//     header allow-list accepts, and what openapi.yaml publishes -- was
//     REJECTED as an invalid classification by the config loader;
//   * it had no FOUO, which chat.ValidClassifications persists,
//     storage.validClassificationFloors accepts as a project floor and
//     routingapi accepts on the wire.
//
// So a deployment could not declare in its config the marking its own server
// would then accept on every request. Nothing failed to compile and nothing
// failed to build; the config simply refused a correct value.
//
// Two changes, and the second is the one that keeps it fixed. The members are
// now the canonical underscore spellings, EXACTLY the marking vocabulary; and
// the map is a package-level `var` rather than a function-local literal,
// because .github/scripts/check-contract-enums.mjs RULE 5 reads package-level
// `var name = map[string]bool{...}` and cannot see a `:=` inside a function.
// Hoisting it is what puts this declaration under the gate: it is registered
// there as an EXACT copy of routingapi.ValidClassificationLevels, so it can no
// longer drift in silence the way it just did.
//
// `internal/security` imports `internal/config`, so this package CANNOT import
// security and call ParseClassification. The copy is unavoidable here; being
// gated is the substitute for not having one.
var ValidConfigClassifications = map[string]bool{
	"UNCLASSIFIED": true,
	"CUI":          true,
	"FOUO":         true,
	"CONFIDENTIAL": true,
	"SECRET":       true,
	"TOP_SECRET":   true,
}

// canonicalConfigClassification normalises a configured marking to the token
// form the rest of the product uses.
//
// Space-to-underscore mirrors security.ParseClassification, which normalises
// the other way for the same reason: "TOP SECRET" and "TOP_SECRET" are one
// marking in two spellings, and an operator should not have to know which
// half of the codebase is reading their config file. Every value the old
// literal accepted is still accepted.
func canonicalConfigClassification(v string) string {
	return strings.ReplaceAll(strings.ToUpper(strings.TrimSpace(v)), " ", "_")
}

func (c *Config) Validate() error {
	var errs ValidateErrors

	// ==========================================================================
	// Routing Settings Validation
	// ==========================================================================

	// Validate routing mode
	validModes := map[string]bool{"auto": true, "cloud": true, "local": true, "hybrid": true}
	if !validModes[strings.ToLower(c.Routing.DefaultMode)] {
		errs = append(errs, ValidationError{
			Field:   "routing.default_mode",
			Message: fmt.Sprintf("invalid mode '%s', must be one of: auto, cloud, local, hybrid", c.Routing.DefaultMode),
		})
	}

	// Validate auto_fallback if specified
	if c.Routing.AutoFallback != "" {
		validFallbacks := map[string]bool{"local": true, "error": true}
		if !validFallbacks[strings.ToLower(c.Routing.AutoFallback)] {
			errs = append(errs, ValidationError{
				Field:   "routing.auto_fallback",
				Message: fmt.Sprintf("invalid fallback '%s', must be one of: local, error", c.Routing.AutoFallback),
			})
		}
	}

	// Validate auto_max_cost (max cost in cents cannot be negative)
	if c.Routing.AutoMaxCost < 0 {
		errs = append(errs, ValidationError{
			Field:   "routing.auto_max_cost",
			Message: "max_cost_cents cannot be negative",
		})
	}

	// Validate max tier
	validTiers := map[string]bool{
		"cache": true, "local": true, "cloud": true,
		"haiku": true, "sonnet": true, "opus": true, "gpt-4o": true,
	}
	if !validTiers[strings.ToLower(c.Routing.MaxTier)] {
		errs = append(errs, ValidationError{
			Field:   "routing.max_tier",
			Message: fmt.Sprintf("invalid tier '%s', must be one of: cache, local, cloud, haiku, sonnet, opus, gpt-4o", c.Routing.MaxTier),
		})
	}

	// Validate Ollama URL
	if c.Local.OllamaURL != "" {
		if _, err := url.Parse(c.Local.OllamaURL); err != nil {
			errs = append(errs, ValidationError{
				Field:   "local.ollama_url",
				Message: fmt.Sprintf("invalid URL: %v", err),
			})
		}
	}

	// ==========================================================================
	// Security Settings Validation
	// ==========================================================================

	// Validate session timeout
	// SECURITY: IL5 AC-12 compliance requires session timeout between 15-30 minutes.
	// Per DoD STIG, sessions must timeout within this window to prevent unauthorized
	// access from unattended terminals. Values outside this range are rejected.
	if c.Security.SessionTimeoutSecs < 900 {
		errs = append(errs, ValidationError{
			Field:   "security.session_timeout_secs",
			Message: fmt.Sprintf("must be at least 900 seconds (15 min) per IL5 AC-12 compliance, got %d", c.Security.SessionTimeoutSecs),
		})
	}
	if c.Security.SessionTimeoutSecs > 1800 {
		errs = append(errs, ValidationError{
			Field:   "security.session_timeout_secs",
			Message: fmt.Sprintf("must be at most 1800 seconds (30 min) per IL5 AC-12 compliance, got %d", c.Security.SessionTimeoutSecs),
		})
	}

	// Validate max login attempts (AC-7 compliance)
	// SECURITY: Must be between 3-10 attempts per DoD STIG guidelines
	if c.Security.MaxLoginAttempts < 3 || c.Security.MaxLoginAttempts > 10 {
		errs = append(errs, ValidationError{
			Field:   "security.max_login_attempts",
			Message: fmt.Sprintf("max_login_attempts must be 3-10, got %d", c.Security.MaxLoginAttempts),
		})
	}

	// Validate lockout duration (AC-7 compliance)
	// SECURITY: Lockout duration must be at least 1 minute, max 60 minutes
	if c.Security.LockoutDurationMinutes < 1 || c.Security.LockoutDurationMinutes > 60 {
		errs = append(errs, ValidationError{
			Field:   "security.lockout_duration_minutes",
			Message: fmt.Sprintf("lockout_duration_minutes must be 1-60, got %d", c.Security.LockoutDurationMinutes),
		})
	}

	// Validate auth session duration (IA-2 compliance)
	// SECURITY: Session duration must be reasonable (1-24 hours)
	if c.Security.AuthSessionDurationHours < 1 || c.Security.AuthSessionDurationHours > 24 {
		errs = append(errs, ValidationError{
			Field:   "security.auth_session_duration_hours",
			Message: fmt.Sprintf("auth_session_duration_hours must be 1-24, got %d", c.Security.AuthSessionDurationHours),
		})
	}

	// Validate TLS minimum version
	// SECURITY: SC-17 PKI Certificates - Only TLS 1.2 and 1.3 are approved for use.
	// TLS 1.0 and 1.1 have known vulnerabilities and are prohibited per NIST SP 800-52 Rev 2.
	// FIPS 140-2/3 compliance also requires TLS 1.2 or higher for cryptographic modules.
	validTLSVersions := map[string]bool{
		"1.2":    true,
		"1.3":    true,
		"TLS1.2": true,
		"TLS1.3": true,
	}
	if !validTLSVersions[c.Security.TLSMinVersion] {
		errs = append(errs, ValidationError{
			Field:   "security.tls_min_version",
			Message: fmt.Sprintf("tls_min_version must be TLS1.2 or TLS1.3, got %s", c.Security.TLSMinVersion),
		})
	}

	// Validate spillage action (IR-9 compliance)
	if c.Security.SpillageAction != "" {
		validSpillageActions := map[string]bool{"warn": true, "block": true, "sanitize": true}
		if !validSpillageActions[strings.ToLower(c.Security.SpillageAction)] {
			errs = append(errs, ValidationError{
				Field:   "security.spillage_action",
				Message: fmt.Sprintf("spillage_action must be warn, block, or sanitize, got %s", c.Security.SpillageAction),
			})
		}
	}

	// Validate incident auto-response configuration (IR-4 compliance)
	if c.Security.IncidentAutoResponse.CriticalAction != "" {
		validCriticalActions := map[string]bool{"shutdown": true, "read_only": true, "notify_only": true}
		if !validCriticalActions[strings.ToLower(c.Security.IncidentAutoResponse.CriticalAction)] {
			errs = append(errs, ValidationError{
				Field:   "security.incident_auto_response.critical_action",
				Message: fmt.Sprintf("critical_action must be shutdown, read_only, or notify_only, got %s", c.Security.IncidentAutoResponse.CriticalAction),
			})
		}
	}
	if c.Security.IncidentAutoResponse.HighAction != "" {
		validHighActions := map[string]bool{"terminate_sessions": true, "notify_only": true}
		if !validHighActions[strings.ToLower(c.Security.IncidentAutoResponse.HighAction)] {
			errs = append(errs, ValidationError{
				Field:   "security.incident_auto_response.high_action",
				Message: fmt.Sprintf("high_action must be terminate_sessions or notify_only, got %s", c.Security.IncidentAutoResponse.HighAction),
			})
		}
	}

	// Validate classification if provided
	if c.Security.Classification != "" {
		if !ValidConfigClassifications[canonicalConfigClassification(c.Security.Classification)] {
			errs = append(errs, ValidationError{
				Field:   "security.classification",
				Message: fmt.Sprintf("invalid classification '%s'", c.Security.Classification),
			})
		}
	}

	// ==========================================================================
	// Cache Settings Validation
	// ==========================================================================

	// Validate cache TTL
	if c.Cache.TTLHours < 0 {
		errs = append(errs, ValidationError{
			Field:   "cache.ttl_hours",
			Message: "must be non-negative",
		})
	}

	// Validate cache max size (max_entries must be 0-100000)
	if c.Cache.MaxSize < 0 || c.Cache.MaxSize > 100000 {
		errs = append(errs, ValidationError{
			Field:   "cache.max_size",
			Message: fmt.Sprintf("cache max_entries must be 0-100000, got %d", c.Cache.MaxSize),
		})
	}

	// Validate semantic threshold
	if c.Cache.SemanticThreshold < 0 || c.Cache.SemanticThreshold > 1 {
		errs = append(errs, ValidationError{
			Field:   "cache.semantic_threshold",
			Message: "must be between 0.0 and 1.0",
		})
	}

	if len(errs) > 0 {
		return errs
	}
	return nil
}

// ProfileViolationError reports a configuration that contradicts its own
// declared deployment profile.
//
// P0-33: it is a distinct type so that a caller can tell "this operator asked
// for IL5 and did not configure IL5" apart from "this file has a typo in it".
// The two deserve different treatment at startup. The first is a security
// posture that was requested and not delivered, and must stop the binary. The
// second has always been tolerated by callers that carry on with defaults, and
// quietly promoting it to fatal would be a separate change nobody asked for.
type ProfileViolationError struct {
	// Profile is the declared deployment_profile, as the operator wrote it.
	Profile string
	// Field is the setting that violates it, in config-file notation. Empty
	// when the profile name itself is the problem.
	Field string
	// Requirement is what that setting must be.
	Requirement string
	// Control is the NIST 800-53 control the requirement comes from, if any.
	Control string
}

func (e *ProfileViolationError) Error() string {
	if e.Field == "" {
		return fmt.Sprintf("deployment_profile: invalid value %q, must be one of: %s",
			e.Profile, e.Requirement)
	}
	msg := fmt.Sprintf("deployment_profile %q requires %s=%s", e.Profile, e.Field, e.Requirement)
	if e.Control != "" {
		msg += " (NIST 800-53 " + e.Control + ")"
	}
	return msg
}

// ValidateSecurityProfile validates that the configuration is consistent with the
// declared DeploymentProfile. This enforces security invariants per deployment tier:
//   - "il5": Strictest — MFA must be enabled and required, audit encryption and
//     upload scanning mandatory.
//   - "production": Standard secure defaults (no additional enforcement beyond Validate).
//   - "development": Relaxed — allows MFA to be disabled with a warning log.
//
// Returns an error if the configuration violates the profile's requirements, and
// specifically a *ProfileViolationError when the declared profile is the reason.
//
// P0-33: this function had ZERO non-test callers. Every invariant below was
// written, tested against a hand-built Config, and then consulted by nothing
// that runs — a deployment profile that validates nothing, which is the same
// defect class as a compliance endpoint that asserts its own answer. It is now
// reached from Config.finalize, so every path that loads a configuration
// enforces it, and cmd/serve refuses to start on a violation rather than
// logging one. See TestServeRefusesToStartOnIL5ProfileViolation in cmd/serve.
//
// SECURITY: IL5 profile enforcement per NIST 800-53 IA-2(1), SC-28, SI-3.
func (c *Config) ValidateSecurityProfile() error {
	profile := strings.ToLower(c.DeploymentProfile)

	switch profile {
	case "il5":
		// IL5 requires MFA enabled (IA-2(1))
		if !c.Security.MFAEnabled {
			return &ProfileViolationError{
				Profile: c.DeploymentProfile, Field: "security.mfa_enabled",
				Requirement: "true", Control: "IA-2(1)",
			}
		}
		// IL5 requires MFA enforced for all sessions
		if !c.Security.MFARequired {
			return &ProfileViolationError{
				Profile: c.DeploymentProfile, Field: "security.mfa_required",
				Requirement: "true", Control: "IA-2(1)",
			}
		}
		// IL5 requires audit log encryption (SC-28)
		if !c.Security.EncryptAudit {
			return &ProfileViolationError{
				Profile: c.DeploymentProfile, Field: "security.encrypt_audit",
				Requirement: "true", Control: "SC-28",
			}
		}

		// IL5 requires uploads to be scanned (SI-3). "off" is a legitimate
		// setting on a developer box and is the default, so the profile - not
		// the default - is what makes scanning mandatory where it must be.
		if strings.ToLower(strings.TrimSpace(c.Files.VirusScan)) != "required" {
			return &ProfileViolationError{
				Profile: c.DeploymentProfile, Field: "files.virus_scan",
				Requirement: `"required"`, Control: "SI-3",
			}
		}

	case "development":
		// Development profile allows relaxed settings but logs warnings
		if !c.Security.MFAEnabled {
			log.Printf("WARNING: deployment_profile \"development\" has MFA disabled — not suitable for production or IL5 use")
		}
		if !c.Security.MFARequired {
			log.Printf("WARNING: deployment_profile \"development\" has MFA not required — not suitable for production or IL5 use")
		}

	case "production", "":
		// Production is the safe default; no additional enforcement beyond Validate()

	default:
		// An unrecognised profile is also a violation, and a fatal one: the
		// operator asked for a posture this binary cannot supply, and guessing
		// which one they meant is how "il5 " with a trailing space becomes a
		// silently unenforced deployment.
		return &ProfileViolationError{
			Profile:     c.DeploymentProfile,
			Requirement: "development, production, il5",
		}
	}

	return nil
}

// SetDefaults sets default values for any missing or zero-value configuration fields.
// CONFIG: Comprehensive validation ensures safe configuration
func (c *Config) SetDefaults() {
	defaults := Default()

	// General defaults
	if c.Version == "" {
		c.Version = defaults.Version
	}
	if c.DefaultModel == "" {
		c.DefaultModel = defaults.DefaultModel
	}
	if c.DeploymentProfile == "" {
		c.DeploymentProfile = defaults.DeploymentProfile
	}

	// Routing defaults
	if c.Routing.DefaultMode == "" {
		c.Routing.DefaultMode = defaults.Routing.DefaultMode
	}
	// P0-522. This said `= "sonnet"`, and Default() says "opus". Two answers
	// for one default, and WHICH ONE YOU GOT DEPENDED ON WHETHER AN UNRELATED
	// FILE EXISTED: fillDefaults (the LoadTOML path) fills MaxTier from
	// defaults.Routing.MaxTier, so a machine with a user config.toml resolved
	// an empty max_tier to "opus" and a machine without one resolved the same
	// administrator file to "sonnet". Measured both ways on this branch.
	if c.Routing.MaxTier == "" {
		c.Routing.MaxTier = defaults.Routing.MaxTier
	}
	if c.Routing.AutoFallback == "" {
		c.Routing.AutoFallback = defaults.Routing.AutoFallback
	}

	// Local defaults
	if c.Local.OllamaURL == "" {
		c.Local.OllamaURL = defaults.Local.OllamaURL
	}
	if c.Local.OllamaModel == "" {
		c.Local.OllamaModel = defaults.Local.OllamaModel
	}

	// Cloud defaults
	if c.Cloud.DefaultModel == "" {
		c.Cloud.DefaultModel = defaults.Cloud.DefaultModel
	}

	// Security defaults
	//
	// P0-521 — THIS WAS A CLAMP WEARING A DEFAULT'S NAME, AND IT WIDENED.
	//
	// It read `== 0 || < 900 -> 1800`, which conflates two different states.
	// Zero is UNSET and takes the default. A NON-ZERO value below the AC-12
	// floor is a policy somebody typed, and silently replacing it with 1800
	// moved the deployment to the LOOSEST end of the 15-30 minute band —
	// measured on this branch, an administrator who LOCKED
	// session_timeout_secs to 300, 600 or 899 got 1800 seconds, six times the
	// policy they wrote, with nothing logged and no error.
	//
	// It also made an instrument unreachable. Validate() carries an AC-12
	// minimum check ("must be at least 900 seconds ... got %d") that SetDefaults
	// runs before on every path, so the low half of that check could never
	// fire. Meanwhile 1801 IS refused, loudly, by the same function — the field
	// refused a too-loose value and quietly loosened a too-tight one.
	//
	// Now: unset takes the default, and a stated value this build cannot honour
	// is Validate's to refuse by name. Fail closed and loudly, which is the rule
	// applySystemLayer and ResolveUploadPolicy already follow.
	if c.Security.SessionTimeoutSecs == 0 {
		c.Security.SessionTimeoutSecs = defaults.Security.SessionTimeoutSecs
	}
	if c.Security.TLSMinVersion == "" {
		c.Security.TLSMinVersion = defaults.Security.TLSMinVersion // SC-17: minimum TLS 1.2 for FIPS
	}
	if c.Security.Classification == "" {
		c.Security.Classification = defaults.Security.Classification
	}
	// IR-4: Incident Auto-Response defaults
	if c.Security.IncidentAutoResponse.CriticalAction == "" {
		c.Security.IncidentAutoResponse.CriticalAction = defaults.Security.IncidentAutoResponse.CriticalAction
	}
	if c.Security.IncidentAutoResponse.CriticalThreshold == 0 {
		c.Security.IncidentAutoResponse.CriticalThreshold = defaults.Security.IncidentAutoResponse.CriticalThreshold
	}
	if c.Security.IncidentAutoResponse.CriticalWindowSecs == 0 {
		c.Security.IncidentAutoResponse.CriticalWindowSecs = defaults.Security.IncidentAutoResponse.CriticalWindowSecs
	}
	if c.Security.IncidentAutoResponse.HighAction == "" {
		c.Security.IncidentAutoResponse.HighAction = defaults.Security.IncidentAutoResponse.HighAction
	}
	if c.Security.MaxLoginAttempts == 0 {
		c.Security.MaxLoginAttempts = defaults.Security.MaxLoginAttempts
	}
	if c.Security.LockoutDurationMinutes == 0 {
		c.Security.LockoutDurationMinutes = defaults.Security.LockoutDurationMinutes
	}
	if c.Security.AuthSessionDurationHours == 0 {
		c.Security.AuthSessionDurationHours = defaults.Security.AuthSessionDurationHours
	}
	if c.Security.SpillageAction == "" {
		c.Security.SpillageAction = defaults.Security.SpillageAction
	}
	// AC-11: Session lock defaults
	if c.Security.SessionLockMaxAttempts == 0 {
		c.Security.SessionLockMaxAttempts = defaults.Security.SessionLockMaxAttempts
	}
	// P0-522. Default() did not name this field at all, so Default() returned a
	// config whose allowed_ciphers was "" and SetDefaults invented one. A
	// default that only exists inside the function that patches up missing
	// defaults is not a default, it is a hardcoded fallback.
	if c.Security.AllowedCiphers == "" {
		c.Security.AllowedCiphers = defaults.Security.AllowedCiphers
	}

	// Cache defaults
	if c.Cache.TTLHours == 0 {
		c.Cache.TTLHours = defaults.Cache.TTLHours
	}
	if c.Cache.MaxSize == 0 {
		c.Cache.MaxSize = defaults.Cache.MaxSize
	}
	if c.Cache.SemanticThreshold == 0 {
		c.Cache.SemanticThreshold = defaults.Cache.SemanticThreshold
	}

	// Whisper defaults. Enabled is deliberately NOT defaulted here -- false is
	// the zero value and the intended default, and defaulting a bool is how a
	// capability turns itself on.
	if c.Whisper.Engine == "" {
		c.Whisper.Engine = defaults.Whisper.Engine
	}
	if c.Whisper.Model == "" {
		c.Whisper.Model = defaults.Whisper.Model
	}

	// Derive lockout duration in seconds from minutes
	if c.Security.LockoutDurationSecs == 0 && c.Security.LockoutDurationMinutes > 0 {
		c.Security.LockoutDurationSecs = c.Security.LockoutDurationMinutes * 60
	}
}

// Migrate handles migration from old configuration formats to new ones.
// CONFIG: Comprehensive validation ensures safe configuration
func (c *Config) Migrate() error {
	// Handle "hybrid" mode migration (deprecated, now aliased to "auto")
	if strings.ToLower(c.Routing.DefaultMode) == "hybrid" {
		c.Routing.DefaultMode = "auto"
	}

	// Handle old TLS version format migration
	// Normalize TLS version strings to consistent format
	switch c.Security.TLSMinVersion {
	case "1.2":
		c.Security.TLSMinVersion = "TLS1.2"
	case "1.3":
		c.Security.TLSMinVersion = "TLS1.3"
	}

	// Ensure PinnedCertificates map is initialized if needed
	if c.Security.CertificatePinning && c.Security.PinnedCertificates == nil {
		c.Security.PinnedCertificates = make(map[string]string)
	}

	return nil
}

// ENVIRONMENT OVERRIDES

// applyEnvBool writes an operator's explicit boolean into dst, and leaves dst
// alone when they did not give one.
//
// FINISH.md P0-195. The three call sites below used to read
//
//	if v := os.Getenv("RIGRUN_OFFLINE"); v != "" {
//		c.Routing.OfflineMode = v == "1" || strings.ToLower(v) == "true"
//	}
//
// which is not "enable offline mode" — it is "set offline mode to whether this
// string is the word true". RIGRUN_OFFLINE=yes therefore turned the air gap
// OFF on a config file that had turned it on, silently, and so did =on and any
// typo. cmd/serve/main.go reads the SAME variable through envutil.Flag, which
// counts yes/on as true, so a single process held two answers about whether it
// was allowed to reach the network.
//
// An unparseable value leaves the configured setting untouched and says so on
// stderr, rather than being read as false. That is the rule the two budget
// caps in this same function already follow, and for the same reason: the
// value being overridden is a limit, and a typo must not remove it. The
// stronger option — refusing to start — is not available here, because
// ApplyEnvOverrides has no error return and three callers; applyCascadeEnvOverrides
// in cascade.go does have one and does refuse.
func applyEnvBool(name string, dst *bool) {
	v, set, err := envutil.Bool(name)
	if err != nil {
		log.Printf("config: %v — keeping the configured value (%t)", err, *dst)
		return
	}
	if set {
		*dst = v
	}
}

// ApplyEnvOverrides applies environment variable overrides to the config.
//
// Supported environment variables:
//   - RIGRUN_MODEL: overrides default_model
//   - RIGRUN_OPENROUTER_KEY: overrides cloud.openrouter_key
//   - RIGRUN_PARANOID: 1/true/yes/on enables paranoid mode, 0/false/no/off
//     disables it; unset leaves the configured value (default: OFF)
//   - RIGRUN_OFFLINE: same vocabulary, for offline mode (IL5 SC-7).
//     Default: OFF — an unset variable does NOT air-gap the process
//   - RIGRUN_NO_NETWORK: alias for RIGRUN_OFFLINE
//   - RIGRUN_OLLAMA_URL: overrides local.ollama_url
//   - RIGRUN_MODE: overrides routing.default_mode
//   - RIGRUN_MAX_TIER: overrides routing.max_tier
//   - RIGRUN_CLASSIFICATION: overrides security.classification
//   - RIGRUN_AUDIT_HMAC_KEY: overrides security.audit_hmac_key (hex-encoded)
func (c *Config) ApplyEnvOverrides() {
	// RIGRUN_MODEL
	if model := os.Getenv("RIGRUN_MODEL"); model != "" {
		c.DefaultModel = model
		c.Local.OllamaModel = model
	}

	// RIGRUN_OPENROUTER_KEY
	if key := os.Getenv("RIGRUN_OPENROUTER_KEY"); key != "" {
		c.Cloud.OpenRouterKey = key
	}

	// RIGRUN_PARANOID
	applyEnvBool("RIGRUN_PARANOID", &c.Routing.ParanoidMode)

	// RIGRUN_OFFLINE / RIGRUN_NO_NETWORK (IL5 SC-7 compliance)
	applyEnvBool("RIGRUN_OFFLINE", &c.Routing.OfflineMode)
	applyEnvBool("RIGRUN_NO_NETWORK", &c.Routing.OfflineMode)

	// RIGRUN_OLLAMA_URL
	if url := os.Getenv("RIGRUN_OLLAMA_URL"); url != "" {
		c.Local.OllamaURL = url
	}

	// RIGRUN_MODE
	if mode := os.Getenv("RIGRUN_MODE"); mode != "" {
		c.Routing.DefaultMode = mode
	}

	// RIGRUN_MAX_TIER
	if tier := os.Getenv("RIGRUN_MAX_TIER"); tier != "" {
		c.Routing.MaxTier = tier
	}

	// RIGRUN_DAILY_BUDGET_CENTS -- daily cloud spend cap, in cents.
	// A malformed value is IGNORED rather than parsed as 0, because 0 means
	// "unlimited" here: a typo must not silently remove the cap.
	if budget := os.Getenv("RIGRUN_DAILY_BUDGET_CENTS"); strings.TrimSpace(budget) != "" {
		if v, err := strconv.ParseFloat(strings.TrimSpace(budget), 64); err == nil && v >= 0 {
			c.Routing.DailyBudgetCents = v
		}
	}

	// RIGRUN_SESSION_BUDGET_CENTS -- per-process cloud spend cap, in cents.
	// Same malformed-value rule as the daily cap: ignore it rather than parse
	// it as 0, because 0 means "unlimited" and a typo must not remove the cap.
	if budget := os.Getenv("RIGRUN_SESSION_BUDGET_CENTS"); strings.TrimSpace(budget) != "" {
		if v, err := strconv.ParseFloat(strings.TrimSpace(budget), 64); err == nil && v >= 0 {
			c.Routing.SessionBudgetCents = v
		}
	}

	// RIGRUN_CLASSIFICATION
	if classification := os.Getenv("RIGRUN_CLASSIFICATION"); classification != "" {
		c.Security.Classification = classification
	}

	// RIGRUN_POLICY_KEY (AU-9: Protection of Audit Information)
	if policyKey := os.Getenv("RIGRUN_POLICY_KEY"); policyKey != "" {
		c.Security.PolicyKey = policyKey
	}

	// RIGRUN_DEPLOYMENT_PROFILE overrides deployment profile
	if profile := os.Getenv("RIGRUN_DEPLOYMENT_PROFILE"); profile != "" {
		c.DeploymentProfile = profile
	}

	// RIGRUN_AUDIT_HMAC_KEY (AU-9: Audit log HMAC chain signing key)
	if auditHMACKey := os.Getenv("RIGRUN_AUDIT_HMAC_KEY"); auditHMACKey != "" {
		c.Security.AuditHMACKey = auditHMACKey
	}

	// RIGRUN_WHISPER_* -- voice input (P3-73). The environment is precedence
	// level 1 of the three documented on WhisperConfig; Settings > Capabilities >
	// Voice input is level 2 and writes the file, which is level 3.
	applyEnvBool("RIGRUN_WHISPER_ENABLED", &c.Whisper.Enabled)
	if engine := strings.TrimSpace(os.Getenv("RIGRUN_WHISPER_ENGINE")); engine != "" {
		c.Whisper.Engine = strings.ToLower(engine)
	}
	if bin := strings.TrimSpace(os.Getenv("RIGRUN_WHISPER_BINARY")); bin != "" {
		c.Whisper.BinaryPath = bin
	}
	if dir := strings.TrimSpace(os.Getenv("RIGRUN_WHISPER_MODEL_DIR")); dir != "" {
		c.Whisper.ModelDir = dir
	}
	if model := strings.TrimSpace(os.Getenv("RIGRUN_WHISPER_MODEL")); model != "" {
		c.Whisper.Model = model
	}
}

// GET/SET HELPERS (DOT NOTATION)

// Get retrieves a configuration value using dot notation (e.g., "routing.max_tier").
func (c *Config) Get(key string) (interface{}, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	parts := strings.Split(key, ".")
	if len(parts) == 0 {
		return nil, errors.New("empty key")
	}

	v := reflect.ValueOf(c).Elem()
	for i, part := range parts {
		// Normalize the part name
		fieldName := normalizeFieldName(part)

		// Find the field
		field := v.FieldByNameFunc(func(name string) bool {
			return strings.EqualFold(name, fieldName)
		})

		if !field.IsValid() {
			return nil, fmt.Errorf("unknown field: %s", strings.Join(parts[:i+1], "."))
		}

		// If this is the last part, return the value
		if i == len(parts)-1 {
			return field.Interface(), nil
		}

		// Otherwise, navigate into the struct
		if field.Kind() == reflect.Struct {
			v = field
		} else {
			return nil, fmt.Errorf("field '%s' is not a struct", strings.Join(parts[:i+1], "."))
		}
	}

	return nil, fmt.Errorf("invalid key: %s", key)
}

// Set sets a configuration value using dot notation (e.g., "routing.max_tier").
func (c *Config) Set(key string, value interface{}) error {
	parts := strings.Split(key, ".")
	if len(parts) == 0 {
		return errors.New("empty key")
	}

	v := reflect.ValueOf(c).Elem()
	for i, part := range parts {
		// Normalize the part name
		fieldName := normalizeFieldName(part)

		// Find the field
		field := v.FieldByNameFunc(func(name string) bool {
			return strings.EqualFold(name, fieldName)
		})

		if !field.IsValid() {
			return fmt.Errorf("unknown field: %s", strings.Join(parts[:i+1], "."))
		}

		// If this is the last part, set the value
		if i == len(parts)-1 {
			if !field.CanSet() {
				return fmt.Errorf("cannot set field: %s", key)
			}
			return setFieldValue(field, value)
		}

		// Otherwise, navigate into the struct
		if field.Kind() == reflect.Struct {
			v = field
		} else {
			return fmt.Errorf("field '%s' is not a struct", strings.Join(parts[:i+1], "."))
		}
	}

	return fmt.Errorf("invalid key: %s", key)
}

// normalizeFieldName converts a snake_case or kebab-case name to its Go field equivalent.
func normalizeFieldName(name string) string {
	// Remove underscores and capitalize following letters
	parts := strings.FieldsFunc(name, func(r rune) bool {
		return r == '_' || r == '-'
	})

	var result strings.Builder
	for _, part := range parts {
		if len(part) > 0 {
			result.WriteString(strings.ToUpper(string(part[0])))
			result.WriteString(strings.ToLower(part[1:]))
		}
	}

	return result.String()
}

// setFieldValue sets a reflect.Value from an interface{} value with type conversion.
func setFieldValue(field reflect.Value, value interface{}) error {
	// Handle string input with type conversion
	if strVal, ok := value.(string); ok {
		switch field.Kind() {
		case reflect.String:
			field.SetString(strVal)
			return nil
		case reflect.Int, reflect.Int64:
			intVal, err := strconv.ParseInt(strVal, 10, 64)
			if err != nil {
				return fmt.Errorf("invalid integer value: %v", err)
			}
			field.SetInt(intVal)
			return nil
		case reflect.Float64:
			floatVal, err := strconv.ParseFloat(strVal, 64)
			if err != nil {
				return fmt.Errorf("invalid float value: %v", err)
			}
			field.SetFloat(floatVal)
			return nil
		case reflect.Bool:
			boolVal := strVal == "1" || strings.ToLower(strVal) == "true" || strings.ToLower(strVal) == "yes"
			field.SetBool(boolVal)
			return nil
		}
	}

	// Direct assignment for matching types
	val := reflect.ValueOf(value)
	if val.Type().AssignableTo(field.Type()) {
		field.Set(val)
		return nil
	}

	// Type conversion for compatible types
	if val.Type().ConvertibleTo(field.Type()) {
		field.Set(val.Convert(field.Type()))
		return nil
	}

	return fmt.Errorf("cannot assign %T to %s", value, field.Type())
}

// HELPER FUNCTIONS

// GetAllKeys returns all configuration keys in dot notation.
func GetAllKeys() []string {
	return []string{
		"version",
		"default_model",
		"deployment_profile",
		"routing.default_mode",
		"routing.max_tier",
		"routing.paranoid_mode",
		"routing.offline_mode",
		"routing.auto_prefer_local",
		"routing.auto_max_cost",
		"routing.auto_fallback",
		"local.ollama_url",
		"local.ollama_model",
		"cloud.openrouter_key",
		"cloud.default_model",
		"security.session_timeout_secs",
		"security.audit_enabled",
		"security.audit_log_path",
		"security.banner_enabled",
		"security.classification",
		// AC-7: Unsuccessful Logon Attempts
		"security.max_login_attempts",
		"security.lockout_duration_minutes",
		"security.lockout_enabled",
		// IA-2: Identification and Authentication
		"security.auth_session_duration_hours",
		"security.mfa_enabled",
		"security.mfa_required",
		"security.mfa_grace_period_secs",
		// AU-5: Audit Failure Response
		"security.halt_on_audit_failure",
		"security.audit_capacity_warning_mb",
		"security.audit_capacity_critical_mb",
		// SI-7: Integrity Verification
		"security.integrity_check_on_startup",
		"security.integrity_checksum_file",
		// SC-28: Protection of Information at Rest
		"security.encryption_enabled",
		"security.encrypt_config",
		"security.encrypt_cache",
		"security.encrypt_audit",
		// SC-13: Cryptographic Protection
		"security.fips_mode",
		// IR-4: Incident Auto-Response
		"security.incident_auto_response.critical_action",
		"security.incident_auto_response.critical_threshold",
		"security.incident_auto_response.critical_window_secs",
		"security.incident_auto_response.high_action",
		"security.incident_auto_response.webhook_url",
		"security.incident_auto_response.webhook_hmac_key",
		// SC-17: PKI Certificates
		"security.tls_min_version",
		"security.certificate_pinning",
		"security.pinned_certificates",
		// IR-6: Incident Reporting
		"security.incident_webhook",
		// IR-9: Information Spillage Response
		"security.spillage_detection",
		"security.spillage_action",
		// AU-9: Protection of Audit Information
		"security.policy_key",
		"security.audit_hmac_key",
		"cache.enabled",
		"cache.ttl_hours",
		"cache.max_size",
		"cache.semantic_enabled",
		"cache.semantic_threshold",
		// P3-6: the seven ui.* keys were removed with the [ui] section. This
		// list backs `rigrun config show` and tab completion, so leaving them
		// here would keep advertising settings that no longer exist.
	}
}

// Merge merges another config into this one, overwriting only non-zero values.
//
// DO NOT USE THIS FOR A CONFIGURATION LAYER. FINISH.md P0-451.
//
// "Overwriting only non-zero values" is not a merge rule, it is a guess about
// intent, and it is wrong in three ways an administrator hits routinely:
//
//	audit_enabled = false     a boolean can be merged true, never false
//	auto_max_cost = 0.0       "never spend money" is unrepresentable
//	max_login_attempts = 3    this function does not name the field at all
//
// The third is the largest: the body below covers about twenty fields and
// Config has far more, so anything unnamed is silently dropped whatever its
// value. Probed against the shipped CUI profile, this carried 13 of 56 probes.
//
// config.Load's system layer no longer calls it — applySystemLayer applies the
// keys the FILE DEFINED, which is the fact a decoded struct cannot recover.
//
// P3-741 — IT HAS NO CALLER IN ANY LAYERING PATH ANY MORE, AND A COMMENT IS
// NOT WHAT KEEPS IT THAT WAY.
//
// The two calls that survived P0-451 were LoadConfigCascade's, on the grounds
// that the cascade has no production caller. That reasoning protects nothing:
// the cascade is a registered deliberate zero-caller waiting to be wired, so
// "it is not called yet" describes the schedule of the defect, not its absence.
// Both calls are gone — the system layer uses applySystemLayer, the user layer
// decodes straight onto cfg the way config.Load does.
//
// KEPT rather than deleted, and the reason is evidence, not sentiment:
// TestP0451TheLockListWasTheAdminLayer asks THIS function, key by key, how many
// of the shipped CUI profile's 14 locked keys it could ever have carried, and
// derives the "3 of 14" figure that cascade.go and Load's LAYER 3 comment both
// state. Deleting Merge turns that derived measurement back into prose nobody
// can re-run.
//
// So it is a live function with no non-test caller, which is exactly the shape
// that gets quietly re-adopted. TestP3741MergeHasNoLayeringCaller reads the
// module's own source and fails if `.Merge(` appears anywhere but the two tests
// that interrogate it.
func (c *Config) Merge(other *Config) {
	if other == nil {
		return
	}

	// General
	if other.Version != "" {
		c.Version = other.Version
	}
	if other.DefaultModel != "" {
		c.DefaultModel = other.DefaultModel
	}
	if other.DeploymentProfile != "" {
		c.DeploymentProfile = other.DeploymentProfile
	}

	// Routing
	if other.Routing.DefaultMode != "" {
		c.Routing.DefaultMode = other.Routing.DefaultMode
	}
	if other.Routing.MaxTier != "" {
		c.Routing.MaxTier = other.Routing.MaxTier
	}
	if other.Routing.ParanoidMode {
		c.Routing.ParanoidMode = true
	}
	if other.Routing.AutoPreferLocal {
		c.Routing.AutoPreferLocal = true
	}
	if other.Routing.AutoMaxCost != 0 {
		c.Routing.AutoMaxCost = other.Routing.AutoMaxCost
	}
	if other.Routing.AutoFallback != "" {
		c.Routing.AutoFallback = other.Routing.AutoFallback
	}

	// Local
	if other.Local.OllamaURL != "" {
		c.Local.OllamaURL = other.Local.OllamaURL
	}
	if other.Local.OllamaModel != "" {
		c.Local.OllamaModel = other.Local.OllamaModel
	}

	// Cloud
	if other.Cloud.OpenRouterKey != "" {
		c.Cloud.OpenRouterKey = other.Cloud.OpenRouterKey
	}
	if other.Cloud.DefaultModel != "" {
		c.Cloud.DefaultModel = other.Cloud.DefaultModel
	}

	// Security
	if other.Security.SessionTimeoutSecs != 0 {
		c.Security.SessionTimeoutSecs = other.Security.SessionTimeoutSecs
	}
	if other.Security.AuditEnabled {
		c.Security.AuditEnabled = true
	}
	if other.Security.BannerEnabled {
		c.Security.BannerEnabled = true
	}
	if other.Security.Classification != "" {
		c.Security.Classification = other.Security.Classification
	}

	// Cache
	if other.Cache.Enabled {
		c.Cache.Enabled = true
	}
	if other.Cache.TTLHours != 0 {
		c.Cache.TTLHours = other.Cache.TTLHours
	}
	if other.Cache.MaxSize != 0 {
		c.Cache.MaxSize = other.Cache.MaxSize
	}
	if other.Cache.SemanticEnabled {
		c.Cache.SemanticEnabled = true
	}
	if other.Cache.SemanticThreshold != 0 {
		c.Cache.SemanticThreshold = other.Cache.SemanticThreshold
	}

}

// Clone creates a deep copy of the configuration.
// SECURITY: Deep copy is critical to prevent unintended mutation of the original
// config through shared references to maps/slices. A shallow copy would allow
// modifications to PinnedCertificates or other map fields to affect the original,
// potentially bypassing security controls or causing race conditions.
func (c *Config) Clone() *Config {
	// Start with a shallow copy of the struct (copies all value types).
	// We must copy field-by-field to avoid copying the sync.RWMutex.
	clone := Config{
		Version:           c.Version,
		DefaultModel:      c.DefaultModel,
		DeploymentProfile: c.DeploymentProfile,
		Routing:           c.Routing,
		Local:             c.Local,
		Cloud:             c.Cloud,
		Security:          c.Security,
		Consent:           c.Consent,
		Cache:             c.Cache,
	}

	// Deep copy the Security.PinnedCertificates map to prevent shared reference
	// SECURITY: PinnedCertificates contains SC-17 certificate fingerprints;
	// shared references could allow unauthorized modification of pinned certs.
	if c.Security.PinnedCertificates != nil {
		clone.Security.PinnedCertificates = make(map[string]string, len(c.Security.PinnedCertificates))
		for k, v := range c.Security.PinnedCertificates {
			clone.Security.PinnedCertificates[k] = v
		}
	}

	return &clone
}

// String returns a string representation of the config for debugging.
// SECURITY: Redacts sensitive fields (API keys, policy keys) to prevent
// accidental exposure in logs, error messages, or debug output.
// Per CWE-532 (Insertion of Sensitive Information into Log File) and
// NIST 800-53 AU-3 (Content of Audit Records), secrets must not appear
// in plaintext in any output that could be logged or displayed.
func (c *Config) String() string {
	// Create a deep copy to safely redact without modifying original
	safe := c.Clone()

	// Redact cloud API keys
	if safe.Cloud.OpenRouterKey != "" {
		safe.Cloud.OpenRouterKey = "[REDACTED]"
	}

	// Redact policy/HMAC key (AU-9: Protection of Audit Information)
	if safe.Security.PolicyKey != "" {
		safe.Security.PolicyKey = "[REDACTED]"
	}

	// Redact audit HMAC key (AU-9: Audit log chain signing key)
	if safe.Security.AuditHMACKey != "" {
		safe.Security.AuditHMACKey = "[REDACTED]"
	}

	data, _ := json.MarshalIndent(safe, "", "  ")
	return string(data)
}

// SINGLETON PATTERN (THREAD-SAFE)

var (
	globalConfig     *Config
	globalConfigOnce sync.Once
	globalConfigMu   sync.RWMutex
)

// Global returns the global configuration instance.
// Loads configuration on first access. Thread-safe. Never returns nil.
//
// P0-33 (found while verifying it): the comment below said "use defaults" and
// the code stored nil. Load returns (nil, err) on any validation failure, so
// every caller of Global() got a nil *Config and the first field access
// panicked. security.NewIncidentManager reads cfg.Security.IncidentAutoResponse
// two lines in, so a single bad value in ~/.rigrun/config.toml — a misspelled
// ui.theme was enough — took the whole server down with a nil pointer
// dereference at startup, several hundred log lines after the warning that was
// supposed to make it survivable.
//
// This is the P0-34 pattern again in a different package: a comment asserting
// a protection the code does not implement. The defaults are now real.
func Global() *Config {
	// Use sync.Once to ensure initialization happens exactly once
	globalConfigOnce.Do(func() {
		cfg, err := Load()
		if err != nil || cfg == nil {
			// Log but don't fail - use defaults, which must be an actual
			// Config and not the nil that Load returns alongside its error.
			fmt.Fprintf(os.Stderr, "Warning: %v (using defaults)\n", err)
			cfg = Default()
			cfg.SetDefaults()
		}
		globalConfigMu.Lock()
		globalConfig = cfg
		globalConfigMu.Unlock()
	})

	globalConfigMu.RLock()
	defer globalConfigMu.RUnlock()
	return globalConfig
}

// ReloadGlobal reloads the global configuration from disk. Thread-safe.
func ReloadGlobal() error {
	cfg, err := Load()
	if err != nil {
		return err
	}
	globalConfigMu.Lock()
	defer globalConfigMu.Unlock()
	globalConfig = cfg
	return nil
}

// SetGlobal sets the global configuration instance. Thread-safe.
func SetGlobal(cfg *Config) {
	globalConfigMu.Lock()
	defer globalConfigMu.Unlock()
	globalConfig = cfg
}

// ResetGlobalForTesting resets the global config state for testing.
// This should only be used in tests to reset state between test runs.
func ResetGlobalForTesting() {
	globalConfigMu.Lock()
	defer globalConfigMu.Unlock()
	globalConfig = nil
	globalConfigOnce = sync.Once{}
}
