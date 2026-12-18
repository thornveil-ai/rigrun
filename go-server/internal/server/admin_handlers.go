// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/cli"
	"github.com/thornveil-ai/rigrun/internal/cloud"
	"github.com/thornveil-ai/rigrun/internal/config"
	"github.com/thornveil-ai/rigrun/internal/offline"
	"github.com/thornveil-ai/rigrun/internal/security"
	"github.com/thornveil-ai/rigrun/internal/security/audit"
	"github.com/thornveil-ai/rigrun/internal/updater"
)

// CONFIG ENDPOINTS

// ConfigResponse represents the configuration response.
type ConfigResponse struct {
	Version      string    `json:"version"`
	LocalEnabled bool      `json:"local_enabled"`
	CloudEnabled bool      `json:"cloud_enabled"`
	CacheEnabled bool      `json:"cache_enabled"`
	ParanoidMode bool      `json:"paranoid_mode"`
	MaxCacheSize int       `json:"max_cache_size"`
	UpdatedAt    time.Time `json:"updated_at"`
}

// UpdateConfigRequest represents the update config request.
type UpdateConfigRequest struct {
	ParanoidMode *bool `json:"paranoid_mode,omitempty"`
	MaxCacheSize *int  `json:"max_cache_size,omitempty"`
}

// handleGetConfig handles GET /v1/admin/config
func (s *Server) handleGetConfig(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	ollamaClient := s.backend
	cloudClient := s.cloud
	cacheManager := s.cache
	s.mu.RUnlock()

	localEnabled := ollamaClient != nil
	cloudEnabled := cloudClient != nil && cloudClient.IsConfigured()
	cacheEnabled := cacheManager != nil && cacheManager.IsEnabled()

	s.writeJSON(w, http.StatusOK, ConfigResponse{
		Version:      Version,
		LocalEnabled: localEnabled,
		CloudEnabled: cloudEnabled,
		CacheEnabled: cacheEnabled,
		ParanoidMode: s.paranoidMode.Load(),
		MaxCacheSize: 1000,
		UpdatedAt:    time.Now(),
	})
}

// handleUpdateConfig handles PUT /v1/admin/config
func (s *Server) handleUpdateConfig(w http.ResponseWriter, r *http.Request) {
	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)

	var req UpdateConfigRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON",
			Instance: r.URL.Path,
		})
		return
	}

	// P0-85: through SetParanoidMode, not straight into the field. A direct
	// Store engages the flag and nothing else -- no offline gate, no
	// persistence -- so this endpoint used to set an air-gap posture that
	// half the egress paths never heard about and that vanished on restart.
	if req.ParanoidMode != nil {
		if err := s.SetParanoidMode(*req.ParanoidMode); err != nil {
			if errors.Is(err, ErrParanoidPinned) {
				s.writeProblem(w, &ProblemDetails{
					Type:     "urn:rigrun:error:config:paranoid_pinned",
					Title:    "Air-Gapped Mode Is Pinned",
					Status:   http.StatusConflict,
					Detail:   err.Error(),
					Instance: r.URL.Path,
				})
				return
			}
			// The posture DID change for this session; only saving it failed.
			// Saying so is the whole point of the item -- silently reverting on
			// the next launch is the defect.
			log.Printf("PARANOID_PERSIST_FAILED | %v", err)
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:config:paranoid_not_persisted",
				Title:    "Air-Gapped Mode Not Saved",
				Status:   http.StatusInternalServerError,
				Detail:   err.Error(),
				Instance: r.URL.Path,
			})
			return
		}
	}

	// Return updated config
	s.handleGetConfig(w, r)
}

// handleResetConfig handles POST /v1/admin/config/reset
func (s *Server) handleResetConfig(w http.ResponseWriter, r *http.Request) {
	// P0-85: reset goes through the one writer too. A reset that cleared the
	// flag but left the persisted setting on would come back at the next
	// launch, and a reset that cleared an environment-pinned posture would
	// undo an operator's command line from a request body.
	if err := s.SetParanoidMode(false); err != nil {
		if errors.Is(err, ErrParanoidPinned) {
			s.writeProblem(w, &ProblemDetails{
				Type:     "urn:rigrun:error:config:paranoid_pinned",
				Title:    "Air-Gapped Mode Is Pinned",
				Status:   http.StatusConflict,
				Detail:   err.Error(),
				Instance: r.URL.Path,
			})
			return
		}
		log.Printf("PARANOID_PERSIST_FAILED | %v", err)
	}

	// Clear cache
	s.mu.RLock()
	cacheManager := s.cache
	s.mu.RUnlock()

	if cacheManager != nil {
		cacheManager.Clear()
	}

	s.writeJSON(w, http.StatusOK, map[string]string{
		"status":  "ok",
		"message": "Configuration reset to defaults",
	})
}

// SESSION ENDPOINTS

// SessionInfo represents session information.
type SessionInfo struct {
	ID        string    `json:"id"`
	UserID    string    `json:"user_id"`
	CreatedAt time.Time `json:"created_at"`
	ExpiresAt time.Time `json:"expires_at"`
	LastUsed  time.Time `json:"last_used"`
	IPAddress string    `json:"ip_address"`
	UserAgent string    `json:"user_agent"`
}

// handleListSessions handles GET /v1/admin/sessions
func (s *Server) handleListSessions(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	store := s.sessionStore
	s.mu.RUnlock()
	if store == nil {
		s.writeJSON(w, http.StatusOK, []SessionInfo{})
		return
	}
	sessions := store.ListAllSessions()
	result := make([]SessionInfo, 0, len(sessions))
	for _, sess := range sessions {
		result = append(result, SessionInfo{
			ID:        sess.ID,
			UserID:    sess.UserID,
			CreatedAt: sess.CreatedAt,
			ExpiresAt: sess.ExpiresAt,
			IPAddress: sess.IPAddress,
			UserAgent: sess.UserAgent,
		})
	}
	s.writeJSON(w, http.StatusOK, result)
}

