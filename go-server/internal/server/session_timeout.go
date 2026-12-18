// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"fmt"
	"log"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// SESSION TIMEOUT ENFORCEMENT (DoD STIG AC-12)
//
// P0-7. SessionTimeoutMiddleware existed, was applied behind
// `if s.sessionManager != nil`, and SetSessionManager had no caller anywhere in
// the binary — so the field was always nil, the middleware never entered the
// chain, and no session ever terminated. The compliance endpoint nevertheless
// listed session-timeout among the enforced controls.
//
// Two things had to change together for the wiring to mean anything.
//
//  1. Something has to construct the manager. That is installSessionManager,
//     called from buildHandler, with the window read from the configuration the
//     product already documents (security.session_timeout_secs).
//
//  2. The middleware had to stop asking the CLIENT which session it is in. The
//     prior version read the session id from an X-Session-Id request header and
//     compared it against a single process-wide session. No client in this repo
//     sends that header and nothing in the binary ever started that session, so
//     switching the middleware on as written would have returned 401 to every
//     request on every protected route — the app, not just the session, would
//     have stopped. It was also single-session for the whole process, which
//     cannot express two logged-in users.
//
//     The session id is already minted at authentication time and already
//     travels inside the signed access token (RigRunClaims.SessionID, "sid",
//     set by authapi on login and on refresh). Binding enforcement to that
//     claim needs no client change, is per-login rather than per-process, and
//     cannot be steered by an attacker: the id lives inside an RS256 signature.
//
// The idle clock itself is still security.SessionManager — one instance per
// live session id — so the timeout semantics, the audit lines and the STIG
// constants all remain in the security package where they are tested.

const (
	// sessionWindowEnv overrides the configured idle window. Documented in
	// config.example.toml next to the TOML key it overrides. Accepts a Go
	// duration ("15m") or a plain number of seconds ("900").
	sessionWindowEnv = "RIGRUN_SESSION_TIMEOUT"

	// minConfiguredSessionWindow / maxConfiguredSessionWindow are the range
	// internal/config already validates security.session_timeout_secs against
	// (900-1800 seconds). The env override is held to the identical range so
	// there is one rule rather than two, and so a value outside it is refused
	// instead of being silently clamped to something the operator did not ask
	// for.
	minConfiguredSessionWindow = 900 * time.Second
	maxConfiguredSessionWindow = 1800 * time.Second

	// sessionActivityGranularity is how stale a session's last-activity stamp
	// is allowed to get before a request refreshes it. Refreshing on literally
	// every request resets two timers and writes a SESSION_REFRESHED line per
	// HTTP call, which on a streaming chat app is a lot of noise for no added
	// safety. The cost is that an idle session can be terminated up to this
	// much earlier than a per-request refresh would have terminated it — erring
	// short of the configured window, never long, which is the direction AC-12
	// requires.
	sessionActivityGranularity = 30 * time.Second

	// sessionEntryRetention is how long a session id is remembered after its
	// last use. Terminated ids MUST outlive the access tokens that carry them,
	// otherwise forgetting an id would silently readmit it as "new" and the
	// termination would be a speed bump. Access tokens live 15 minutes by
	// default; a day of retention is far past that and still bounds the map to
	// "sessions seen in the last 24 hours".
	sessionEntryRetention = 24 * time.Hour

	// sessionPruneInterval bounds how often the O(n) sweep runs.
	sessionPruneInterval = 5 * time.Minute
)

