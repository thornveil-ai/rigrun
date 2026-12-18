// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package auth

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/security"
)

// FINISH.md P0-1161 -- WHY MFA IS NOT BEING WIRED UP, MEASURED RATHER THAN
// ASSERTED.
//
// The README once listed "MFA / biometric lock: TOTP + fingerprint" as a
// shipped feature. That claim has been corrected. The question this file
// answers is the next one: is what remains a WIRE-UP of parts that exist, or a
// security-sensitive feature that has to be designed?
//
// It is the second, and the reason is not that main.go passes nil for
// mfaService. That is one line. The reason is that TWO of the breaks are in the
// DATA MODEL, and each of them turns the obvious next small fix into a product
// that is less safe than the honest 503 it replaces:
//
//	(A) ENROLMENT AND LOGIN READ DIFFERENT USER RECORDS.
//	    MFAService.ConfirmEnrollment sets MFAEnabled on a *PersistableUser in
//	    PersistableUserStore. authapi.handleLogin authenticates against
//	    *auth.UserStore and branches on *User.MFAEnabled -- a different type in
//	    a different store, which NOTHING in this product ever sets to true.
//	    Wire the service in and a user can complete enrolment, see a QR code,
//	    store ten backup codes, and then sign in with a password alone.
//	    That is a login that LOOKS protected and is not.
//
//	(B) THE MFA STORE HOLDS ONE SECRET FOR THE WHOLE SERVER.
//	    security.MFAStoreData has a single TOTPSecret and a single
//	    BackupCodeHashes list, at one path. MFAService.VerifyTOTP takes a
//	    userID and uses it only for rate limiting and audit; the secret it
//	    checks against is the one global record. So on any install with more
//	    than one account, the second person to enrol silently REPLACES the
//	    first person's second factor.
//
// (B) is proven below by running it, not by reading it. That is the test that
// decides the question: a feature whose storage schema cannot represent two
// users is not a wire-up.
//
// These tests are therefore NOT a to-do list. They are the evidence for a
// decision to stop, and each one fails the day the assumption behind it
// expires -- which is what makes stopping safe rather than merely quiet.

// newIsolatedMFAStore builds an MFAStore on a scratch path with a fixed key.
// It deliberately does NOT use DefaultMFAStore: that resolves the real home.
func newIsolatedMFAStore(t *testing.T, dir string) *security.MFAStore {
	t.Helper()
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i + 1)
	}
	return security.NewMFAStore(filepath.Join(dir, "mfa_store.enc"), key)
}

func newUserStoreWith(t *testing.T, users map[string]string) *PersistableUserStore {
	t.Helper()
	us, err := NewPersistableUserStore("")
	if err != nil {
		t.Fatalf("user store: %v", err)
	}
	now := time.Now()
	for id, email := range users {
		hash, err := HashPassword("Test!Passw0rd99")
		if err != nil {
			t.Fatalf("hash: %v", err)
		}
		us.mu.Lock()
		us.users[id] = &PersistableUser{
			ID: id, Email: email, PasswordHash: hash, Role: "user",
			CreatedAt: now, UpdatedAt: now,
		}
		us.emailIndex[email] = id
		us.mu.Unlock()
	}
	return us
}