// handleGetSession handles GET /v1/admin/sessions/{id}
func (s *Server) handleGetSession(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("id")
	if sessionID == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Session ID is required",
			Instance: r.URL.Path,
		})
		return
	}

	s.mu.RLock()
	store := s.sessionStore
	s.mu.RUnlock()
	if store == nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Not Found",
			Status:   http.StatusNotFound,
			Detail:   "Session not found",
			Instance: r.URL.Path,
		})
		return
	}
	sess, err := store.GetSession(sessionID)
	if err != nil || sess == nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Not Found",
			Status:   http.StatusNotFound,
			Detail:   "Session not found",
			Instance: r.URL.Path,
		})
		return
	}
	s.writeJSON(w, http.StatusOK, SessionInfo{
		ID:        sess.ID,
		UserID:    sess.UserID,
		CreatedAt: sess.CreatedAt,
		ExpiresAt: sess.ExpiresAt,
		IPAddress: sess.IPAddress,
		UserAgent: sess.UserAgent,
	})
}

// handleTerminateSession handles DELETE /v1/admin/sessions/{id}
func (s *Server) handleTerminateSession(w http.ResponseWriter, r *http.Request) {
	sessionID := r.PathValue("id")
	if sessionID == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Session ID is required",
			Instance: r.URL.Path,
		})
		return
	}

	s.mu.RLock()
	store := s.sessionStore
	s.mu.RUnlock()
	if store != nil {
		if err := store.TerminateSession(sessionID); err != nil {
			log.Printf("SESSION_TERMINATE_ERROR | session_id=%s err=%v", sessionID, err)
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// SECURITY ENDPOINTS

// AuditLogEntry represents an audit log entry.
type AuditLogEntry struct {
	Timestamp time.Time `json:"timestamp"`
	UserID    string    `json:"user_id"`
	Action    string    `json:"action"`
	Resource  string    `json:"resource"`
	Status    string    `json:"status"`
	IPAddress string    `json:"ip_address"`
	Details   string    `json:"details,omitempty"`
}

// ComplianceControl is one control's verdict inside ComplianceStatus.
//
// Detail is the load-bearing field. A bare "non-compliant" with no reason is
// what let the previous version of this endpoint drift into asserting a pass:
// nobody could tell which controls had been checked and which had been
// assumed. Every Detail here names the specific state that produced Enforced.
type ComplianceControl struct {
	// ID is the NIST SP 800-53 control identifier this check maps to.
	ID string `json:"id"`

	// Name is the stable machine name; it is what appears in Capabilities
	// (when enforced) or Issues (when not).
	Name string `json:"name"`

	// Enforced is true only when the server can demonstrate the control from
	// its own observable state. "Almost certainly configured" is false.
	Enforced bool `json:"enforced"`

	// Detail is the evidence, in either direction.
	Detail string `json:"detail"`
}

// ComplianceStatus represents compliance status.
//
// Every field is computed from server state at request time. This response is
// shown to federal evaluators, so a control the server cannot prove reports
// false and names itself rather than being advertised on faith.
type ComplianceStatus struct {
	// Level is the impact level the enforced controls actually substantiate,
	// NOT the level this deployment is aiming at — see TargetLevel. The prior
	// version returned the literal "IL5" regardless of any check.
	Level       string `json:"level"`
	TargetLevel string `json:"target_level"`

	Compliant bool `json:"compliant"`

	// CheckedAt is when this assessment ran. It is the only timestamp in this
	// struct that is legitimately time.Now().
	CheckedAt time.Time `json:"checked_at"`

	// LastAuditRecord is the mtime of the audit log: the last moment an audit
	// record was actually written. The key is omitted when no audit log is
	// readable. It is deliberately NOT an accreditation-audit date — this
	// system holds no such record, and the prior version filling this field
	// with time.Now() reported a fresh audit that had never happened.
	LastAuditRecord *time.Time `json:"last_audit,omitempty"`

	Controls []ComplianceControl `json:"controls"`

	// Issues carries one "name: detail" line per unenforced control.
	Issues []string `json:"issues,omitempty"`

	// Capabilities carries the name of every enforced control.
	Capabilities []string `json:"capabilities"`
}

// ContentClassificationRequest represents a content classification request.
type ContentClassificationRequest struct {
	Content string `json:"content"`
}

// ContentClassificationResponse represents a content classification response.
type ContentClassificationResponse struct {
	Classification string  `json:"classification"`
	Confidence     float64 `json:"confidence"`
	Reason         string  `json:"reason"`
}

// LockoutStatus represents lockout status.
type LockoutStatus struct {
	Username       string    `json:"username"`
	Locked         bool      `json:"locked"`
	FailedAttempts int       `json:"failed_attempts"`
	LockedUntil    time.Time `json:"locked_until"`
}

// PkiStatus represents PKI status.
type PkiStatus struct {
	Enabled   bool      `json:"enabled"`
	CertValid bool      `json:"cert_valid"`
	ExpiresAt time.Time `json:"expires_at"`
	Issuer    string    `json:"issuer,omitempty"`
	// TLSVersion is the version negotiated on the connection this request
	// arrived on -- an observation, not a policy. It is "none (plaintext
	// HTTP)" when the request did not arrive over TLS. It is deliberately
	// NOT the configured floor: reporting a floor here is how this field
	// came to claim TLS 1.3 on a server whose every constant is 1.2.
	TLSVersion string `json:"tls_version"`
	// TLSMinVersion is the configured floor -- the lowest version this
	// build will negotiate. Published separately from TLSVersion because
	// they answer different questions, and conflating them is the defect
	// this struct previously shipped.
	TLSMinVersion string `json:"tls_min_version"`
	CertExpiry    string `json:"cert_expiry,omitempty"`
}

// observedTLSVersion reports the TLS version actually negotiated for r.
//
// It never reports a configured or aspirational value. If the request did
// not arrive over TLS there is no negotiated version to report and this says
// so plainly, because a cheerful literal here would be the product asserting
// a security property it did not observe. Compare checkTransportEncryption,
// which answers SC-8 from the same source.
func observedTLSVersion(r *http.Request) string {
	if r == nil || r.TLS == nil {
		return "none (plaintext HTTP)"
	}
	return tls.VersionName(r.TLS.Version)
}

// configuredTLSFloor reports the minimum TLS version this build will
// negotiate, derived from the single constant that governs it rather than
// from a string literal, so it cannot drift away from the code.
func configuredTLSFloor() string {
	return tls.VersionName(security.MinTLSVersion)
}

// handleQueryAuditLog handles GET /v1/admin/security/audit
// Supports query params: start, end (RFC3339), limit (default 100), event_type.
func (s *Server) handleQueryAuditLog(w http.ResponseWriter, r *http.Request) {
	logger := security.GlobalAuditLogger()
	if logger == nil || logger.Path() == "" {
		s.writeJSON(w, http.StatusOK, []AuditLogEntry{})
		return
	}

	// Parse query parameters.
	end := time.Now()
	start := end.Add(-24 * time.Hour)
	limit := 100

	if v := r.URL.Query().Get("start"); v != "" {
		if t, err := time.Parse(time.RFC3339, v); err == nil {
			start = t
		}
	}
	if v := r.URL.Query().Get("end"); v != "" {
		if t, err := time.Parse(time.RFC3339, v); err == nil {
			end = t
		}
	}
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			limit = n
		}
	}
	// Cap limit to prevent DoS via unbounded audit log queries.
	if limit > 10000 {
		limit = 10000
	}
	eventTypeFilter := r.URL.Query().Get("event_type")

	// P1-31: NewReviewer now reports a missing home rather than reviewing a
	// file in the working directory. logger.Path() is non-empty here (checked
	// at the top), so this branch is unreachable today -- handled rather than
	// ignored so it stays that way.
	reviewer, rerr := audit.NewReviewer(logger.Path(), nil)
	if rerr != nil {
		s.writeErrorFrom(w, http.StatusInternalServerError, "audit review unavailable", rerr)
		return
	}
	events, err := reviewer.QueryEntries(start, end, limit)
	if err != nil {
		s.writeJSON(w, http.StatusOK, []AuditLogEntry{})
		return
	}

	result := make([]AuditLogEntry, 0, len(events))
	for _, ev := range events {
		if eventTypeFilter != "" && ev.EventType != eventTypeFilter {
			continue
		}
		status := "success"
		if !ev.Success {
			status = "failure"
		}
		entry := AuditLogEntry{
			Timestamp: ev.Timestamp,
			// P0-31: the record's own user column, which is where the
			// authenticated principal has been written since P0-30. This read
			// ev.Metadata["user_id"] and fell through to the session id,
			// because the Reviewer had no user field to offer and its parser
			// was putting the user in Tier. A reviewer asking "who did this"
			// got a session id, or nothing.
			UserID:    ev.UserID,
			Action:    ev.EventType,
			Resource:  ev.Tier,
			Status:    status,
			IPAddress: ev.Metadata["ip_address"],
			Details:   ev.Error,
		}
		// Records written before the user column existed carry no identity of
		// their own. Metadata, then the session, are what is left; a session id
		// is a weaker answer than a user id but it is still an answer, and it
		// is what this endpoint has always returned for them.
		if entry.UserID == "" {
			entry.UserID = ev.Metadata["user_id"]
		}
		if entry.UserID == "" {
			entry.UserID = ev.SessionID
		}
		result = append(result, entry)
	}
	s.writeJSON(w, http.StatusOK, result)
}