// resolveSessionWindow reports the configured idle window and where it came
// from. It never guesses: an unreadable or out-of-range configuration is an
// error, because the alternative is enforcing a window nobody chose while the
// compliance endpoint reports the control as satisfied.
func resolveSessionWindow() (time.Duration, string, error) {
	if raw := strings.TrimSpace(os.Getenv(sessionWindowEnv)); raw != "" {
		window, err := parseSessionWindow(raw)
		if err != nil {
			return 0, "", fmt.Errorf("%s=%q is not a valid session timeout: %w", sessionWindowEnv, raw, err)
		}
		if err := validateSessionWindow(window); err != nil {
			return 0, "", fmt.Errorf("%s=%q: %w", sessionWindowEnv, raw, err)
		}
		return window, sessionWindowEnv, nil
	}

	cfg, err := config.Load()
	if err != nil {
		// Deliberately fatal. The window is a security control; reading a
		// broken config file and carrying on with a default would enforce a
		// timeout the operator never configured and cannot see.
		return 0, "", fmt.Errorf("cannot read configuration to determine the session timeout: %w "+
			"(fix ~/.rigrun/config.toml, or set %s)", err, sessionWindowEnv)
	}

	window := time.Duration(cfg.Security.SessionTimeoutSecs) * time.Second
	if err := validateSessionWindow(window); err != nil {
		return 0, "", fmt.Errorf("security.session_timeout_secs=%d in ~/.rigrun/config.toml: %w",
			cfg.Security.SessionTimeoutSecs, err)
	}
	return window, "security.session_timeout_secs", nil
}

// parseSessionWindow accepts either a Go duration or bare seconds, because the
// TOML key is in seconds and operators reasonably copy that value into the
// environment variable.
func parseSessionWindow(raw string) (time.Duration, error) {
	if secs, err := strconv.Atoi(raw); err == nil {
		return time.Duration(secs) * time.Second, nil
	}
	d, err := time.ParseDuration(raw)
	if err != nil {
		return 0, fmt.Errorf("expected a duration like 15m or a number of seconds like 900")
	}
	return d, nil
}

func validateSessionWindow(window time.Duration) error {
	if window < minConfiguredSessionWindow || window > maxConfiguredSessionWindow {
		return fmt.Errorf("session timeout %s is outside the IL5 AC-12 range %s-%s",
			window, minConfiguredSessionWindow, maxConfiguredSessionWindow)
	}
	return nil
}

// installSessionManager constructs the AC-12 policy manager from configuration
// and installs it. It is the production caller SetSessionManager never had.
//
// Failure is returned, not logged: buildHandler propagates it to Start, so the
// server refuses to come up rather than serving an API whose sessions never end
// while /v1/admin/security/compliance reports otherwise.
func (s *Server) installSessionManager() error {
	window, source, err := resolveSessionWindow()
	if err != nil {
		return err
	}

	sm := security.NewSessionManager(window)
	// NewSessionManager clamps out-of-range values rather than rejecting them.
	// validateSessionWindow already rules that out, so a difference here means
	// the two ranges have drifted apart — refuse rather than enforce a window
	// that was substituted behind the operator's back.
	if got := sm.GetTimeout(); got != window {
		return fmt.Errorf("configured session timeout %s was clamped to %s by the session manager; "+
			"refusing to enforce a window that was not configured", window, got)
	}

	s.SetSessionManager(sm)
	log.Printf("AC-12 | session idle timeout ENFORCED | window=%s source=%s", window, source)
	return nil
}

// sessionRegistry holds one security.SessionManager per live session id.
//
// policy is the manager installed on the Server: it carries the configured
// window and the enabled switch, and it is what the compliance endpoint reads.
// Per-session managers are minted from its window, so the control that reports
// the timeout and the object that enforces it cannot disagree.
type sessionRegistry struct {
	policy *security.SessionManager
	store  *auth.SessionStore

	mu        sync.Mutex
	entries   map[string]*sessionEntry
	lastPrune time.Time
}

type sessionEntry struct {
	mgr *security.SessionManager

	// terminated marks a session that has already been ended. The entry is
	// KEPT: a terminated session id must never be readmitted, and forgetting it
	// would do exactly that.
	terminated bool

	// touched is the last time this entry was consulted, used only for pruning.
	touched time.Time
}

