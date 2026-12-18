// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package envutil

import (
	"sort"
	"strings"
)

// ---------------------------------------------------------------------------
// THE RIGRUN_* SURFACE, SO THE SERVER CAN SAY WHEN A SETTING DID NOTHING
// ---------------------------------------------------------------------------
//
// FINISH.md P0-342. The row said: "either honour the name or refuse it -- an
// unknown RIGRUN_* variable that the server names on startup is cheap and
// turns a silent no-op into one line of output."
//
// I TESTED THAT REMEDY AGAINST THE TWO INCIDENTS THAT PRODUCED THE ROW, AND IT
// WOULD HAVE CAUGHT NEITHER.
//
//   - 51B set RIGRUN_PORT and the process bound 8787. RIGRUN_PORT is not in
//     this list and never was, so a report WOULD have named it -- but naming
//     it is the weaker half of the row's own "either/or". The name is what
//     everybody guesses, this repository's own pentest compose file sets it
//     expecting it to work, and cmd/serve/port.go now honours it. A variable
//     that works needs no warning.
//   - 51D set RIGRUN_OLLAMA_URL and chat stayed pointed at 127.0.0.1:11434.
//     RIGRUN_OLLAMA_URL IS a real variable, in this list, read at
//     cmd/serve/main.go -- it configures the health-monitor PROBE. The chat
//     backend is RIGRUN_BACKEND_URL. An unknown-variable report says nothing
//     about a KNOWN variable that does something other than what its name
//     suggests, which is what actually cost that lane a run.
//
// So the unknown-variable report is worth having and is NOT the main event.
// The main event is that the server states the configuration IN FORCE at
// startup -- the port and who decided it (P0-189), and the chat backend URL and
// who decided it (P0-453) -- because a statement of what IS covers both the
// guessed name and the misread one, and a list of what is not covers only the
// first. See reportEnvironment in cmd/serve/main.go.
//
// A WARNING, NOT A REFUSAL, AND THE REASON IS MEASURED. Refusing to start on an
// unrecognised RIGRUN_* name is hostile in a shell that legitimately carries
// names belonging to other RigRun components: the desktop passes its
// environment to the server it spawns, and 27 names below are set by the
// desktop and never read here. A refusal would make the packaged app
// unstartable because of a variable meant for a different process. Those names
// are therefore KNOWN-BUT-NOT-OURS and are silent, which is also what keeps the
// report from being noise on the one path every user takes.
//
// WHY THESE LISTS CANNOT ROT. internal/testhome/profile_env.go records the
// lesson that no hand-maintained list of this surface can be complete by
// construction -- internal/backend/roles.go BUILDS names at runtime. Both
// lists below were DERIVED by scanning the source, and
// envvars_gate_test.go re-derives them on every `go test` and fails in both
// directions: a name in the source and not here, and a name here that has
// vanished from the source. A list that names things that are gone reads as
// coverage and is the opposite.
//
// HOW TO RE-DERIVE THEM: run `go test ./internal/envutil/`. The gate prints the
// exact lines to paste, in both directions. There is deliberately NO generator
// script to keep in step -- the one used to seed these lists had the same
// self-reference bug the gate caught in its own first run (it scanned THIS file
// and enrolled every name in it, including the desktop's), and a generator that
// can be wrong while looking authoritative is worse than a gate that tells you
// what to type.