// handleGetComplianceStatus handles GET /v1/admin/security/compliance
//
// Every control below is answered from state observable at request time. The
// prior version returned Level "IL5" as a literal, set auditEnabled = true
// without checking anything, filled LastAudit with time.Now(), derived RBAC
// from jwtService != nil, and appended "data-classification",
// "lockout-protection" and "secure-headers" unconditionally. On this binary —
// which serves plaintext HTTP, loads no encryption key, installs no session
// manager, and contains no HTTP-layer RBAC engine — that combination reported
// a pass. An endpoint that federal evaluators read cannot work that way.
func (s *Server) handleGetComplianceStatus(w http.ResponseWriter, r *http.Request) {
	s.writeJSON(w, http.StatusOK, s.assessCompliance(w, r))
}

// assessCompliance runs every control check and folds the results into an
// overall verdict. It takes the ResponseWriter because two controls are proven
// by the request/response pair itself rather than by a field on Server.
func (s *Server) assessCompliance(w http.ResponseWriter, r *http.Request) ComplianceStatus {
	s.mu.RLock()
	jwtPresent := s.jwtService != nil
	sessionManager := s.sessionManager
	sessionStorePresent := s.sessionStore != nil
	rateLimiter := s.rateLimiter
	spillage := s.spillageManager
	s.mu.RUnlock()

	controls := []ComplianceControl{
		checkAuditLogging(),
		checkTransportEncryption(r),
		checkEncryptionAtRest(),
		checkSessionTimeout(sessionManager, sessionStorePresent),
		s.checkMFA(),
		checkRBAC(jwtPresent),
		checkAuthentication(jwtPresent),
		checkRateLimiting(rateLimiter),
		checkDataClassification(spillage),
		s.checkLockout(),
		checkSecureHeaders(w),
	}

	issues := make([]string, 0, len(controls))
	capabilities := make([]string, 0, len(controls))
	for _, c := range controls {
		if c.Enforced {
			capabilities = append(capabilities, c.Name)
			continue
		}
		issues = append(issues, c.Name+": "+c.Detail)
	}

	compliant := len(issues) == 0

	// The level reported is the one the evidence supports. Announcing "IL5"
	// beside a list of unenforced controls is the specific failure this
	// endpoint used to commit, and it is worse than announcing nothing.
	level := "UNACCREDITED"
	if compliant {
		level = "IL5"
	}

	return ComplianceStatus{
		Level:           level,
		TargetLevel:     "IL5",
		Compliant:       compliant,
		CheckedAt:       time.Now(),
		LastAuditRecord: lastAuditRecordTime(),
		Controls:        controls,
		Issues:          issues,
		Capabilities:    capabilities,
	}
}