// (B), RUN RATHER THAN READ.
//
// Two users enrol against the same server. The second enrolment replaces the
// first user's TOTP secret, and afterwards the FIRST user's account verifies
// against the SECOND user's authenticator. On a two-person install that is not
// a second factor; it is a shared one.
//
// This is the finding that makes MFA a design job. There is no arrangement of
// handler wiring that fixes it: MFAStoreData has one TOTPSecret field.
func TestTheMFASecretIsGlobalSoASecondEnrolmentReplacesTheFirst(t *testing.T) {
	dir := t.TempDir()
	store := newIsolatedMFAStore(t, dir)
	users := newUserStoreWith(t, map[string]string{
		"user_alice": "alice@example.test",
		"user_bob":   "bob@example.test",
	})
	audit, _ := newTestAuthAudit(t)
	svc := NewMFAService(store, users, audit)

	alice, err := svc.BeginEnrollment("user_alice", "alice@example.test")
	if err != nil {
		t.Fatalf("alice BeginEnrollment: %v", err)
	}
	if err := svc.ConfirmEnrollment("user_alice", generateValidTOTP(alice.Secret)); err != nil {
		t.Fatalf("alice ConfirmEnrollment: %v", err)
	}

	bob, err := svc.BeginEnrollment("user_bob", "bob@example.test")
	if err != nil {
		t.Fatalf("bob BeginEnrollment: %v", err)
	}
	if err := svc.ConfirmEnrollment("user_bob", generateValidTOTP(bob.Secret)); err != nil {
		t.Fatalf("bob ConfirmEnrollment: %v", err)
	}

	if alice.Secret == bob.Secret {
		t.Fatal("the two enrolments produced the same TOTP secret; this test cannot " +
			"distinguish replacement from sharing and must not pass")
	}

	// The stored secret is now Bob's, for everyone.
	data, err := store.Load()
	if err != nil {
		t.Fatalf("loading the MFA store: %v", err)
	}
	if data.TOTPSecret != bob.Secret {
		t.Fatalf("expected the store to hold the LAST enrolment's secret; "+
			"got something that is neither alice's nor bob's: alice=%v bob=%v",
			data.TOTPSecret == alice.Secret, data.TOTPSecret == bob.Secret)
	}

	// And the consequence, which is the point: ALICE's account now verifies
	// against BOB's authenticator, and not against her own.
	if err := svc.VerifyTOTP("user_alice", generateValidTOTP(bob.Secret)); err != nil {
		t.Errorf("expected alice's account to accept BOB's current code (the store is "+
			"global); instead it refused: %v", err)
	}
	if err := svc.VerifyTOTP("user_alice", generateValidTOTP(alice.Secret)); err == nil {
		t.Error("alice's own code still worked, so the store is not global after all -- " +
			"re-derive this finding before acting on it")
	}
}

// (A), AND THE TRIPWIRE THAT MAKES A HALF-WIRED MFA UNCREATABLE.
//
// authapi.handleLogin branches on *auth.User.MFAEnabled. Nothing in this
// product's non-test source ever sets that field to true -- enrolment sets the
// SAME-NAMED field on *PersistableUser, a different type in a different store.
//
// So MFA is currently unreachable by DATA, not by code: the login's MFA branch
// is live and correct and can never be entered.
//
// That is a stable, honest state. What is NOT safe is somebody closing half of
// it. The moment something sets *User.MFAEnabled = true, every account it
// touches becomes unable to sign in from the desktop at all -- the desktop
// posts {username, password} and nothing else (electron/main/ipc/auth.ts
// performLogin), LoginForm clears the password from state before the code is
// typed, and useAuth.submitMFA dispatches MFA_SUBMIT into a reducer whose own
// comment says "caller handles async verification" with no caller.
//
// mfaEnabledSetRE matches an assignment OR a struct-literal field that sets
// MFAEnabled to true, with any amount of gofmt column padding.
var mfaEnabledSetRE = regexp.MustCompile(`MFAEnabled\s*[:=]\s*true`)

