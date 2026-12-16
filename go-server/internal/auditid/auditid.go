// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package auditid answers one question for every audit record: who caused it.
//
// AU-3 requires an audit record to identify the individual or subject
// associated with the event. RigRun had the column and none of the data --
// security.AuditLogger.SetCurrentUserID had zero callers in the tree, so every
// record this product has ever written rendered "-" in the user position.
// Thirty-one thousand anonymous events.
//
// (That line used to read "thirty-one thousand tamper-evident, HMAC-chained,
// anonymous events", and was wrong about the same records it was counting.
// Measured on the real ~/.rigrun/audit.log, 2026-08-24: 31,627 records, of
// which 6 carry CHAIN= and 183 carry the legacy SIG=. The remaining 31,438
// carry no integrity marker at all. Chain-linked signing landed on 2026-08-23,
// so almost everything predates it. P0-39; the proportion is now reported by
// internal/security/audit_coverage.go rather than left to be counted by hand.)
//
// WHY NOT SetCurrentUserID ON THE SERVER. That setter stores the identity on
// the logger, and the logger is one process-wide object shared by every
// request. Log() then back-fills any event whose UserID is blank from it. On a
// server handling two requests at once, whichever request set it last wins,
// and the other request's record names the wrong person. That is strictly
// worse than "-": an empty column is an admission, a wrong name is evidence.
// So on the HTTP path nothing ever calls it, and every record carries an
// explicit UserID resolved from the request that caused it.
//
// The identity lives in the request context, which is the only container in Go
// whose lifetime is exactly one request. JWTAuthMiddleware stamps it at the one
// point in the program that knows how the request authenticated; everything
// downstream reads it back.
//
// The TUI is the exception and is documented at AttachProcessOwner below.
package auditid

import (
	"context"
	"log"
	"os/user"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/security"
)

// The three non-user identities.
//
// "No user" and "we do not know the user" are different facts and an auditor
// has to be able to tell them apart, so they are different strings rather than
// two spellings of blank.
//
// The leading and trailing hyphens make them unusable as a real subject: JWT
// subjects in this product are UUIDs minted by auth.UserStore, or an API key's
// owner ID, and nothing on that path can produce a value shaped like this. A
// credential that presents one anyway is treated as an impersonation attempt
// and downgraded to Unknown -- see sanitizeSubject.
const (
	// System: the event has no human actor and never did. Startup, shutdown,
	// log rotation, scheduled sweeps. A record naming System is complete.
	System = "-system-"

	// Anonymous: the request genuinely carried no credential because the route
	// does not require one -- a public share link. The absence is a property of
	// the route, not a failure to look.
	Anonymous = "-anonymous-"

	// Unknown: an identity was expected here and could not be determined. This
	// is a defect marker. It is emitted with a log line naming the call site,
	// because the alternative -- picking a plausible default -- produces a log
	// that is confidently wrong, and a confidently wrong audit log is worse
	// than an obviously incomplete one.
	Unknown = "-unknown-"
)

// Reserved reports whether id is one of the non-user identities.
//
// httputil.Unauthenticated is included even though it is minted by a different
// package: it is that package's answer to the same question this one answers
// with Anonymous, and a value that means "nobody was here" must never reach the
// user column as a name. Without this entry, sanitizeSubject would accept it as
// an ordinary subject and every record it touched would claim an identity that
// does not exist.
func Reserved(id string) bool {
	switch id {
	case System, Anonymous, Unknown, httputil.Unauthenticated:
		return true
	}
	return false
}

// contextKey is private so nothing outside this package can plant an identity
// without going through the constructors below.
type contextKey int

const userContextKey contextKey = 0

// WithUser stamps an authenticated principal onto ctx.
//
// The subject is sanitised here rather than at read time so that a bad value
// is reported once, at the point of authentication, instead of once per audit
// record downstream.
func WithUser(ctx context.Context, subject string) context.Context {
	return context.WithValue(ctx, userContextKey, sanitizeSubject(subject))
}

// WithSystem stamps ctx as caused by the system itself.
func WithSystem(ctx context.Context) context.Context {
	return context.WithValue(ctx, userContextKey, System)
}

// WithAnonymous stamps ctx as an unauthenticated request on a route that does
// not require authentication. Call this only where the route is public by
// design; anywhere else the honest answer is Unknown.
func WithAnonymous(ctx context.Context) context.Context {
	return context.WithValue(ctx, userContextKey, Anonymous)
}