// checkAuditLogging answers AU-2/AU-9 from the logger's own health surface.
// The prior version assigned auditEnabled = true on the reasoning that the
// audit package was imported — which is true of a logger whose writes are all
// failing, and of one whose hash chain has been tampered with.
func checkAuditLogging() ComplianceControl {
	c := ComplianceControl{ID: "AU-2", Name: "audit-logging"}

	logger := security.GlobalAuditLogger()
	switch {
	case logger == nil:
		c.Detail = "no global audit logger is installed"
	case !security.GlobalAuditLoggerHealthy():
		c.Detail = fmt.Sprintf("audit logger failed to initialize: %v", security.GlobalAuditLoggerError())
	case !logger.IsEnabled():
		c.Detail = "audit logger is installed but disabled"
	case logger.Path() == "":
		c.Detail = "audit logger has no log path, so no events are persisted"
	case logger.IsCircuitBreakerOpen():
		c.Detail = fmt.Sprintf("audit circuit breaker is open after %d write failures; events are being dropped", logger.GetFailureCount())
	case logger.HasAuditFailed():
		c.Detail = fmt.Sprintf("most recent audit write failed: %v", logger.GetLastFailure())
	default:
		// Chain verification is the difference between "we are writing a file"
		// and "the record is intact" — AU-9 turns on the latter.
		if err := logger.VerifyIntegrity(); err != nil {
			c.Detail = fmt.Sprintf("audit hash chain does not verify: %v", err)
			break
		}
		c.Enforced = true
		// AU-9 (P0-39): say what share of the file the verdict covers.
		//
		// "audit hash chain verifies at <path>" is true and, on its own,
		// misleading: on the real log it describes 189 records out of 31,627.
		// This is the operator-facing compliance endpoint, so it is exactly the
		// place where an unqualified pass gets copied into a compliance
		// artifact. A failed measurement is reported rather than swallowed --
		// a detail line that silently drops the qualifier is the original
		// defect.
		c.Detail = "audit hash chain verifies at " + logger.Path()
		if protector := security.GlobalAuditProtector(); protector != nil {
			cov, cerr := protector.MeasureAuditCoverage(logger.Path())
			switch {
			case cerr != nil:
				c.Detail += fmt.Sprintf("; integrity coverage could not be measured: %v", cerr)
			default:
				c.Detail += fmt.Sprintf("; %d of %d record(s) (%.1f%%) carry an integrity marker, %d (%.1f%%) carry none",
					cov.ChainLinked+cov.LegacySigned, cov.Total, cov.MarkedPercent(),
					cov.Unsigned, cov.UnsignedPercent())
				if cov.Untrusted > 0 {
					c.Detail += fmt.Sprintf("; %d record(s) verify under a published key and are excluded as untrusted", cov.Untrusted)
				}
			}
		}
	}
	return c
}

// checkTransportEncryption answers SC-8 from the connection this request
// arrived on. Inspecting the request beats inspecting configuration: it
// reports what actually happened on the wire for this hop.
func checkTransportEncryption(r *http.Request) ComplianceControl {
	c := ComplianceControl{ID: "SC-8", Name: "transport-encryption"}
	if r == nil || r.TLS == nil {
		// Expected on a default deployment rather than a misconfiguration:
		// Server.Start binds plaintext unless RIGRUN_TLS (or an explicit
		// RIGRUN_TLS_CERT/RIGRUN_TLS_KEY pair) is configured. See tls.go for
		// why the default is plaintext rather than a self-signed certificate.
		c.Detail = "this request arrived over plaintext HTTP; the listener is not serving TLS (set RIGRUN_TLS=1, or RIGRUN_TLS_CERT and RIGRUN_TLS_KEY)"
		return c
	}
	c.Enforced = true
	c.Detail = fmt.Sprintf("request negotiated %s with cipher suite %s",
		tls.VersionName(r.TLS.Version), tls.CipherSuiteName(r.TLS.CipherSuite))
	return c
}

// checkEncryptionAtRest answers SC-28.
func checkEncryptionAtRest() ComplianceControl {
	c := ComplianceControl{ID: "SC-28", Name: "encryption-at-rest"}
	em := security.GlobalEncryptionManager()
	switch {
	case em == nil:
		c.Detail = "no global encryption manager is installed"
	case !security.GlobalEncryptionManagerHealthy():
		c.Detail = fmt.Sprintf("encryption manager failed to initialize: %v", security.GlobalEncryptionManagerError())
	case !em.IsInitialized():
		// GlobalEncryptionManager lazily constructs a manager whether or not a
		// key exists, so non-nil proves nothing and must not be the test.
		// IsInitialized reports whether a cipher was actually loaded, which is
		// the only thing that separates encrypted bytes from plaintext ones.
		c.Detail = "encryption manager holds no cipher: no key has been loaded, so data at rest is stored in the clear"
	default:
		c.Enforced = true
		c.Detail = "cipher initialized from the configured keystore"
	}
	return c
}

// checkSessionTimeout answers AC-12.
func checkSessionTimeout(sm *security.SessionManager, sessionStorePresent bool) ComplianceControl {
	c := ComplianceControl{ID: "AC-12", Name: "session-timeout"}
	switch {
	case sm == nil:
		// SetSessionManager is the only installer and no startup path calls
		// it, so SessionTimeoutMiddleware never enters the chain. The prior
		// version tested sessionStore instead and treated that as AC-12: a
		// store persists sessions, it does not expire idle ones, so that
		// substitution reported a timeout that could not occur.
		c.Detail = "no session manager is installed, so idle sessions are never terminated"
		if sessionStorePresent {
			c.Detail += " (a session store is present, but it persists sessions rather than expiring them)"
		}
	case !sm.IsEnabled():
		c.Detail = "session manager is installed but disabled"
	default:
		c.Enforced = true
		c.Detail = fmt.Sprintf("idle sessions terminate after %s", sm.GetTimeout())
	}
	return c
}

