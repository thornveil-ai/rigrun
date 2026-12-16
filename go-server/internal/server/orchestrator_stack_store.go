package server

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/orchestrator"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// Stack configuration survives a restart.
//
// It did not. SetRoleRegistry and SetArchitect assigned in-memory fields and
// nothing wrote them anywhere, so configuring four model endpoints and an API
// key in Settings bought you exactly one session: quit the app, reopen it, and
// the agentic feature was unreachable again with no indication of why. This is
// the same shape as the defect that made those setters worth calling in the
// first place — a fully written path with one end unattached — and it was found
// the same way, by restarting a server mid-session and watching a configured
// stack come back empty.
//
// The API key is encrypted at rest through the same manager the rest of the
// config uses (DPAPI-backed on Windows). When encryption is unavailable the key
// is left out of the file and the caller is told, rather than written in the
// clear or dropped silently.

type persistedStack struct {
	Roles map[string]persistedEndpoint `json:"roles"`
	// Architect is a pointer so an unconfigured architect is absent rather than
	// an empty object that reads as "configured with nothing".
	Architect *persistedEndpoint `json:"architect,omitempty"`
	// KeyOmitted records that a key was supplied but could not be stored, so the
	// next load can say why the architect is not configured instead of implying
	// the user never set one.
	KeyOmitted bool `json:"api_key_omitted,omitempty"`
}

type persistedEndpoint struct {
	BaseURL string `json:"base_url"`
	Model   string `json:"model"`
	APIKey  string `json:"api_key,omitempty"` // ENC:-prefixed
}

var stackFileMu sync.Mutex

// stackConfigPath is <data dir>/orchestrator/stack.json.
//
// Resolves through envutil.DataPath (P5-26). It joined ".rigrun" onto the home
// directory, so a server launched with RIGRUN_DATA_DIR redirected still read
// and wrote the real profile's stack configuration -- including the encrypted
// API key stored in it.
func stackConfigPath() (string, error) {
	path, err := envutil.DataPath("orchestrator", "stack.json")
	if err != nil {
		return "", fmt.Errorf("locate the data directory: %w", err)
	}
	return path, nil
}

// saveStack writes the configuration. It reports whether the API key was stored.
func saveStack(roles map[string]orchestrator.Endpoint, architect *orchestrator.Endpoint) (keyStored bool, err error) {
	path, err := stackConfigPath()
	if err != nil {
		return false, err
	}

	out := persistedStack{Roles: map[string]persistedEndpoint{}}
	for name, ep := range roles {
		out.Roles[name] = persistedEndpoint{BaseURL: ep.BaseURL, Model: ep.Model}
	}

	if architect != nil {
		a := persistedEndpoint{BaseURL: architect.BaseURL, Model: architect.Model}
		if architect.APIKey != "" {
			enc, encErr := encryptSecret(architect.APIKey)
			if encErr != nil {
				// Deliberately not a plaintext fallback: a key on disk in the
				// clear is worse than a key the user has to re-enter.
				out.KeyOmitted = true
			} else {
				a.APIKey = enc
				keyStored = true
			}
		}
		out.Architect = &a
	}

	blob, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		return false, fmt.Errorf("encode stack: %w", err)
	}

	stackFileMu.Lock()
	defer stackFileMu.Unlock()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return false, fmt.Errorf("create config directory: %w", err)
	}
	// Written via a temp file so a crash mid-write cannot leave a truncated
	// config that fails to parse on the next launch.
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, blob, 0o600); err != nil {
		return false, fmt.Errorf("write stack: %w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		os.Remove(tmp)
		return false, fmt.Errorf("commit stack: %w", err)
	}
	return keyStored, nil
}

// loadStack reads the configuration written by a previous session.
// A missing file is not an error — it is a first run.
func loadStack() (*persistedStack, error) {
	path, err := stackConfigPath()
	if err != nil {
		return nil, err
	}
	blob, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("read stack: %w", err)
	}
	var got persistedStack
	if err := json.Unmarshal(blob, &got); err != nil {
		return nil, fmt.Errorf("parse stack at %s: %w", path, err)
	}
	if got.Architect != nil && got.Architect.APIKey != "" {
		plain, decErr := decryptSecret(got.Architect.APIKey)
		if decErr != nil {
			// The key store changed under us (different machine, rotated key).
			// Drop the unreadable value rather than passing ciphertext to a
			// provider as a bearer token.
			got.Architect.APIKey = ""
			got.KeyOmitted = true
		} else {
			got.Architect.APIKey = plain
		}
	}
	return &got, nil
}

func encryptSecret(v string) (string, error) {
	em, err := security.NewEncryptionManager()
	if err != nil {
		return "", err
	}
	// P0-120: EnsureInitialized, not Initialize. This is a manager of its own
	// over the SAME master key file the chat store uses, so an Initialize here
	// -- reached whenever this fresh manager could not load the key, or simply
	// at the same moment a ChatStore was resolving its own encryptor -- used to
	// mint a replacement and orphan every sealed conversation on the machine.
	// Saving an API key must never be able to cost a user their history.
	if err := em.EnsureInitialized(); err != nil {
		return "", err
	}
	return em.EncryptConfigField(v)
}

func decryptSecret(v string) (string, error) {
	em, err := security.NewEncryptionManager()
	if err != nil {
		return "", err
	}
	if !em.IsInitialized() {
		return "", fmt.Errorf("encryption not initialized")
	}
	return em.DecryptConfigField(v)
}

// RestoreStack applies a previously saved configuration at startup.
//
// Returns a one-line summary for the startup log, or "" when there was nothing
// to restore. Errors are returned rather than logged here so the caller decides
// how loud to be: a corrupt config should be visible, not swallowed.
func (s *Server) RestoreStack() (string, error) {
	saved, err := loadStack()
	if err != nil {
		return "", err
	}
	if saved == nil {
		return "", nil
	}

	var restored int
	if len(saved.Roles) > 0 {
		reg := backend.NewRoleRegistry()
		for name, ep := range saved.Roles {
			if ep.BaseURL == "" || ep.Model == "" {
				continue
			}
			role := backend.Role(name)
			if !backend.IsKnownRole(role) {
				continue
			}
			if err := reg.Set(role, ep.BaseURL, ep.Model); err != nil {
				continue
			}
			restored++
		}
		if restored > 0 {
			s.SetRoleRegistry(reg)
		}
	}

	msg := fmt.Sprintf("restored %d role endpoints", restored)
	if saved.Architect != nil && saved.Architect.Model != "" {
		if saved.Architect.APIKey == "" && saved.KeyOmitted {
			msg += "; architect NOT restored (its API key could not be read from this machine's key store — re-enter it in Settings)"
		} else {
			s.SetArchitect(orchestrator.Endpoint{
				BaseURL: saved.Architect.BaseURL,
				Model:   saved.Architect.Model,
				APIKey:  saved.Architect.APIKey,
			})
			msg += fmt.Sprintf("; architect %s", saved.Architect.Model)
		}
	}
	return msg, nil
}