// This test fails on that commit, and says what has to be done first.
func TestNothingSetsTheLoginPathsMFAFlag(t *testing.T) {
	root := repoGoRoot(t)
	files := goSources(t, root)

	var setters []string
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			t.Fatalf("reading %s: %v", f, err)
		}
		rel, _ := filepath.Rel(root, f)
		rel = filepath.ToSlash(rel)
		for i, line := range strings.Split(stripGoComments(string(b)), "\n") {
			trimmed := strings.TrimSpace(line)
			if !strings.Contains(trimmed, "MFAEnabled") {
				continue
			}
			// BOTH SPELLINGS, AND ANY SPACING. An assignment
			// (`u.MFAEnabled = true`) and a STRUCT LITERAL FIELD
			// (`MFAEnabled: true,`) enable the flag identically, and the
			// literal is the likelier of the two -- it is how a seeding path
			// would do it.
			//
			// This is a REGEX and not three Contains calls because both of
			// those were tried and both were wrong, and neither was found by
			// reading the code:
			//
			//   * the first version matched only `= true`, so a struct literal
			//     went straight past it;
			//   * the second added `": true"` and STILL missed the real thing,
			//     because gofmt pads literal fields into columns and the line
			//     users.go writes is `MFAEnabled:     false,` -- five spaces.
			//
			// Both were found by mutating users.go and watching this test pass.
			// A tripwire nobody has tried to trip is a claim, not an
			// instrument, and this one was a claim twice.
			//
			// `MFAEnabled == true` does NOT match: \s* cannot consume the
			// second `=`, so a comparison is not read as a set.
			if !mfaEnabledSetRE.MatchString(trimmed) {
				continue
			}
			// internal/auth/mfa.go writes PersistableUser.MFAEnabled inside
			// UpdateUser. That is the enrolment store and is not the field the
			// login path reads; it is the known, recorded half.
			if rel == "internal/auth/mfa.go" {
				continue
			}
			// internal/config has a DIFFERENT field with the same name:
			// config.SecurityConfig.MFAEnabled, an IL5 profile switch read only
			// by Config.ValidateSecurityProfile, which refuses to START when it
			// is false. No handler consults it and it never reaches a user
			// record, so it cannot make handleLogin demand a code.
			//
			// The whole package is excluded rather than the two lines, because
			// the field is declared there and every mention of it is that
			// field. This exclusion exists because the first run of this test
			// reported config/cascade.go. WAVES.md -- a newly un-blinded gate's
			// first output is a claim about the GATE -- so it was checked
			// rather than filed. (That the config flag enforces nothing is a
			// separate finding and belongs in the ledger, not here.)
			if strings.HasPrefix(rel, "internal/config/") {
				continue
			}
			setters = append(setters, rel+":"+itoa(i+1)+"  "+trimmed)
		}
	}

	if len(setters) > 0 {
		t.Errorf(`something now sets MFAEnabled = true outside internal/auth/mfa.go:
  %s

READ THIS BEFORE "FIXING" THE TEST.

authapi.handleLogin branches on *auth.User.MFAEnabled. If that field can now be
true, an account with MFA enabled CANNOT SIGN IN FROM THE DESKTOP:

  * electron/main/ipc/auth.ts performLogin posts {username, password} only --
    there is no mfa_code on the wire, ever;
  * LoginForm.tsx calls setPassword('') immediately after submitting, so the
    password is gone from state before the six-digit code is typed and a
    second login carrying the code cannot be assembled;
  * useAuth.submitMFA dispatches MFA_SUBMIT into auth-state-machine.ts, whose
    own comment says "caller handles async verification". There is no caller.
    The Verify button is inert;
  * authapi.MFARequiredResponse.mfa_token is never populated by the server and
    never read by the client, so there is no token that could carry "the
    password was already proven" between the two steps.

And the storage cannot hold two users' secrets -- see
TestTheMFASecretIsGlobalSoASecondEnrolmentReplacesTheFirst in this file.

Wire the DESKTOP first, and give MFAStoreData a user key. Making the flag
settable before either of those is done produces a login that looks protected
and is not, which is strictly worse than the honest 503 the enrol route
answers today.`, strings.Join(setters, "\n  "))
	}
}

// The other half of the same fact, stated positively so that the pair cannot
// both be deleted as "obviously true".
//
// A freshly created auth.User has MFAEnabled false, and CreateUser offers no
// way to ask for anything else. This is the LOGIN path's user type.
func TestNewLoginUsersNeverHaveMFAEnabled(t *testing.T) {
	s := NewUserStore()
	u, err := s.CreateUser("someone@example.test", "Test!Passw0rd99", "user")
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	if u.MFAEnabled {
		t.Fatal("a newly created login user has MFA enabled; the premise of P0-1161 has changed")
	}
	got, err := s.Authenticate("someone@example.test", "Test!Passw0rd99")
	if err != nil {
		t.Fatalf("Authenticate: %v", err)
	}
	if got.MFAEnabled {
		t.Fatal("the authenticated login user has MFA enabled; handleLogin would now demand " +
			"a code the desktop has no way to send")
	}
}

// itoa without importing strconv for one call site.
func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b []byte
	for n > 0 {
		b = append([]byte{byte('0' + n%10)}, b...)
		n /= 10
	}
	return string(b)
}