// checkMFA answers IA-2(1).
func (s *Server) checkMFA() ComplianceControl {
	c := ComplianceControl{ID: "IA-2(1)", Name: "multi-factor-authentication"}
	if !s.routeRegistered(http.MethodPost, "/api/v1/auth/mfa/enroll") {
		c.Detail = "no MFA enrollment route is registered; the auth service is not mounted on this server"
		return c
	}
	// The route exists, but the MFA service behind it is an optional
	// constructor argument that cmd/serve passes as nil, in which case every
	// MFA handler refuses. Nothing exported lets this package distinguish a
	// wired service from a nil one, so MFA stays unproven instead of claimed.
	c.Detail = "MFA routes are registered, but no MFA service is observable behind them; enrollment refuses when none is wired"
	return c
}

// checkRBAC answers AC-3, and always answers no.
//
// No HTTP route in this binary consults an RBAC engine. security.RBACManager
// exists, but its only callers are in internal/cli. Admin routes gate on
// RequireScope("admin"), which compares a static scope list carried on the
// JWT — that is authentication metadata, not role-based authorization, and it
// has no roles, no permissions, and no assignment model behind it. The prior
// version derived this control from jwtService != nil and then advertised a
// "role-based-access-control" capability on that basis.
func checkRBAC(jwtPresent bool) ComplianceControl {
	c := ComplianceControl{ID: "AC-3", Name: "role-based-access-control"}
	c.Detail = "no HTTP route consults an RBAC engine; authorization is a static scope-claim comparison"
	if !jwtPresent {
		c.Detail = "no HTTP route consults an RBAC engine, and no JWT service is configured, so no authorization check runs at all"
	}
	return c
}

// checkAuthentication answers IA-2. Kept separate from AC-3 because a verified
// identity and an authorization decision are different controls, and folding
// them together is how the prior version came to call JWT "RBAC".
func checkAuthentication(jwtPresent bool) ComplianceControl {
	c := ComplianceControl{ID: "IA-2", Name: "jwt-authentication"}
	if !jwtPresent {
		c.Detail = "no JWT service is configured; requests carry no verified identity"
		return c
	}
	c.Enforced = true
	c.Detail = "JWT service configured; scope claims are verified per route"
	return c
}

// checkRateLimiting answers SC-5.
func checkRateLimiting(rl *RateLimiter) ComplianceControl {
	c := ComplianceControl{ID: "SC-5", Name: "rate-limiting"}
	if rl == nil {
		// The limiter is constructed inside Start(), so nil here means the
		// middleware chain was never assembled and requests are unthrottled.
		c.Detail = "no rate limiter is installed; requests are unthrottled"
		return c
	}
	c.Enforced = true
	c.Detail = "rate limit middleware is active"
	return c
}

// checkDataClassification answers RA-2.
func checkDataClassification(sp *security.SpillageManager) ComplianceControl {
	c := ComplianceControl{ID: "RA-2", Name: "data-classification"}
	if sp == nil {
		c.Detail = "no spillage manager is installed; content is not scanned for classification markings"
		return c
	}
	c.Enforced = true
	c.Detail = "spillage manager installed; content is scanned for classification markings"
	return c
}

// checkLockout answers AC-7.
func (s *Server) checkLockout() ComplianceControl {
	c := ComplianceControl{ID: "AC-7", Name: "lockout-protection"}
	// Lockout is enforced inside the auth service's login handler, which
	// consults security.GlobalLockoutManager on every attempt. That global is
	// lazily constructed and therefore never nil, so asking it whether it
	// exists proves nothing — what matters is whether the login route that
	// reaches the check is actually mounted.
	if !s.routeRegistered(http.MethodPost, "/api/v1/auth/login") {
		c.Detail = "no login route is registered, so the failed-attempt lockout check is never reached"
		return c
	}
	c.Enforced = true
	c.Detail = "login route registered; failed attempts are recorded against the lockout manager"
	return c
}

// checkSecureHeaders answers SC-18.
func checkSecureHeaders(w http.ResponseWriter) ComplianceControl {
	c := ComplianceControl{ID: "SC-18", Name: "secure-headers"}
	if w == nil {
		c.Detail = "no response writer available to inspect"
		return c
	}
	// SecurityHeadersMiddleware sets these on the ResponseWriter before
	// calling downstream, so finding them here is proof the middleware ran for
	// this very request — stronger evidence than checking that the chain was
	// built somewhere, since a handler reached by another route would not have
	// them.
	var missing []string
	for _, h := range []string{"X-Content-Type-Options", "X-Frame-Options", "Content-Security-Policy"} {
		if w.Header().Get(h) == "" {
			missing = append(missing, h)
		}
	}
	if len(missing) > 0 {
		c.Detail = "response is missing security headers: " + strings.Join(missing, ", ")
		return c
	}
	c.Enforced = true
	c.Detail = "security headers are present on this response"
	return c
}

// lastAuditRecordTime reports when an audit record was last written, taken
// from the audit log's mtime. Nil when no audit log is readable, in which case
// the field is omitted from the response — an absent timestamp is honest,
// whereas the time.Now() this replaces claimed a just-completed audit.
func lastAuditRecordTime() *time.Time {
	logger := security.GlobalAuditLogger()
	if logger == nil || logger.Path() == "" {
		return nil
	}
	info, err := os.Stat(logger.Path())
	if err != nil {
		return nil
	}
	t := info.ModTime()
	return &t
}