func newSessionRegistry(policy *security.SessionManager) *sessionRegistry {
	return &sessionRegistry{
		policy:    policy,
		entries:   make(map[string]*sessionEntry),
		lastPrune: time.Now(),
	}
}

// sessionOutcome is what the registry decided about one request.
type sessionOutcome int

const (
	// sessionAdmitted: the session is live and its idle clock has been touched.
	sessionAdmitted sessionOutcome = iota
	// sessionTerminated: the idle window elapsed, or the session was ended.
	// Re-authentication is required; the id is dead permanently.
	sessionTerminated
	// sessionUnavailable: the session could not be established at all.
	sessionUnavailable
)

type sessionVerdict struct {
	outcome   sessionOutcome
	state     security.SessionState
	remaining time.Duration
	window    time.Duration
	detail    string
}

// admit decides one request for the session id carried by its access token.
func (r *sessionRegistry) admit(sessionID, userID string) sessionVerdict {
	window := r.policy.GetTimeout()

	r.mu.Lock()
	defer r.mu.Unlock()
	r.pruneLocked()

	entry, known := r.entries[sessionID]
	if !known {
		// First sighting of this id. It was minted by the authentication path
		// (login or refresh) and arrived inside an RS256-signed token, so its
		// appearance IS the authentication event that starts the session. Note
		// what this is not: it is not a fallback for an expired session, since
		// a terminated id is remembered and can never reach this branch.
		mgr := security.NewSessionManager(window)
		if _, err := mgr.StartSession(); err != nil {
			return sessionVerdict{
				outcome: sessionUnavailable,
				window:  window,
				detail:  fmt.Sprintf("session could not be started: %v", err),
			}
		}
		mgr.SetUserID(userID)
		entry = &sessionEntry{mgr: mgr}
		r.entries[sessionID] = entry
	}
	entry.touched = time.Now()

	if entry.terminated {
		return sessionVerdict{
			outcome: sessionTerminated,
			state:   security.SessionExpired,
			window:  window,
			detail:  "session was terminated; re-authentication required",
		}
	}

	if entry.mgr.IsExpired() {
		entry.terminated = true
		entry.mgr.EndSession()
		return sessionVerdict{
			outcome: sessionTerminated,
			state:   security.SessionExpired,
			window:  window,
			detail:  fmt.Sprintf("session idle longer than %s", window),
		}
	}

	// Only stamp activity when the stamp has gone stale — see
	// sessionActivityGranularity.
	if entry.mgr.TimeRemaining() <= window-sessionActivityGranularity {
		if err := entry.mgr.RefreshSession(); err != nil {
			// The session expired between IsExpired and here.
			entry.terminated = true
			return sessionVerdict{
				outcome: sessionTerminated,
				state:   security.SessionExpired,
				window:  window,
				detail:  fmt.Sprintf("session could not be refreshed: %v", err),
			}
		}
	}

	return sessionVerdict{
		outcome:   sessionAdmitted,
		state:     entry.mgr.GetState(),
		remaining: entry.mgr.TimeRemaining(),
		window:    window,
	}
}

// pruneLocked drops entries untouched for longer than sessionEntryRetention.
// Callers must hold r.mu.
func (r *sessionRegistry) pruneLocked() {
	now := time.Now()
	if now.Sub(r.lastPrune) < sessionPruneInterval {
		return
	}
	r.lastPrune = now
	for id, entry := range r.entries {
		if now.Sub(entry.touched) > sessionEntryRetention {
			entry.mgr.EndSession()
			delete(r.entries, id)
		}
	}
}

