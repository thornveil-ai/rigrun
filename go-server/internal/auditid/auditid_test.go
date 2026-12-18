// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auditid

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/auth"
	"github.com/thornveil-ai/rigrun/internal/httputil"
	"github.com/thornveil-ai/rigrun/internal/security"
)

func claimsCtx(subject string) context.Context {
	claims := &auth.RigRunClaims{Role: "user"}
	claims.Subject = subject
	return httputil.WithClaims(context.Background(), claims)
}

func TestFromContextPrefersTheStampedIdentity(t *testing.T) {
	ctx := WithUser(context.Background(), "user-alpha")
	if got := FromContext(ctx); got != "user-alpha" {
		t.Errorf("FromContext = %q, want %q", got, "user-alpha")
	}
}

func TestFromContextFallsBackToJWTClaims(t *testing.T) {
	if got := FromContext(claimsCtx("user-beta")); got != "user-beta" {
		t.Errorf("FromContext = %q, want %q", got, "user-beta")
	}
}

// A context with nothing on it must produce the defect marker, not a guess.
// "anonymous" is the specific wrong answer available here: httputil.GetUserID
// returns it for exactly this case, and writing it into an audit record would
// state that somebody made an unauthenticated request when what actually
// happened is that the caller failed to pass the identity through.
func TestFromContextIsUnknownWhenNothingIsKnown(t *testing.T) {
	got := FromContext(context.Background())
	if got != Unknown {
		t.Errorf("FromContext on a bare context = %q, want %q", got, Unknown)
	}
	for _, guess := range []string{"", "anonymous", "user", "local-owner", "dev", System} {
		if got == guess {
			t.Errorf("an unresolvable identity resolved to the plausible default %q", guess)
		}
	}
}

// A credential must not be able to launder its actions into the system actor
// by naming itself after one of the reserved identities.
func TestAReservedIdentityCannotBeClaimedByACredential(t *testing.T) {
	for _, reserved := range []string{System, Anonymous, Unknown} {
		if got := FromContext(claimsCtx(reserved)); got != Unknown {
			t.Errorf("a credential with subject %q resolved to %q; a reserved identity must be rejected, not honoured", reserved, got)
		}
		if got := FromContext(WithUser(context.Background(), reserved)); got != Unknown {
			t.Errorf("WithUser(%q) resolved to %q, want %q", reserved, got, Unknown)
		}
	}
}

func TestAnEmptySubjectIsUnknownRatherThanBlank(t *testing.T) {
	if got := FromContext(claimsCtx("   ")); got != Unknown {
		t.Errorf("a whitespace subject resolved to %q, want %q", got, Unknown)
	}
}

// "No user" and "we do not know the user" must be different facts on disk.
func TestTheThreeNonUserIdentitiesAreDistinct(t *testing.T) {
	if System == Anonymous || System == Unknown || Anonymous == Unknown {
		t.Fatalf("System=%q Anonymous=%q Unknown=%q must all differ", System, Anonymous, Unknown)
	}
	for _, id := range []string{System, Anonymous, Unknown} {
		if !Reserved(id) {
			t.Errorf("Reserved(%q) = false", id)
		}
		// A JWT subject in this product is a UUID or an API key owner ID.
		// Nothing on that path produces a value wrapped in hyphens, which is
		// what makes these unusable as a real identity.
		if !strings.HasPrefix(id, "-") || !strings.HasSuffix(id, "-") {
			t.Errorf("reserved identity %q is shaped like a real subject", id)
		}
	}
	if Reserved("local-owner") {
		t.Error("Reserved must not swallow real subjects")
	}
}