// routeRegistered reports whether a handler is mounted for method+path.
//
// Services such as authapi register themselves onto the mux from cmd/serve and
// keep no reference on Server, so the route table is the only evidence this
// package has that their enforcement points are reachable at all.
func (s *Server) routeRegistered(method, path string) bool {
	if s.router == nil {
		return false
	}
	probe := &http.Request{
		Method: method,
		URL:    &url.URL{Path: path},
		Host:   "localhost",
	}
	_, pattern := s.router.Handler(probe)
	return pattern != ""
}

// handleClassifyContent handles POST /v1/admin/security/classify
func (s *Server) handleClassifyContent(w http.ResponseWriter, r *http.Request) {
	// Limit request body size to prevent DoS.
	r.Body = http.MaxBytesReader(w, r.Body, MaxRequestBodySize)

	var req ContentClassificationRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Request body must be valid JSON",
			Instance: r.URL.Path,
		})
		return
	}

	if req.Content == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Content is required",
			Instance: r.URL.Path,
		})
		return
	}

	// Parse content for classification markers
	classification, _ := security.ParseClassification(req.Content)

	// Compute confidence based on content characteristics.
	// Short text has lower confidence; longer text with clear markers gets higher.
	contentLen := len(req.Content)
	confidence := 0.5 // base confidence for keyword matching
	if contentLen > 200 {
		confidence = 0.7
	}
	if contentLen > 500 {
		confidence = 0.8
	}
	// If classification level is above unclassified, the keyword matched strongly
	if classification.Level.String() != "UNCLASSIFIED" {
		confidence += 0.15
	}
	if confidence > 0.99 {
		confidence = 0.99
	}

	s.writeJSON(w, http.StatusOK, ContentClassificationResponse{
		Classification: classification.Level.String(),
		Confidence:     confidence,
		Reason:         "Classification determined by keyword analysis",
	})
}

// handleGetLockoutStatus handles GET /v1/admin/security/lockout/{username}
func (s *Server) handleGetLockoutStatus(w http.ResponseWriter, r *http.Request) {
	username := r.PathValue("username")
	if username == "" {
		s.writeProblem(w, &ProblemDetails{
			Type:     "about:blank",
			Title:    "Invalid Request",
			Status:   http.StatusBadRequest,
			Detail:   "Username is required",
			Instance: r.URL.Path,
		})
		return
	}

	lockoutMgr := security.GlobalLockoutManager()
	locked := lockoutMgr.IsLocked(username)

	failedAttempts := 0
	if record := lockoutMgr.GetStatus(username); record != nil {
		failedAttempts = record.Count
	}

	s.writeJSON(w, http.StatusOK, LockoutStatus{
		Username:       username,
		Locked:         locked,
		FailedAttempts: failedAttempts,
	})
}

// handleGetPkiStatus handles GET /v1/admin/security/pki
func (s *Server) handleGetPkiStatus(w http.ResponseWriter, r *http.Request) {
	enabled := false
	certValid := false
	certExpiry := ""

	// Try to read TLS certificate from common locations
	certPaths := []string{
		os.Getenv("RIGRUN_TLS_CERT"),
		"/etc/rigrun/tls/server.crt",
		"/etc/ssl/certs/rigrun.crt",
	}

	for _, certPath := range certPaths {
		if certPath == "" {
			continue
		}
		certData, err := os.ReadFile(certPath)
		if err != nil {
			continue
		}

		block, _ := pem.Decode(certData)
		if block == nil {
			continue
		}

		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			continue
		}

		enabled = true
		certValid = time.Now().Before(cert.NotAfter) && time.Now().After(cert.NotBefore)
		certExpiry = cert.NotAfter.Format(time.RFC3339)
		break
	}

	resp := PkiStatus{
		Enabled:       enabled,
		CertValid:     certValid,
		TLSVersion:    observedTLSVersion(r),
		TLSMinVersion: configuredTLSFloor(),
	}
	if certExpiry != "" {
		resp.CertExpiry = certExpiry
	}

	s.writeJSON(w, http.StatusOK, resp)
}

// SYSTEM ENDPOINTS

// VersionResponse represents the version response.
type VersionResponse struct {
	Version   string `json:"version"`
	BuildDate string `json:"build_date"`
	Commit    string `json:"commit,omitempty"`
	GoVersion string `json:"go_version"`
	Platform  string `json:"platform"`
	Uptime    int64  `json:"uptime_seconds"`
}

// Update check status values. A client MUST look at status before believing
// update_available: only "ok" means the check actually ran.
const (
	updateStatusOK       = "ok"       // the check ran; update_available is meaningful
	updateStatusDisabled = "disabled" // no check was attempted (offline / turned off)
	updateStatusError    = "error"    // a check was attempted and failed
)

// UpdateCheckResponse represents the update check response.
type UpdateCheckResponse struct {
	// Status is "ok", "disabled" or "error". When it is not "ok",
	// update_available is false because nothing was learned -- NOT because
	// the running version is current.
	Status string `json:"status"`
	// Error explains a "disabled" or "error" status. Empty when status is "ok".
	Error           string `json:"error,omitempty"`
	UpdateAvailable bool   `json:"update_available"`
	LatestVersion   string `json:"latest_version,omitempty"`
	CurrentVersion  string `json:"current_version"`
	ReleaseNotes    string `json:"release_notes,omitempty"`
	DownloadURL     string `json:"download_url,omitempty"`
}

// handleVersion handles GET /v1/admin/version
func (s *Server) handleVersion(w http.ResponseWriter, r *http.Request) {
	uptime := s.stats.Uptime()

	s.writeJSON(w, http.StatusOK, VersionResponse{
		Version:   Version,
		BuildDate: BuildDate,
		Commit:    CommitSHA,
		GoVersion: runtime.Version(),
		Platform:  runtime.GOOS + "/" + runtime.GOARCH,
		Uptime:    int64(uptime.Seconds()),
	})
}

