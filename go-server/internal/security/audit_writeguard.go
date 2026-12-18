// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// audit_writeguard.go - AU-9 (P0-35): keep development runs out of the
// production audit log.
//
// THE EVENT THIS EXISTS FOR. Lines 31460-31462 of the real ~/.rigrun/audit.log
// are SERVER_STARTUP records on port 8899 written at 01:55-02:01 on 2026-08-23
// by an agent smoke-testing the live cmd/serve binary. They are chain-linked,
// and they verify under the HMAC key written literally into
// internal/security/audit_linesig_test.go:20 -- a key anyone holding this
// repository can read. Three records in the evidence-of-record for a DoD
// compliance posture are forgeable by any reader of the source. It happened
// twice in one day.
//
// WHY testhome (P1-26) DOES NOT COVER IT. testhome.Isolate() redirects HOME for
// `go test` binaries. Both contaminating runs were the real cmd/serve binary
// started from a shell, which links no test code at all. The isolation that
// exists is the isolation for the wrong process.
//
// TWO GUARDS, DELIBERATELY SEPARATE.
//
//	GuardPublishedKey   - a published key may never sign a production log.
//	                      No override. A key printed in a public source file is
//	                      not a secret, and no run has a legitimate reason to
//	                      sign production evidence with one.
//
//	GuardDevelopmentRun - a binary running out of a source checkout (or out of
//	                      `go run`'s temp build directory) may not append to a
//	                      production audit log unless the operator says so
//	                      explicitly with RIGRUN_ALLOW_DEV_AUDIT_WRITE=1.
//
// The second has an override and the first does not, and the asymmetry is the
// argument. Running a development build against the real profile is something
// Jesse legitimately does every day -- the desktop app spawns exactly such a
// binary while dogfooding (rigrun-desktop/electron/main/backend-process.ts) --
// so a rule with no way to say yes would be switched off rather than obeyed.
// Signing production evidence with a key out of a public file is not something
// anyone legitimately does, so there is nothing to say yes to.
//
// P0-66 GENERALISED THE SECOND ONE. GuardDevelopmentRun protects the audit log;
// envutil's profile guard applies the same rule -- same detection, same opt-in
// variable -- to the WHOLE profile, at envutil.DataDir. The two are not
// redundant: the audit log deliberately does not follow RIGRUN_DATA_DIR
// (docs/RUNBOOK.md), so a run with the data dir redirected and the home left
// alone is still guarded here and only here. What P0-66 removed was the
// DUPLICATION underneath -- the scratch/production classification and the
// development-checkout detection now have one implementation, in envutil, which
// this file delegates to. Two definitions of "is this production" drift, and
// the drift is silent.
//
// BOTH FAIL CLOSED. They return errors from NewAuditLogger and
// NewAuditProtector, and cmd/serve already treats a failure from either as
// log.Fatalf. A blocked run does not start with an unprotected logger; it does
// not start.
//
// WHAT "PRODUCTION" MEANS HERE. A path that is NOT inside the OS temp directory
// and NOT inside RIGRUN_TEST_HOME. That definition is what lets every existing
// test keep working untouched: testhome puts its home under os.TempDir(), and
// t.TempDir() is under os.TempDir() too, so a test writing a log at a
// deliberately scratch location is never guarded, while ~/.rigrun/audit.log
// always is.

package security