// SessionTimeoutMiddleware enforces DoD STIG AC-12 session termination.
//
// The session is identified by the "sid" claim of the presented access token,
// not by a client-supplied header — see the note at the top of this file for
// why the header form could not be switched on.
//
// Responses carry:
//   - X-Session-Id: the session this request was accounted to
//   - X-Session-Expires-In: seconds of idleness remaining
//   - X-Session-State: ACTIVE / WARNING / EXPIRED
//   - X-Session-Timeout-Max: the configured window, in seconds
//
// A request whose session has passed the idle window gets 401 and can never be
// admitted again on that session id; the client must authenticate afresh, which
// mints a new one.
func SessionTimeoutMiddleware(registry *sessionRegistry) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// Preflight carries no credentials by design; CORS answers it.
			if r.Method == http.MethodOptions || isPublicPath(r.URL.Path) {
				next.ServeHTTP(w, r)
				return
			}

			// API keys are non-interactive credentials with no login event and
			// no session to idle out; AC-12 governs interactive user sessions.
			// Recognised by how the request authenticated, never by a missing
			// claim, so a session-less JWT cannot borrow this exemption.
			if isAPIKeyAuth(r.Context()) {
				next.ServeHTTP(w, r)
				return
			}

			claims := ClaimsFromContext(r.Context())
			if claims == nil {
				// Unreachable behind the auth middleware, which is the point:
				// if the chain is ever reordered so this middleware runs first,
				// it must fail closed rather than wave everything through.
				log.Printf("SESSION_NO_CLAIMS | path=%s", r.URL.Path)
				http.Error(w, "Session enforcement requires an authenticated request", http.StatusUnauthorized)
				return
			}

			sessionID := claims.SessionID
			if sessionID == "" {
				log.Printf("SESSION_UNBOUND_TOKEN | subject=%s path=%s", claims.Subject, r.URL.Path)
				http.Error(w, "Access token carries no session binding - re-authenticate", http.StatusUnauthorized)
				return
			}

			// A client may echo the session id back; if it does, it must agree
			// with the signed token. Disagreement is not resolved in the
			// client's favour.
			if hdr := r.Header.Get("X-Session-Id"); hdr != "" && hdr != sessionID {
				log.Printf("SESSION_ID_MISMATCH | header=%s token=%s path=%s", hdr, sessionID, r.URL.Path)
				http.Error(w, "Session mismatch - re-authenticate", http.StatusUnauthorized)
				return
			}

			verdict := registry.admit(sessionID, claims.Subject)
			w.Header().Set("X-Session-Id", sessionID)
			w.Header().Set("X-Session-Timeout-Max", strconv.Itoa(int(verdict.window.Seconds())))
			// FINISH.md P0-1775. This line used to set
			//     X-STIG-Session-Timeout: DoD-STIG-IL5-Compliant
			// on every authenticated response. Nothing read it and no test
			// asserted it, so it was free to be wrong, and it was: no
			// accredited assessment of this product has been performed.
			// WAVES.md:276, settled 2026-08-25 -- "no accreditation verb".
			//
			// Deleted rather than reworded. The two headers above already
			// state what this server DOES -- the session id and the window
			// it will actually enforce -- and there is no true version of a
			// compliance banner that adds anything to them.

			switch verdict.outcome {
			case sessionTerminated:
				log.Printf("SESSION_EXPIRED | session=%s subject=%s path=%s %s",
					sessionID, claims.Subject, r.URL.Path, verdict.detail)
				w.Header().Set("X-Session-State", security.SessionExpired.String())
				w.Header().Set("X-Session-Expires-In", "0")
				http.Error(w, "Session expired - re-authentication required", http.StatusUnauthorized)
				return
			case sessionUnavailable:
				log.Printf("SESSION_UNAVAILABLE | session=%s subject=%s path=%s %s",
					sessionID, claims.Subject, r.URL.Path, verdict.detail)
				http.Error(w, "Session could not be established", http.StatusServiceUnavailable)
				return
			}

			if registry.store != nil {
				registry.store.RefreshSession(sessionID)
			}
			w.Header().Set("X-Session-State", verdict.state.String())
			w.Header().Set("X-Session-Expires-In", strconv.Itoa(int(verdict.remaining.Seconds())))
			next.ServeHTTP(w, r)
		})
	}
}