// updateCache holds the last SUCCESSFUL update check.
//
// Only successes are cached. A failed check is never stored, so a transient
// GitHub outage cannot be frozen into an hour of "you are up to date".
type updateCache struct {
	mu        sync.Mutex
	response  *UpdateCheckResponse
	fetchedAt time.Time
}

var globalUpdateCache updateCache

// handleCheckUpdates handles GET /v1/admin/updates.
//
// The single update-check implementation lives in internal/updater; this
// handler is the HTTP entry point onto it. It does NOT re-implement the
// GitHub query.
//
// Failure is reported as failure. The previous inline implementation
// "degraded gracefully" by returning update_available:false with
// latest_version set to the running version -- i.e. it reported "up to date"
// whenever the check broke. Combined with a repository slug that 404s, that
// made a permanently broken update check indistinguishable from a healthy
// one. A check that cannot run now answers 503, and a check that ran and
// failed answers 502.
func (s *Server) handleCheckUpdates(w http.ResponseWriter, r *http.Request) {
	cfg := updater.ConfigFromEnv(Version)

	if cfg.OfflineMode {
		s.writeJSON(w, http.StatusServiceUnavailable, UpdateCheckResponse{
			Status:         updateStatusDisabled,
			CurrentVersion: Version,
			Error:          "update checking is unavailable: offline mode is enabled",
		})
		return
	}
	if !cfg.Enabled {
		s.writeJSON(w, http.StatusServiceUnavailable, UpdateCheckResponse{
			Status:         updateStatusDisabled,
			CurrentVersion: Version,
			Error:          "update checking is disabled (RIGRUN_UPDATE_ENABLED)",
		})
		return
	}

	globalUpdateCache.mu.Lock()
	defer globalUpdateCache.mu.Unlock()

	if globalUpdateCache.response != nil && time.Since(globalUpdateCache.fetchedAt) < time.Hour {
		s.writeJSON(w, http.StatusOK, *globalUpdateCache.response)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	cfg.HTTPClient = &http.Client{Timeout: 10 * time.Second}
	u := updater.New(cfg)

	info, err := u.GetUpdateInfoContext(ctx)
	if err != nil {
		// FINISH.md P0-2704. The operator keeps the transport detail; the
		// client gets a stated limit. Returning err.Error() to the client put
		// a proxy diagnostic, a numbered socket refusal, the API URL and the
		// repository path into a response any caller could read.
		log.Printf("update check failed: %s", sanitizeLogValue(err.Error()))
		s.writeJSON(w, http.StatusBadGateway, UpdateCheckResponse{
			Status:         updateStatusError,
			CurrentVersion: Version,
			Error:          updateCheckFailureMessage(err),
		})
		return
	}

	resp := UpdateCheckResponse{
		Status:         updateStatusOK,
		CurrentVersion: Version,
		LatestVersion:  Version,
	}
	if info != nil {
		resp.UpdateAvailable = true
		resp.LatestVersion = info.LatestVersion
		resp.ReleaseNotes = info.Changelog
		resp.DownloadURL = info.ReleaseURL
	}

	globalUpdateCache.response = &resp
	globalUpdateCache.fetchedAt = time.Now()

	s.writeJSON(w, http.StatusOK, resp)
}

// PUBLIC VERSION ENDPOINT (Stage 3: Desktop Scaffolding)

// PublicVersionResponse represents the public version response for desktop/mobile clients.
// This differs from the admin VersionResponse by including minimum client version fields.
type PublicVersionResponse struct {
	Version           string `json:"version"`
	MinDesktopVersion string `json:"min_desktop_version"`
	MinMobileVersion  string `json:"min_mobile_version"`
	BuildDate         string `json:"build_date"`
	CommitSHA         string `json:"commit_sha"`
}

// Build-time variables set via ldflags:
//
//	go build -ldflags "-X github.com/thornveil-ai/rigrun/internal/server.BuildDate=2026-02-01T00:00:00Z
//	                    -X github.com/thornveil-ai/rigrun/internal/server.CommitSHA=abc123"
var (
	BuildDate = "dev"
	CommitSHA = "dev"
)

// handlePublicVersion handles GET /v1/version
// Returns server version and minimum compatible client versions.
// Desktop and mobile apps check this on startup to warn users if their client is too old.
func (s *Server) handlePublicVersion(w http.ResponseWriter, r *http.Request) {
	s.writeJSON(w, http.StatusOK, PublicVersionResponse{
		Version:           Version,
		MinDesktopVersion: "0.1.0",
		MinMobileVersion:  "0.1.0",
		BuildDate:         BuildDate,
		CommitSHA:         CommitSHA,
	})
}

// DESKTOP CONFIG ENDPOINT (Stage 3: Desktop Scaffolding)

// DesktopConfigFeatures represents server-side feature flags for the desktop client.
type DesktopConfigFeatures struct {
	Streaming   bool `json:"streaming"`
	CloudModels bool `json:"cloud_models"`
	FileUpload  bool `json:"file_upload"`
	Tools       bool `json:"tools"`
}

// DesktopConfigLimits represents server-side limits for the desktop client.
type DesktopConfigLimits struct {
	MaxMessageLength      int `json:"max_message_length"`
	MaxMessagesPerRequest int `json:"max_messages_per_request"`
	MaxRequestBodyBytes   int `json:"max_request_body_bytes"`
	RateLimitPerMinute    int `json:"rate_limit_per_minute"`
}

// DesktopConfigResponse represents the desktop configuration response.
type DesktopConfigResponse struct {
	Features             DesktopConfigFeatures `json:"features"`
	Limits               DesktopConfigLimits   `json:"limits"`
	Classification       string                `json:"classification"`
	ConsentRequired      bool                  `json:"consent_required"`
	ConsentBannerVersion string                `json:"consent_banner_version"`
	AuthEnabled          bool                  `json:"auth_enabled"`
}

// handleDesktopConfig handles GET /v1/desktop/config
// Returns server-side configuration relevant to the desktop client.
// This lets the backend communicate capabilities and limits without requiring a client update.
func (s *Server) handleDesktopConfig(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	cloudClient := s.cloud
	authConfig := s.auth
	s.mu.RUnlock()

	cloudEnabled := cloudClient != nil && cloudClient.IsConfigured()
	authEnabled := authConfig != nil && authConfig.Enabled

	s.writeJSON(w, http.StatusOK, DesktopConfigResponse{
		Features: DesktopConfigFeatures{
			Streaming:   true,
			CloudModels: cloudEnabled,
			FileUpload:  false, // Not yet implemented
			Tools:       true,
		},
		Limits: DesktopConfigLimits{
			MaxMessageLength:      MaxMessageContentLength,
			MaxMessagesPerRequest: MaxMessageCountHard,
			MaxRequestBodyBytes:   MaxRequestBodySize,
			RateLimitPerMinute:    s.getConfiguredRateLimit(),
		},
		Classification:       "UNCLASSIFIED",
		ConsentRequired:      consentRequired(),
		ConsentBannerVersion: cli.ConsentBannerVersion,
		AuthEnabled:          authEnabled,
	})
}

// consentRequired reports the operator's configured AC-8 posture.
//
// FINISH.md P3-194. This was the Go literal `true`, so GET /v1/desktop/config
// told every desktop client that consent was required no matter what
// `rigrun consent required|not-required` had written. Same shape as P3-166
// (GetHealth asserting Closed for a tier nothing measured) and P3-192 (a
// service-layer default defeating a gate): a value the caller is told is
// configuration, decided one layer down where the configuration cannot reach
// it. It is why 35G put the onboarding banner behind a build flag instead --
// "sourcing the banner from there would relocate the defect, not fix it".
//
// Reads the SAME field cli.CheckConsentRequired gates on (cfg.Consent.Required,
// which config.Save writes from the consent CLI), so the endpoint reports the
// condition that actually decides rather than a proxy for it -- the rule
// memory_status established in P3-22.
//
// FAILS CLOSED. An unreadable or unparseable config is not evidence that the
// operator waived AC-8, and answering an unknown with `false` would silently
// disable a control. This is deliberately the OPPOSITE direction from the
// onboarding build flag: there an unrecognised value must make NO claim,
// because showing a false U.S. Government banner to a civilian user is itself
// the harm. Here the claim is machine-readable posture, so the safe unknown is
// the strict one.
//
// config.Load re-reads ~/.rigrun/config.toml on each call rather than caching:
// the consent CLI can flip this while the server runs, and this endpoint is
// polled at desktop start-up, not on a hot path.
func consentRequired() bool {
	cfg, err := config.Load()
	if err != nil || cfg == nil {
		return true
	}
	return cfg.Consent.Required
}

// getConfiguredRateLimit returns the actual configured rate limit per minute.
func (s *Server) getConfiguredRateLimit() int {
	s.mu.RLock()
	rl := s.rateLimiter
	s.mu.RUnlock()
	if rl != nil {
		return rl.limit
	}
	return 500 // default from DefaultRateLimiter()
}

// handleConfigureCloudKey handles POST /v1/config/cloud-key
// Accepts an OpenRouter API key and hot-configures the cloud client at runtime.
func (s *Server) handleConfigureCloudKey(w http.ResponseWriter, r *http.Request) {
	var req struct {
		APIKey string `json:"api_key"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		s.writeProblem(w, ProblemValidationInvalidBody(err))
		return
	}

	key := strings.TrimSpace(req.APIKey)

	// P0-85 / SC-7: verifying a key is an outbound call to OpenRouter, and this
	// handler made it with no posture check at all -- so an air-gapped install
	// reached the internet from the settings panel while the card beside it
	// promised nothing leaves the machine. Clearing the key is still allowed:
	// that direction reduces egress.
	if key != "" && (s.paranoidMode.Load() || offline.IsOfflineMode()) {
		log.Printf("CLOUD_KEY_BLOCKED | reason=%s user=%s", routingReasonParanoidMode, getCurrentUserID(r))
		s.writeProblem(w, &ProblemDetails{
			Type:   "urn:rigrun:error:config:offline",
			Title:  "Air-Gapped Mode Is On",
			Status: http.StatusForbidden,
			Detail: "A cloud API key cannot be verified while air-gapped mode is on: " +
				"verification is an outbound request to OpenRouter (NIST SC-7). " +
				"Turn air-gapped mode off in Settings -> Routing first.",
			Instance: r.URL.Path,
		})
		return
	}

	if key == "" {
		// Clear cloud client
		s.mu.Lock()
		s.cloud = nil
		s.mu.Unlock()
		s.refreshCloudProbe()
		s.writeJSON(w, http.StatusOK, map[string]interface{}{
			"configured": false,
			"message":    "Cloud routing disabled",
		})
		log.Println("Cloud routing disabled via runtime configuration")
		log.Printf("AUDIT | action=cloud_key.clear user=%s result=success", getCurrentUserID(r))
		return
	}

	// Create and verify new cloud client
	cloudClient := cloud.NewOpenRouterClient(key)
	testCtx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()

	_, err := cloudClient.ListModels(testCtx)
	if err != nil {
		log.Printf("CLOUD_KEY_VERIFY_FAILED | user=%s error=%v", getCurrentUserID(r), err)
		s.writeJSON(w, http.StatusBadRequest, map[string]interface{}{
			"configured": false,
			"error":      "API key verification failed. Check server logs for details.",
		})
		return
	}

	// Hot-swap the cloud client
	s.mu.Lock()
	s.cloud = cloudClient
	s.mu.Unlock()
	s.refreshCloudProbe()

	log.Println("OpenRouter cloud client configured via runtime API")
	log.Printf("AUDIT | action=cloud_key.configure user=%s result=success", getCurrentUserID(r))
	s.writeJSON(w, http.StatusOK, map[string]interface{}{
		"configured": true,
		"message":    "Cloud routing enabled",
	})
}