// serverEnvVars are the exact RIGRUN_* names this Go module reads.
//
// DERIVED, not typed: every one appears as a complete string literal in a .go
// file under go-server/. Add a variable, add it here; the gate names it and
// prints the line to paste.
var serverEnvVars = []string{
	"RIGRUN_ALLOW_DEV_AUDIT_WRITE",
	"RIGRUN_ALLOW_HEADER_AUTH",
	"RIGRUN_ALLOW_NOAUTH_NONLOCAL",
	"RIGRUN_ARCHITECT_KEY",
	"RIGRUN_ARCHITECT_MODEL",
	"RIGRUN_ARCHITECT_URL",
	"RIGRUN_ARTIFACT_MEASURE",
	"RIGRUN_ARTIFACT_MEASURE_DUMP",
	"RIGRUN_ARTIFACT_MEASURE_MERGE_SYSTEM",
	"RIGRUN_ARTIFACT_MEASURE_MODELS",
	"RIGRUN_ARTIFACT_MEASURE_TRIALS",
	"RIGRUN_ARTIFACT_PROMPT_VARIANT",
	"RIGRUN_ARTIFACT_ROUNDTRIP_MODEL",
	"RIGRUN_AUDIT_ENABLED",
	"RIGRUN_AUDIT_HMAC_KEY",
	"RIGRUN_AUDIT_HMAC_KEY_FILE",
	"RIGRUN_BACKEND_PORT",
	"RIGRUN_BACKEND_TIMEOUT",
	"RIGRUN_BACKEND_URL",
	"RIGRUN_BIND_ADDR",
	"RIGRUN_BUILD_DIR",
	"RIGRUN_CACHE_EMBED_MODEL",
	"RIGRUN_CACHE_EMBED_PROVIDER",
	"RIGRUN_CACHE_EMBED_URL",
	"RIGRUN_CACHE_SEMANTIC",
	"RIGRUN_CACHE_SEMANTIC_MAX",
	"RIGRUN_CACHE_SEMANTIC_THRESHOLD",
	"RIGRUN_CLASSIFICATION",
	"RIGRUN_CLASSIFIER_URL",
	"RIGRUN_CLOUD_API_KEY",
	"RIGRUN_CLOUD_BUILD_ROLES",
	"RIGRUN_CODEBASE_DB",
	"RIGRUN_CODEBASE_MAX_FILE_SIZE",
	"RIGRUN_CODEBASE_REFRESH",
	"RIGRUN_CODEBASE_ROOT",
	"RIGRUN_CODEBASE_TIMEOUT",
	"RIGRUN_CODEBASE_WATCH",
	"RIGRUN_COMFYUI_URL",
	"RIGRUN_CONFIDENCE_CLAIM_GRAPH",
	"RIGRUN_CONFIDENCE_ENABLED",
	"RIGRUN_CONFIDENCE_MODEL",
	"RIGRUN_CONSENT_BANNER",
	"RIGRUN_CONV_INDEX",
	"RIGRUN_CONV_INDEX_BATCH",
	"RIGRUN_CONV_INDEX_CHUNK_CHARS",
	"RIGRUN_CONV_INDEX_DEBOUNCE",
	"RIGRUN_CONV_INDEX_DELAY",
	"RIGRUN_CONV_INDEX_INTERVAL",
	"RIGRUN_CORS_ORIGINS",
	"RIGRUN_DAILY_BUDGET_CENTS",
	"RIGRUN_DATA_DIR",
	"RIGRUN_DEFAULT_EFFORT",
	"RIGRUN_DEFAULT_MODEL",
	"RIGRUN_DEFINITELY_UNSET_XYZ",
	"RIGRUN_DEMO_PASS",
	"RIGRUN_DEMO_USER",
	"RIGRUN_DEPLOYMENT_PROFILE",
	"RIGRUN_DEV_MODE",
	"RIGRUN_DISABLE_SPECULATIVE",
	"RIGRUN_DISCOVERY_LIVE",
	"RIGRUN_DISCOVERY_LIVE_TAILNET",
	"RIGRUN_EMBED_MODEL",
	"RIGRUN_EMBED_URL",
	"RIGRUN_FILES_CLAMAV_ADDRESS",
	"RIGRUN_FILES_STORAGE_QUOTA_BYTES",
	"RIGRUN_FILES_VIRUS_SCAN",
	"RIGRUN_FIPS_MODE",
	"RIGRUN_GENERATION_TIMEOUT",
	"RIGRUN_LIVE_GATE",
	"RIGRUN_LIVE_GATE_HOST",
	"RIGRUN_LIVE_GOAL",
	"RIGRUN_LIVE_STACK",
	"RIGRUN_LOCKOUT_STATE_DIR",
	"RIGRUN_MAX_CONCURRENT_STREAMS",
	"RIGRUN_MAX_MODELS",
	"RIGRUN_MAX_RETRIES",
	"RIGRUN_MAX_TIER",
	"RIGRUN_MEASURE_PLAN_LATENCY",
	"RIGRUN_MEMORY_DISABLE",
	"RIGRUN_MEMORY_MIN_SIMILARITY",
	"RIGRUN_MFA_REQUIRED",
	"RIGRUN_MODE",
	"RIGRUN_MODEL",
	"RIGRUN_MODELS_DIR",
	"RIGRUN_MODEL_BACKEND",
	"RIGRUN_NO_NETWORK",
	"RIGRUN_OFFLINE",
	"RIGRUN_OLLAMA_HOST",
	"RIGRUN_OLLAMA_URL",
	"RIGRUN_OPENROUTER_KEY",
	"RIGRUN_ORCH_CANDIDATES",
	"RIGRUN_ORCH_REPO_ROOTS",
	"RIGRUN_ORCH_WAVE_WIDTH",
	"RIGRUN_P0SEC_REAL_ARTIFACTS",
	"RIGRUN_P3_2326_RELOCATED",
	"RIGRUN_PARANOID",
	"RIGRUN_PLAN_LATENCY_MODELS",
	"RIGRUN_POLICY_KEY",
	"RIGRUN_PORT",
	"RIGRUN_PULL_FIRST_BYTE_TIMEOUT",
	"RIGRUN_PULL_IDLE_TIMEOUT",
	"RIGRUN_PYTHON_PATH",
	"RIGRUN_QA_AFTER_BUILD",
	"RIGRUN_QA_BUILD",
	"RIGRUN_QA_REPO",
	"RIGRUN_RBAC_HMAC_KEY",
	"RIGRUN_RETRY_DELAY",
	"RIGRUN_REWARD_URL",
	"RIGRUN_ROLE_BREAKER_MODEL",
	"RIGRUN_ROLE_BREAKER_URL",
	"RIGRUN_ROLE_CODER_MODEL",
	"RIGRUN_ROLE_CODER_URL",
	"RIGRUN_ROLE_VERIFIER_MODEL",
	"RIGRUN_ROLE_VERIFIER_URL",
	"RIGRUN_ROLLING_MEMORY_DISABLE",
	"RIGRUN_ROLLING_MEMORY_PORT",
	"RIGRUN_SANDBOX_DOCKERFILE",
	"RIGRUN_SANDBOX_HOST_EXECUTION",
	"RIGRUN_SDWEBUI_URL",
	"RIGRUN_SECURITY_LEVEL",
	"RIGRUN_SERVER_URL",
	"RIGRUN_SESSION_BUDGET_CENTS",
	"RIGRUN_SESSION_TIMEOUT",
	"RIGRUN_SGLANG_MODEL",
	"RIGRUN_SGLANG_URL",
	"RIGRUN_STOP_ON_STDIN_EOF",
	"RIGRUN_STREAM_FIRST_BYTE_TIMEOUT",
	"RIGRUN_STREAM_IDLE_TIMEOUT",
	"RIGRUN_STREAM_TIMEOUT",
	"RIGRUN_TEST_BOOL",
	"RIGRUN_TEST_BOTH",
	"RIGRUN_TEST_FLAG",
	"RIGRUN_TEST_HOME",
	"RIGRUN_TEST_INTEGRATION",
	"RIGRUN_TEST_OPTIN",
	"RIGRUN_TEST_PROMPTS",
	"RIGRUN_TEST_RESTRICTION",
	"RIGRUN_TLS",
	"RIGRUN_TLS_CERT",
	"RIGRUN_TLS_KEY",
	"RIGRUN_UPDATE_ENABLED",
	"RIGRUN_UPDATE_REPO",
	"RIGRUN_UPDATE_URL",
	"RIGRUN_USER_ID",
	"RIGRUN_VISION_MODEL",
	"RIGRUN_VISION_URL",
	"RIGRUN_WHISPER_BINARY",
	"RIGRUN_WHISPER_ENABLED",
	"RIGRUN_WHISPER_ENGINE",
	"RIGRUN_WHISPER_MODEL",
	"RIGRUN_WHISPER_MODEL_DIR",
}

