// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// profileguard.go - P0-66: a process may only touch the PRODUCTION profile it
// was told to touch.
//
// The word PRODUCTION is load-bearing and was added deliberately (FINISH.md
// P0-69, decided by the owner rather than assumed by an agent). The pin below
// permits a process to re-resolve the data dir at any number of DIFFERENT
// scratch roots and refuses only when at least one of the two roots involved
// is a production profile. See pinProfileRoot for the scope, the reason, and
// the stricter rule that was considered and not taken.
//
// THE EVENTS THIS EXISTS FOR. Three separate mechanisms let a redirected run
// reach the real ~/.rigrun in a single session, and each was fixed at a
// different layer:
//
//	P0-35  the audit-log writer. A dev binary smoke-tested from a shell
//	       appended three chain-linked SERVER_STARTUP records to the real
//	       audit.log, signed with an HMAC key printed in a public test file.
//	       Fixed in internal/security/audit_writeguard.go -- for the audit log
//	       only.
//	P5-26  the RIGRUN_DATA_DIR resolver. cmd/serve read the variable; the
//	       stores did not. A verify launch with the data dir redirected still
//	       opened feedback.db in the real profile, so two servers shared one
//	       file. Fixed by routing ~20 stores through DataDir -- for the stores
//	       that were converted.
//	P0-61  the browser HTTP client. The dev UI hardcoded localhost:8787 with
//	       absolute URLs, so a dev browser pointed at a scratch backend still
//	       posted a conversation into the live server. Fixed in rigrun-desktop
//	       by removing the browser's default backend address.
//
// Three fixes, three layers, one sentence violated by all three. This file
// asserts that sentence once, at the place the profile is opened.
//
// WHAT IT COVERS, AND WHAT IT DOES NOT. Stated here rather than in a commit
// message, because a guard advertised as covering three cases while covering
// two is the same defect class it exists to remove:
//
//	P0-35  COVERED. guardDevelopmentDefaultRoot refuses the default profile
//	       root from a binary living in a source checkout, so the process that
//	       wrote those records now refuses before it opens anything. (The audit
//	       log's own path does not resolve through DataDir -- docs/RUNBOOK.md
//	       documents it as deliberately NOT following RIGRUN_DATA_DIR -- but
//	       cmd/serve establishes the profile root before it builds the audit
//	       logger, so the refusal lands first either way.)
//	P5-26  COVERED for the shape, once both resolutions go through DataDir:
//	       two DIFFERENT roots in one process is refused. It cannot see a store
//	       that bypasses DataDir entirely and calls os.UserHomeDir itself --
//	       that is what TestNoStoreResolvesItsOwnDataDir in this package is
//	       for, and the two together are the whole of P5-26's prevention.
//	P0-61  NOT COVERED, and it cannot be. That mechanism is a CLIENT reaching
//	       the wrong SERVER. Both processes involved obeyed this invariant
//	       perfectly: the dev backend touched its scratch profile, and the live
//	       server touched its own production profile, which is its job. Nothing
//	       a server-side profile guard can observe was wrong. The layer that
//	       can see it is the client's choice of address, which is where P0-61
//	       was fixed. TestBrowserClientMechanismIsNotCovered records this so
//	       the claim cannot quietly drift into "all three".
//
// So: two of the three known mechanisms, deliberately and provably, not three.
//
// THE DEFINITION OF SCRATCH IS BORROWED, NOT REINVENTED. "Scratch" here is the
// same whitelist internal/security/audit_writeguard.go has used since P0-35:
// under the OS temp directory, or under RIGRUN_TEST_HOME. Reused rather than
// re-derived because two definitions of "is this production" WILL drift, and
// the drift would be silent in the safe-looking direction. audit_writeguard.go
// now delegates to this file, so there is exactly one.

package envutil

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
)

// AllowDevProfileWriteEnvVar is the explicit opt-in for a development build to
// open a production profile.
//
// THE WIRE NAME IS DELIBERATELY UNCHANGED. It reads RIGRUN_ALLOW_DEV_AUDIT_WRITE,
// which now under-describes what it permits: since this guard generalised the
// rule from the audit log to the whole profile, setting it says "this dev build
// IS my install", not merely "this dev build may append audit records".
//
// Renaming was considered and rejected, and the reasoning is written down
// because "the name is wrong" is a real cost being accepted:
//
//   - The variable is SET in two places that belong to other lanes
//     (rigrun-desktop/electron/main/backend-process.ts, and until FINISH.md
//     P3-172 deleted it, go-server/start-rigrun.ps1) and DOCUMENTED in three
//     more (README.md, INSTALL.md, docs/compliance/CLAIMS-EVIDENCE.md). A rename is a
//     coordinated edit across other waves' territory to buy accuracy in a
//     string.
//   - Worse, it fails OPEN during the window. Anyone still on the old spelling
//     -- a running desktop app, a shell with it exported, a CI job -- would
//     find their opt-in silently ignored and their legitimate run refused, and
//     the obvious fix under time pressure is to switch the guard off.
//
// The Go identifier IS renamed, because that costs nothing and the code should
// say what it means. internal/security keeps AllowDevAuditWriteEnvVar as an
// alias of this constant, so there remains exactly one definition of the
// string.
//
// Checked for the exact value "1", like the guard it generalises: a looser test
// lets a stray or inherited value disable it by accident, and a guard that can
// be switched off by accident is not one.
const AllowDevProfileWriteEnvVar = "RIGRUN_ALLOW_DEV_AUDIT_WRITE"

