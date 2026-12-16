package server

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/orchestrator"
	"github.com/thornveil-ai/rigrun/internal/testhome"
)

// tempHome points this test's ENTIRE profile at a scratch directory.
//
// Not t.TempDir: initializing encryption opens an audit log under the home
// directory and keeps the handle, and Windows refuses to remove an open file —
// so t.TempDir's cleanup failed the test after every assertion had passed. The
// directory is left behind for the OS to reap rather than failing a green test
// over a file lock.
//
// P3-335 — WHY THIS IS MORE THAN TWO SETENVS. It used to redirect HOME and
// USERPROFILE and nothing else, and RIGRUN_DATA_DIR overrides where the profile
// lives INDEPENDENTLY of the home directory: envutil.DataDir reads it first and
// only falls back to ~/.rigrun. So a test run on a machine with that variable
// set escaped its own isolation while every line here looked correct. 42A hit
// exactly that — TestEval52NoConfigIsNotAnError failed for that reason alone
// and passed with HOME alone.
//
// The fix is not a third t.Setenv. That is the fix that has been made four
// times this month for four different variables, and internal/backend/roles.go
// even BUILDS variable names at runtime, so no hand-written list can be
// complete. testhome.ProfileEnvOverrides inverts the default: every RIGRUN_*
// variable is cleared unless it is a named harness or opt-in gate. See the
// enumeration and its reasons in internal/testhome/profile_env.go.
func tempHome(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "rigrun-stack-*")
	if err != nil {
		t.Fatalf("temp home: %v", err)
	}
	t.Setenv("USERPROFILE", dir)
	t.Setenv("HOME", dir)

	// Clear every product-facing RIGRUN_* variable. t.Setenv rather than
	// os.Unsetenv so the developer's environment is restored when the test
	// ends; every reader in this tree treats empty as unset.
	for _, key := range testhome.ProfileEnvOverrides() {
		t.Setenv(key, "")
	}

	// Assert the mutation applied instead of assuming it. A helper that
	// silently fails to isolate is worse than no helper, because its callers
	// stop looking.
	if leaked := testhome.ProfileEnvOverrides(); len(leaked) > 0 {
		t.Fatalf("tempHome could not clear %v — this test can still reach the real profile",
			leaked)
	}
	if got, err := os.UserHomeDir(); err != nil || got != dir {
		t.Fatalf("tempHome set HOME to %q but os.UserHomeDir reports %q (err=%v)", dir, got, err)
	}

	return dir
}

// EVAL-49: a configured stack survives a restart.
//
// It did not, and the failure was invisible in the worst way: configuring four
// endpoints and an API key worked, the run worked, and then the next launch
// answered "no roles configured" as though nothing had ever been set. Found by
// restarting a server mid-session; a whole sweep planned zero tasks behind it.
func TestEval49StackSurvivesRestart(t *testing.T) {
	tempHome(t)

	roles := map[string]orchestrator.Endpoint{
		"coder":    {BaseURL: "http://10.0.0.5:8087", Model: "qwen3.8-27b"},
		"verifier": {BaseURL: "http://10.0.0.5:8088", Model: "muse-glimmer-30b"},
		"tester":   {BaseURL: "http://10.0.0.5:8088", Model: "muse-glimmer-30b"},
		"breaker":  {BaseURL: "http://10.0.0.5:8089", Model: "gemma4-26b-a4b"},
	}
	arch := orchestrator.Endpoint{
		BaseURL: "https://openrouter.ai/api",
		Model:   "google/gemini-3.7-flash",
		APIKey:  "sk-or-v1-secret-value",
	}

	if _, err := saveStack(roles, &arch); err != nil {
		t.Fatalf("saveStack: %v", err)
	}

	got, err := loadStack()
	if err != nil {
		t.Fatalf("loadStack: %v", err)
	}
	if got == nil {
		t.Fatal("loadStack returned nothing after a save")
	}
	if len(got.Roles) != 4 {
		t.Errorf("restored %d roles, want 4", len(got.Roles))
	}
	if got.Roles["coder"].Model != "qwen3.8-27b" || got.Roles["coder"].BaseURL != "http://10.0.0.5:8087" {
		t.Errorf("coder came back as %+v", got.Roles["coder"])
	}
	if got.Architect == nil || got.Architect.Model != "google/gemini-3.7-flash" {
		t.Fatalf("architect came back as %+v", got.Architect)
	}

	// The key is the whole reason this is worth persisting: without it the
	// architect is unconfigured and the feature is dead on launch.
	if got.Architect.APIKey != "sk-or-v1-secret-value" {
		t.Errorf("api key came back as %q, want the original", got.Architect.APIKey)
	}
}

// EVAL-50: the API key is never on disk in the clear.
func TestEval50APIKeyNotStoredPlaintext(t *testing.T) {
	tempHome(t)

	const secret = "sk-or-v1-do-not-write-me-plainly"
	if _, err := saveStack(
		map[string]orchestrator.Endpoint{"coder": {BaseURL: "http://x:1", Model: "m"}},
		&orchestrator.Endpoint{BaseURL: "https://openrouter.ai/api", Model: "g", APIKey: secret},
	); err != nil {
		t.Fatalf("saveStack: %v", err)
	}

	path, err := stackConfigPath()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read config: %v", err)
	}
	if strings.Contains(string(blob), secret) {
		t.Fatalf("the API key is on disk in the clear:\n%s", blob)
	}

	// And whatever is stored has to be either absent or marked encrypted —
	// never some third thing that merely looks scrambled.
	var got persistedStack
	if err := json.Unmarshal(blob, &got); err != nil {
		t.Fatalf("config does not parse: %v", err)
	}
	if got.Architect != nil && got.Architect.APIKey != "" &&
		!strings.HasPrefix(got.Architect.APIKey, "ENC:") {
		t.Errorf("stored key is neither empty nor ENC:-prefixed: %q", got.Architect.APIKey)
	}
}

// EVAL-51: an unreadable key does not become a bearer token.
//
// The key store is machine-bound. Copy the config to another machine, or rotate
// the master key, and the stored value no longer decrypts. Passing that
// ciphertext to a provider as an Authorization header would produce an auth
// error that looks like a bad key rather than a machine change — so the value is
// dropped and the reason recorded instead.
func TestEval51UnreadableKeyIsDropped(t *testing.T) {
	tempHome(t)

	path, err := stackConfigPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	// ENC:-prefixed, but not encrypted with this machine's key.
	blob := `{"roles":{"coder":{"base_url":"http://x:1","model":"m"}},
	          "architect":{"base_url":"https://openrouter.ai/api","model":"g","api_key":"ENC:bm90LWEtcmVhbC1jaXBoZXJ0ZXh0"}}`
	if err := os.WriteFile(path, []byte(blob), 0o600); err != nil {
		t.Fatal(err)
	}

	got, err := loadStack()
	if err != nil {
		t.Fatalf("loadStack should tolerate an unreadable key, got: %v", err)
	}
	if got.Architect.APIKey != "" {
		t.Errorf("unreadable key was passed through as %q", got.Architect.APIKey)
	}
	if !got.KeyOmitted {
		t.Error("the unreadable key was dropped without recording why")
	}
}

// EVAL-52: a first run is not an error.
func TestEval52NoConfigIsNotAnError(t *testing.T) {
	tempHome(t)

	got, err := loadStack()
	if err != nil {
		t.Fatalf("a missing config should be a first run, got: %v", err)
	}
	if got != nil {
		t.Errorf("got %+v from an empty home directory", got)
	}
}