// serverEnvPrefixes are families whose full names are built at runtime, so no
// exact name exists in the source to be found. A set variable matching one of
// these is recognised.
var serverEnvPrefixes = []string{
	"RIGRUN_LIVE_",
	"RIGRUN_QA_",
	"RIGRUN_ROLE_",
}

// otherComponentEnvVars are RIGRUN_* names owned by another part of RigRun --
// in practice the Electron desktop, which passes its environment to the server
// process it spawns. This module does not read them and must not report them:
// they are not unrecognised, they are somebody else's.
//
// Also derived, from the desktop tree, and checked by the same gate. If that
// tree is not present the gate exits "could not check" rather than passing.
var otherComponentEnvVars = []string{
	"RIGRUN_ASAR_BUDGET_MB",
	"RIGRUN_BACKEND",
	"RIGRUN_BACKEND_BEARER_TOKEN",
	"RIGRUN_BACKEND_MODE",
	"RIGRUN_BOOTSTRAP_OVERWRITE",
	"RIGRUN_CERT_PINS",
	"RIGRUN_CERT_PIN_REQUIRED",
	"RIGRUN_CHAIN_GATE_CODE",
	"RIGRUN_CRED_HARNESS_RESULT",
	"RIGRUN_DEVTOOLS",
	"RIGRUN_GATE_MAX_FILE_BYTES",
	"RIGRUN_HARNESS_DATADIR",
	"RIGRUN_HARNESS_HOME",
	"RIGRUN_HARNESS_RESULT",
	"RIGRUN_HARNESS_USERDATA",
	"RIGRUN_NOSERVER_RESULT",
	"RIGRUN_OLLAMA_SIGNER",
	"RIGRUN_REQUIRE_SIGNING_VERDICT",
	"RIGRUN_ROLLING_MEMORY_MODE",
	"RIGRUN_ROLLING_MEMORY_URL",
	"RIGRUN_SIGNING_GATE_CODE",
	"RIGRUN_STACK_HOST",
	"RIGRUN_SUBCOMMAND",
	"RIGRUN_TAGS",
	"RIGRUN_UNSIGNED_MAC_BUILD",
	"RIGRUN_UPDATER_DISABLED",
}