// rigrunModuleLine is the go.mod line that identifies a RigRun source checkout.
//
// Matching the MODULE PATH rather than a directory name, or the mere presence
// of any go.mod, is what makes the detection safe on a real user's machine: a
// user who happens to work on unrelated Go code is not mistaken for a RigRun
// developer, and a checkout that has been renamed or moved is still recognised.
const rigrunModuleLine = "module github.com/thornveil-ai/rigrun"

// IsScratchPath reports whether path is somewhere a run may write freely
// because nothing there is anybody's data.
//
// Everything under the OS temp directory, and everything under RIGRUN_TEST_HOME
// when that is set, is scratch. Everything else is production.
//
// Stated as a WHITELIST OF SCRATCH rather than a blacklist of production so
// that an unrecognised path -- a new install layout, an unusual profile
// directory, a path this function has never seen -- is treated as production
// and guarded. That is the safe direction to be wrong in, and it is what lets
// the existing test suite keep working untouched: internal/testhome puts its
// home under os.TempDir(), and t.TempDir() is under os.TempDir() too.
func IsScratchPath(path string) bool {
	if strings.TrimSpace(path) == "" {
		return false
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return false
	}
	roots := []string{os.TempDir()}
	if th := os.Getenv("RIGRUN_TEST_HOME"); th != "" {
		roots = append(roots, th)
	}
	for _, root := range roots {
		if PathIsUnder(abs, root) {
			return true
		}
	}
	return false
}