import (
	"crypto/hmac"
	"encoding/hex"
	"fmt"
	"os"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// AllowDevAuditWriteEnvVar is the explicit opt-in for appending to a production
// audit log from a build that lives in a source checkout.
//
// P0-66 generalised this rule from the audit log to the WHOLE PROFILE, so the
// single definition of the string now lives in internal/envutil beside the
// guard that enforces the wider rule, and this is an alias of it. One variable,
// one meaning: setting it says "this development build IS my install", and it
// permits both the profile and the audit log inside it. Two constants spelling
// the same string in two packages is how one of them ends up spelling a
// different one.
//
// The wire name is unchanged on purpose -- see envutil.AllowDevProfileWriteEnvVar
// for why renaming it would fail open for everyone still on the old spelling.
//
// It is checked for the exact value "1". A looser check ("set to anything", or
// accepting "true"/"yes"/"on") would let a stray or inherited variable disable
// the guard by accident, and a guard that can be switched off by accident is
// not one.
const AllowDevAuditWriteEnvVar = envutil.AllowDevProfileWriteEnvVar

// publishedAuditHMACKeys are audit HMAC keys whose value is public.
//
// Being listed here is permanent. Deleting the literal from the test file that
// published it would not un-publish it -- the value is in this repository's git
// history and in every clone -- so this list records that a value HAS BEEN
// exposed, not that it currently appears in the working tree.
var publishedAuditHMACKeys = []string{
	// internal/security/audit_linesig_test.go:20. The key the three
	// contaminated production records are signed with.
	"0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
}

// IsPublishedAuditKey reports whether key is one of the audit HMAC keys whose
// value is public knowledge.
//
// Compared in constant time. The timing here leaks nothing an attacker wants --
// the values are public by definition -- but a key comparison written
// variable-time is the kind of thing that gets copied into one where it
// matters.
func IsPublishedAuditKey(key []byte) bool {
	if len(key) == 0 {
		return false
	}
	match := false
	for _, known := range publishedAuditHMACKeys {
		decoded, err := hex.DecodeString(known)
		if err != nil {
			continue
		}
		if hmac.Equal(key, decoded) {
			match = true
		}
	}
	return match
}

// IsProductionAuditPath reports whether path is a location where audit records
// are evidence rather than test output.
//
// The classification itself is envutil.IsScratchPath, and this is its inverse.
// It used to be spelled out here; P0-66 needed the same question answered about
// the whole profile, and two copies of "is this production" would have drifted
// -- silently, and in the safe-looking direction, since the copy that stopped
// recognising a scratch root would simply guard more and the copy that stopped
// recognising a production root would guard nothing.
//
// The definition is unchanged: everything under the OS temp directory, and
// everything under RIGRUN_TEST_HOME when that is set, is scratch; everything
// else is production. Stated as a whitelist of scratch rather than a blacklist
// of production so that an unrecognised path is treated as production and
// guarded, which is the safe direction to be wrong in.
func IsProductionAuditPath(path string) bool {
	if path == "" {
		return true
	}
	return !envutil.IsScratchPath(path)
}

// DevelopmentCheckout reports whether this process is a development build, and
// names the evidence.
//
// The implementation is envutil.DevelopmentCheckout; this is the name AU-9's
// guards and tests already use. It moved when P0-66 needed the same question
// asked at envutil.DataDir, and envutil cannot import this package (this one
// imports it), so the shared half went down rather than being copied sideways.
// Its three signals -- executable inside a RigRun checkout, executable inside
// the OS temp directory where "go run" builds, working directory inside a
// RigRun checkout -- are unchanged.
func DevelopmentCheckout() (reason string, isDev bool) { return envutil.DevelopmentCheckout() }

// GuardPublishedKey refuses to protect a production audit log with an audit
// HMAC key whose value is public.
//
// No override exists, on purpose. See the file comment.
func GuardPublishedKey(auditLogPath string, key []byte) error {
	if !IsPublishedAuditKey(key) {
		return nil
	}
	if !IsProductionAuditPath(auditLogPath) {
		return nil
	}
	return fmt.Errorf(
		"AU-9: refusing to sign %s with an audit HMAC key whose value is published in this repository.\n"+
			"  A record signed with a public key proves nothing: anyone holding the source could have written it.\n"+
			"  Three records already in the production audit log (lines 31460-31462, 2026-08-23) were written this way; this refusal is why there will not be a fourth.\n"+
			"  If this is a test or a development run, point HOME at a scratch directory (see internal/testhome) so the log is not production evidence.\n"+
			"  If this is a real deployment, generate a fresh key and set %s to it.\n"+
			"  There is no override for this check.",
		auditLogPath, AuditHMACKeyEnvVar)
}

// GuardDevelopmentRun refuses to append to a production audit log from a
// development build unless the operator has explicitly opted in.
//
// The remedy named first in the message is redirecting HOME, not setting the
// override, because that is the remedy that is right for the case that keeps
// happening -- an agent or a developer smoke-testing the binary, for whom the
// production log was never the intent.
func GuardDevelopmentRun(auditLogPath string) error {
	if !IsProductionAuditPath(auditLogPath) {
		return nil
	}
	reason, isDev := DevelopmentCheckout()
	if !isDev {
		return nil
	}
	if os.Getenv(AllowDevAuditWriteEnvVar) == "1" {
		// Loud even when allowed. A run that is deliberately writing real audit
		// evidence from a development build should say so in the transcript, so
		// a record later found to be odd can be traced back to it.
		fmt.Fprintf(os.Stderr,
			"[AU-9 WARNING] development build is appending to the PRODUCTION audit log %s (%s=1). Records written by this run are real audit evidence.\n",
			auditLogPath, AllowDevAuditWriteEnvVar)
		return nil
	}
	return fmt.Errorf(
		"AU-9: refusing to append to the production audit log %s from a development build.\n"+
			"  Detected because %s.\n"+
			"  An agent smoke-testing this binary against the real profile is how three forgeable records got into the production audit log on 2026-08-23, twice in one day.\n"+
			"  If you are testing, redirect the home directory first, for example:\n"+
			"      HOME=<scratch> USERPROFILE=<scratch> <command>\n"+
			"  If you really mean to write real audit evidence from a development build (dogfooding the desktop app is the normal case), set %s=1.",
		auditLogPath, reason, AllowDevAuditWriteEnvVar)
}