// FromContext returns the identity an audit record for this context must name.
//
// Never returns "". The three sources, in order:
//
//  1. an identity stamped by WithUser/WithSystem/WithAnonymous;
//  2. JWT claims on the context, for handlers reached without the stamping
//     middleware (sub-routers registered straight onto the mux, and tests that
//     inject claims directly);
//  3. Unknown, loudly.
func FromContext(ctx context.Context) string {
	if ctx != nil {
		if id, ok := ctx.Value(userContextKey).(string); ok && id != "" {
			return id
		}
		if claims := httputil.ClaimsFromContext(ctx); claims != nil {
			return sanitizeSubject(claims.Subject)
		}
	}
	warn("no identity on the context and no JWT claims to fall back to")
	return Unknown
}

// sanitizeSubject turns an authenticated subject into something safe to write
// into the user column.
func sanitizeSubject(subject string) string {
	s := strings.TrimSpace(subject)
	switch {
	case s == "":
		warn("an authenticated principal carried an empty subject")
		return Unknown
	case Reserved(s):
		// A subject spelling one of the reserved identities would let a
		// credential launder its actions into the system actor.
		warn("a credential presented the reserved audit identity " + s)
		return Unknown
	}
	return s
}

// warn reports an attribution failure with the source position that caused it.
//
// Deliberately noisy. Unknown in the user column is a bug in a caller, and the
// only way that bug gets fixed is if it says where it lives.
func warn(reason string) {
	site := "unknown site"
	if _, file, line, ok := runtime.Caller(2); ok {
		site = filepath.Base(file) + ":" + strconv.Itoa(line)
	}
	log.Printf("AU3_ATTRIBUTION_UNKNOWN | site=%s | %s | recording the audit record as %s", site, reason, Unknown)
}

// LogEvent writes an audit record attributed to whoever this context belongs
// to. It replaces the audit.LogEvent(sessionID, ...) call shape, which had no
// parameter for the user at all.
func LogEvent(ctx context.Context, sessionID, eventType string, metadata map[string]string) error {
	return logAs(FromContext(ctx), sessionID, eventType, metadata)
}

// LogUserEvent writes a record for an identity the caller already resolved --
// a handler that looked the user up itself, or a job acting on a known user's
// behalf after its request context is gone.
func LogUserEvent(userID, sessionID, eventType string, metadata map[string]string) error {
	return logAs(sanitizeSubject(userID), sessionID, eventType, metadata)
}

// LogSystemEvent writes a record for an event with no human actor.
func LogSystemEvent(sessionID, eventType string, metadata map[string]string) error {
	return logAs(System, sessionID, eventType, metadata)
}

func logAs(userID, sessionID, eventType string, metadata map[string]string) error {
	return security.AuditLog(security.AuditEvent{
		Timestamp: time.Now(),
		EventType: eventType,
		SessionID: sessionID,
		UserID:    userID,
		Success:   true,
		Metadata:  metadata,
	})
}

// AttachProcessOwner binds the whole process's audit output to the operating
// system account that started it, and is the ONLY sanctioned use of
// security.AuditLogger.SetCurrentUserID.
//
// It exists for the TUI and the CLI, which are one process serving exactly one
// human at a terminal. There the setter's process-wide scope is not a hazard,
// it is the correct model: there is no second user to cross-attribute with, and
// there is no login to read an identity from either -- the authenticated
// principal IS the OS account that launched the binary. One call covers roughly
// a hundred audit call sites reached from the TUI and the CLI, including
// everything inside internal/security that no HTTP request ever touches.
//
// MUST NOT be called from a process that serves more than one user. cmd/serve
// does not call it, and TestSetCurrentUserIDHasNoConcurrentCallers fails if
// that changes: on a server the setter silently back-fills one request's
// identity onto another request's record.
//
// Returns the identity that was attached.
func AttachProcessOwner() string {
	id := Unknown
	if u, err := user.Current(); err == nil {
		if name := strings.TrimSpace(u.Username); name != "" && !Reserved(name) {
			id = name
		}
	}
	if id == Unknown {
		// No fallback to a hostname, a config value or a constant: every one of
		// those puts a name on a record that nobody authenticated as.
		log.Printf("AU3_ATTRIBUTION_UNKNOWN | the operating system user could not be determined; this process's audit records will name %s", Unknown)
	}
	security.GlobalAuditLogger().SetCurrentUserID(id)
	return id
}