// PathIsUnder reports whether abs sits inside root.
//
// filepath.Rel rather than a string prefix: a prefix test says /tmpfoo is under
// /tmp. Case-insensitive on Windows because C:\Users\... and c:\users\... name
// the same directory there, and os.TempDir() and os.UserHomeDir() do not agree
// on casing.
func PathIsUnder(abs, root string) bool {
	if root == "" {
		return false
	}
	rootAbs, err := filepath.Abs(root)
	if err != nil {
		return false
	}
	rel, err := filepath.Rel(rootAbs, abs)
	if err != nil {
		return false
	}
	if runtime.GOOS == "windows" {
		rel = strings.ToLower(rel)
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

type devResult struct {
	reason string
	isDev  bool
}

var (
	devExeOnce   sync.Once
	devExeReason string
	devExeIsDev  bool
	devWdCache   sync.Map // working directory -> devResult
)

// DevelopmentCheckout reports whether this process is a development build, and
// names the evidence.
//
// Three signals, any of which is sufficient:
//
//   - The executable sits inside a RigRun source checkout. This is
//     "go build -o rigrun-server ./cmd/serve" followed by running it, and it is
//     also how the desktop app starts the backend while dogfooding.
//   - The executable sits inside the OS temp directory. This is
//     "go run ./cmd/serve", whose binary is built into a temp directory and
//     then discarded -- and it is also every "go test" binary.
//   - The working directory is inside a RigRun source checkout. This is the
//     widest net and the one that catches an agent: an installed binary invoked
//     from a shell sitting in C:\rigrun\go-server is, whatever else it is, not
//     a user session.
//
// Returning the reason rather than a bare bool is deliberate. The error a
// blocked run sees has to say which signal fired, or the only available
// response is to set the override without understanding why.
//
// CACHED, because DataDir is now called on a request path (pdfDir) and each
// uncached call walks up to 64 directories reading go.mod. The executable
// answer is cached once -- a process cannot move its own binary out from under
// itself -- and the working-directory answer is cached PER DIRECTORY, because
// tests do call t.Chdir and a cache that ignored that would hand back a stale
// answer for the rest of the run.
func DevelopmentCheckout() (reason string, isDev bool) {
	devExeOnce.Do(func() {
		exe, err := os.Executable()
		if err != nil || exe == "" {
			return
		}
		abs := mustAbs(exe)
		if root, ok := findRigrunCheckout(filepath.Dir(abs)); ok {
			devExeReason = fmt.Sprintf("the running executable %s is inside the RigRun source checkout at %s", exe, root)
			devExeIsDev = true
			return
		}
		if PathIsUnder(abs, os.TempDir()) {
			devExeReason = fmt.Sprintf("the running executable %s is inside the OS temp directory, which is where `go run` builds", exe)
			devExeIsDev = true
		}
	})
	if devExeIsDev {
		return devExeReason, true
	}

	wd, err := os.Getwd()
	if err != nil || wd == "" {
		return "", false
	}
	if cached, ok := devWdCache.Load(wd); ok {
		r := cached.(devResult)
		return r.reason, r.isDev
	}
	var res devResult
	if root, ok := findRigrunCheckout(wd); ok {
		res = devResult{
			reason: fmt.Sprintf("the working directory %s is inside the RigRun source checkout at %s", wd, root),
			isDev:  true,
		}
	}
	devWdCache.Store(wd, res)
	return res.reason, res.isDev
}

func mustAbs(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		return p
	}
	return abs
}

// findRigrunCheckout walks up from dir looking for a go.mod that declares the
// RigRun module, and returns the directory holding it.
//
// Bounded by reaching the filesystem root, and separately by a hop count, so a
// pathological symlink arrangement cannot spin here during process startup.
func findRigrunCheckout(dir string) (string, bool) {
	cur, err := filepath.Abs(dir)
	if err != nil {
		return "", false
	}
	for i := 0; i < 64; i++ {
		data, readErr := os.ReadFile(filepath.Join(cur, "go.mod"))
		if readErr == nil && strings.Contains(string(data), rigrunModuleLine) {
			return cur, true
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return "", false
		}
		cur = parent
	}
	return "", false
}

// ---------------------------------------------------------------------------
// The profile this process owns.
// ---------------------------------------------------------------------------

var (
	profileMu     sync.Mutex
	profileRoot   string // normalised for comparison; "" until the first resolution
	profileRaw    string // as DataDir returned it, for the error message
	profileSource string // how it was decided, for the error message
)

// normaliseRoot puts a root in a form two spellings of the same directory agree
// on. Windows is case-insensitive, and C:\Users\Jesse\.rigrun and
// c:\users\jesse\.rigrun are the same profile; treating them as two would fire
// this guard on a difference that is not one.
func normaliseRoot(p string) string {
	abs, err := filepath.Abs(p)
	if err != nil {
		abs = filepath.Clean(p)
	}
	if runtime.GOOS == "windows" {
		abs = strings.ToLower(abs)
	}
	return abs
}

// guardProfileRoot is the whole of P0-66, applied to one resolution.
//
// Order matters: the development-checkout refusal is reported before the
// second-root refusal, because it is the more specific diagnosis and carries
// the more actionable remedy. A run that trips both is a dev build that has
// already opened a scratch profile and is now reaching for the real one, and
// being told about the dev build first is what makes the second sentence make
// sense.
func guardProfileRoot(raw string, explicit bool) error {
	if err := guardDevelopmentDefaultRoot(raw, explicit); err != nil {
		return err
	}
	return pinProfileRoot(raw, explicit)
}

// guardDevelopmentDefaultRoot refuses the DEFAULT profile root when the binary
// lives in a source checkout, unless the operator has opted in.
//
// This is the audit-log guard (P0-35) generalised from one file to the whole
// profile. The reasoning that made it acceptable there is what makes it
// acceptable here: running a development build against the real profile is
// something Jesse legitimately does every day -- the desktop app spawns exactly
// such a binary while dogfooding -- so a rule with no way to say yes would be
// switched off rather than obeyed. Both places that legitimately do it already
// set the variable, so nothing legitimate changes.
//
// ONLY THE DEFAULT ROOT. An explicit RIGRUN_DATA_DIR is an instruction:
// whoever set it named the directory on purpose, and refusing it would mean
// refusing the very redirection this guard exists to protect. It is the SILENT
// default -- "wherever this process happens to call home" -- that keeps turning
// out to be the real profile.
func guardDevelopmentDefaultRoot(raw string, explicit bool) error {
	if explicit || IsScratchPath(raw) {
		return nil
	}
	reason, isDev := DevelopmentCheckout()
	if !isDev {
		return nil
	}
	if os.Getenv(AllowDevProfileWriteEnvVar) == "1" {
		return nil
	}
	return fmt.Errorf(
		"P0-66: refusing to open the production profile %s from a development build.\n"+
			"  Detected because %s.\n"+
			"  No %s was set, so this process would have inherited whichever profile it happened to call home -- which is how a dev run put three forgeable records into the real audit log (P0-35), and how a redirected verify launch still opened feedback.db in the real profile (P5-26).\n"+
			"  If you are testing, redirect the profile and leave the guard on, for example:\n"+
			"      HOME=<scratch> USERPROFILE=<scratch> %s=<scratch> <command>\n"+
			"  If this development build IS your install (dogfooding the desktop app is the normal case), set %s=1.",
		raw, reason, DataDirEnvVar, DataDirEnvVar, AllowDevProfileWriteEnvVar)
}

// pinProfileRoot records the profile root this process owns and refuses a
// second, different one WHEN EITHER ROOT IS A PRODUCTION PROFILE.
//
// THIS IS THE SHARP END. Both of the worst bugs in this family were one process
// holding two roots at once, and neither looked wrong from inside either half:
//
//	internal/auth's user_store.key resolved from the home directory while the
//	store it unlocks had moved to RIGRUN_DATA_DIR -- the store moved, the key
//	did not.
//
//	the sanitize/wipe path looked for conversations under the resolved data dir
//	while the writer had put them under the home default -- the wipe looked
//	where the data no longer was, and reported success having deleted nothing.
//
// THE EXACT RULE, because the aspiration and the enforcement are not the same
// sentence and the difference is the whole of FINISH.md P0-69. Written out as
// the four cases rather than as a slogan, because a slogan is what let the
// weaker rule pass for the stronger one:
//
//	first        second       result
//	----------   ----------   ----------------------------------------------
//	any root     SAME root    allowed, unconditionally (the ~20-store case)
//	production   production   REFUSED
//	production   scratch      REFUSED
//	scratch      production   REFUSED
//	scratch      scratch      ALLOWED, and allowed AGAIN, without limit
//
// So the invariant this function actually enforces is "at most one PRODUCTION
// root per process", not "at most one root per process". A process may hold an
// unbounded sequence of distinct scratch roots and this guard will say nothing.
//
// WHY, AND WHAT WAS NOT DONE INSTEAD. The carve-out is not a concession to
// convenience; without it the entire test suite fails. A single `go test ./...`
// binary re-resolves the data dir dozens of times, at a different t.TempDir()
// each time, and a rule that failed there would be switched off within a day --
// which is the failure mode to design against, not the one to be pure about.
// Nothing under the temp tree is anyone's data, so nothing there is worth
// refusing over.
//
// The stricter rule IS reachable. It needs a TEST-BINARY carve-out rather than
// a SCRATCH one: exempt the process when it is a `go test` binary, and then
// refuse a second differing root everywhere else including scratch. That is
// strictly narrower -- it would still catch a shipped binary that split its
// state across two temp directories, which this rule permits -- but it is a
// more invasive change, it needs a reliable way to identify a test binary from
// inside one, and it moves the guard's behaviour off a property of the DATA
// (is anyone's profile at stake?) and onto a property of the PROCESS.
//
// The looser rule is the deliberate choice. The cost being accepted, stated
// plainly so nobody has to rediscover it: a bug in which one process writes
// half its state to one temp directory and half to another is invisible here.
// The four-row table above and the tests in profileguard_test.go
// ("many scratch roots are not policed", "scratch first, production second")
// are what stop this scope from drifting back into the stronger claim.
func pinProfileRoot(raw string, explicit bool) error {
	source := "the default profile root, because no " + DataDirEnvVar + " was set"
	if explicit {
		source = DataDirEnvVar + "=" + raw
	}
	norm := normaliseRoot(raw)

	profileMu.Lock()
	defer profileMu.Unlock()

	if profileRoot == "" || profileRoot == norm {
		profileRoot, profileRaw, profileSource = norm, raw, source
		return nil
	}
	if IsScratchPath(profileRaw) && IsScratchPath(raw) {
		profileRoot, profileRaw, profileSource = norm, raw, source
		return nil
	}

	return fmt.Errorf(
		"P0-66: this process has already opened the profile %s (%s) and is now being asked for a different one, %s (%s).\n"+
			"  A process may only touch the profile it was told to touch. Two roots in one process is not a redirection, it is a SPLIT: half the state moves and half does not, and neither half looks wrong from inside itself.\n"+
			"  That is what happened when user_store.key stayed in the home directory while the store it unlocks moved to %s, and when the data wipe looked for conversations under the resolved data dir while the writer had put them under the home default -- the wipe reported success having deleted nothing.\n"+
			"  Fix the caller that disagrees rather than the guard: resolve every path through envutil.DataDir, and set %s once, before the process starts, for all of it.",
		profileRaw, profileSource, raw, source, DataDirEnvVar, DataDirEnvVar)
}

// ProfileRoot reports the profile root this process has committed to, or ""
// if it has not opened one yet. Diagnostic only -- callers wanting the
// directory must go through DataDir, which is where the guard lives.
func ProfileRoot() string {
	profileMu.Lock()
	defer profileMu.Unlock()
	return profileRaw
}