// KnownEnvVars returns every exact RIGRUN_* name RigRun recognises, sorted.
func KnownEnvVars() []string {
	out := make([]string, 0, len(serverEnvVars)+len(otherComponentEnvVars))
	out = append(out, serverEnvVars...)
	out = append(out, otherComponentEnvVars...)
	sort.Strings(out)
	return out
}

// ServerEnvVars returns only the names this Go module itself reads.
func ServerEnvVars() []string {
	out := make([]string, len(serverEnvVars))
	copy(out, serverEnvVars)
	return out
}

// KnownEnvPrefixes returns the runtime-built families.
func KnownEnvPrefixes() []string {
	out := make([]string, len(serverEnvPrefixes))
	copy(out, serverEnvPrefixes)
	return out
}

// IsKnownEnvVar reports whether name is a RIGRUN_* variable RigRun recognises,
// whether or not this particular binary reads it.
func IsKnownEnvVar(name string) bool {
	for _, k := range serverEnvVars {
		if k == name {
			return true
		}
	}
	for _, k := range otherComponentEnvVars {
		if k == name {
			return true
		}
	}
	for _, p := range serverEnvPrefixes {
		if strings.HasPrefix(name, p) {
			return true
		}
	}
	return false
}

// UnrecognisedEnvVars returns the RIGRUN_* names in environ that are SET to a
// non-empty value and that no part of RigRun recognises, sorted.
//
// environ is passed in rather than read, so the caller's test does not need a
// process or a t.Setenv race -- the same reason resolveListenPort takes its
// inputs as arguments.
//
// Empty values are skipped: an exported-but-empty variable is what a shell
// leaves behind when something was cleared, and reporting it would name a
// setting nobody chose. This matches resolveListenPort's treatment of blank.
func UnrecognisedEnvVars(environ []string) []string {
	var out []string
	for _, kv := range environ {
		eq := strings.IndexByte(kv, '=')
		if eq <= 0 {
			continue
		}
		key, value := kv[:eq], kv[eq+1:]
		if value == "" || !strings.HasPrefix(key, "RIGRUN_") || key == "RIGRUN_" {
			continue
		}
		if IsKnownEnvVar(key) {
			continue
		}
		out = append(out, key)
	}
	sort.Strings(out)
	return out
}

// NearestKnownEnvVar returns the server variable closest to name, when one is
// close enough to be worth suggesting, and whether there was one.
//
// THE THRESHOLD IS 2, AND THE FIRST DRAFT SAID 3 WITHOUT EVIDENCE. The
// measurement behind it: of the 27 RIGRUN_* names the desktop owns and this
// module does not read, FOUR fall within 3 edits of a server variable
// (RIGRUN_BACKEND_MODE, RIGRUN_ROLLING_MEMORY_MODE, RIGRUN_ROLLING_MEMORY_URL,
// RIGRUN_TAGS) and one within 2. TestNoDesktopVariableIsEverReported found the
// 3 and it was right to: a threshold picked for feel rather than from the data
// is how a report meant to reduce support load starts generating it.
//
// The candidates are SERVER variables only. Suggesting one component's variable
// as a fix for another's would be advice that does not apply to the process
// printing it.
//
// Returns false rather than a best-effort answer when nothing is close. An
// absent suggestion is honest; a distant one is a guess presented as help
// (P3-297's rule, applied to advice instead of to data).
func NearestKnownEnvVar(name string) (string, bool) {
	const maxEdits = 2
	best, bestDist := "", maxEdits+1
	for _, k := range serverEnvVars {
		if d := editDistance(name, k); d < bestDist {
			best, bestDist = k, d
		}
	}
	if bestDist > maxEdits {
		return "", false
	}
	return best, true
}

// editDistance is Levenshtein, two rows.
func editDistance(a, b string) int {
	if a == b {
		return 0
	}
	prev := make([]int, len(b)+1)
	curr := make([]int, len(b)+1)
	for j := range prev {
		prev[j] = j
	}
	for i := 1; i <= len(a); i++ {
		curr[0] = i
		for j := 1; j <= len(b); j++ {
			cost := 1
			if a[i-1] == b[j-1] {
				cost = 0
			}
			curr[j] = min3(prev[j]+1, curr[j-1]+1, prev[j-1]+cost)
		}
		prev, curr = curr, prev
	}
	return prev[len(b)]
}

func min3(a, b, c int) int {
	if b < a {
		a = b
	}
	if c < a {
		a = c
	}
	return a
}