// LogEvent has to put the context's identity in the user column of the record
// that actually lands on disk, not merely on the struct.
func TestLogEventWritesTheContextIdentityToTheRecord(t *testing.T) {
	logPath := filepath.Join(t.TempDir(), "audit.log")
	logger, err := security.NewAuditLogger(logPath)
	if err != nil {
		t.Fatalf("NewAuditLogger: %v", err)
	}
	previous := security.GlobalAuditLogger()
	security.SetGlobalAuditLogger(logger)
	t.Cleanup(func() {
		security.SetGlobalAuditLogger(previous)
		logger.Close()
	})

	cases := []struct {
		name string
		emit func() error
		want string
	}{
		{"authenticated", func() error {
			return LogEvent(WithUser(context.Background(), "user-gamma"), "sess", "probe.authenticated", nil)
		}, "user-gamma"},
		{"system", func() error {
			return LogSystemEvent("sess", "probe.system", nil)
		}, System},
		{"anonymous", func() error {
			return LogEvent(WithAnonymous(context.Background()), "sess", "probe.anonymous", nil)
		}, Anonymous},
		{"unattributed", func() error {
			return LogEvent(context.Background(), "sess", "probe.unattributed", nil)
		}, Unknown},
	}
	for _, tc := range cases {
		if err := tc.emit(); err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
	}
	if err := logger.Sync(); err != nil {
		t.Fatalf("Sync: %v", err)
	}

	raw, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatalf("reading %s: %v", logPath, err)
	}
	got := map[string]string{}
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.Contains(line, "probe.") {
			continue
		}
		event, err := security.ParseAuditLogLine(line)
		if err != nil {
			t.Fatalf("record does not parse: %v\nrecord: %s", err, line)
		}
		got[event.EventType] = event.UserID
	}
	for _, tc := range cases {
		eventType := "probe." + tc.name
		if _, ok := got[eventType]; !ok {
			t.Errorf("%s produced no record in %s", eventType, logPath)
			continue
		}
		if got[eventType] != tc.want {
			t.Errorf("%s landed with user %q, want %q", eventType, got[eventType], tc.want)
		}
	}
}

// TestSetCurrentUserIDHasNoConcurrentCallers encodes the decision this item
// turned on.
//
// security.AuditLogger.SetCurrentUserID stores the identity on the logger,
// which is one object shared by the whole process, and Log() back-fills any
// blank UserID from it. In a single-user process (the TUI, the CLI) that is
// exactly right. In a process serving several people at once it silently
// attributes one request's actions to another user, which is worse than
// recording none -- so the server must never call it.
//
// A behavioural test cannot see this: the wrong call compiles, passes, and only
// misbehaves under load, in production, in a file nobody reads until an
// investigation. So the constraint is enforced structurally instead.
func TestSetCurrentUserIDHasNoConcurrentCallers(t *testing.T) {
	root := filepath.Join("..", "..")

	// Where the setter is allowed to appear, by path relative to the module
	// root, in slash form.
	allowed := map[string]bool{
		"internal/security/audit.go":  true, // the definition
		"internal/auditid/auditid.go": true, // AttachProcessOwner, the one sanctioned call
	}

	var offenders []string
	err := filepath.Walk(root, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() {
			switch info.Name() {
			case ".git", "node_modules", "vendor", "dist", "build", "archive":
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(info.Name(), ".go") || strings.HasSuffix(info.Name(), "_test.go") {
			return nil
		}
		rel, relErr := filepath.Rel(root, path)
		if relErr != nil {
			rel = path
		}
		rel = filepath.ToSlash(rel)
		if allowed[rel] {
			return nil
		}
		body, readErr := os.ReadFile(path)
		if readErr != nil {
			return readErr
		}
		if strings.Contains(string(body), "SetCurrentUserID(") {
			offenders = append(offenders, rel)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walking the module: %v", err)
	}

	if len(offenders) > 0 {
		t.Errorf("SetCurrentUserID is called from %d file(s) outside the single-user entrypoint:\n  %s\n\n"+
			"That setter is process-wide. Anywhere that serves more than one principal at a time -- cmd/serve, internal/server -- it will attribute one request's actions to another user's audit record. Resolve the identity from the request context with auditid.FromContext instead.",
			len(offenders), strings.Join(offenders, "\n  "))
	}
}
