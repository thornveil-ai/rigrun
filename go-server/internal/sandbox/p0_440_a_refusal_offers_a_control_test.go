// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package sandbox

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// FINISH.md P0-440 / P0-354 / P0-194 — A REFUSAL OFFERS A CONTROL, NOT A TEXT
// EDITOR.
//
// P0-354's headline is that "the best-worded refusal in the product ends by
// asking the user to hand-edit ~/.rigrun/config.toml". The sentence it names
// had already been rewritten once, in hostpolicy.go, and the row still stood
// because THE PATH HAD ONLY MOVED ONE FRAME. ResolveHostExecutionPolicy —
// which hostpolicy.go's fixed text says nothing about — still produced
//
//	"cannot read configuration to determine the host execution policy: %w
//	 (fix ~/.rigrun/config.toml, or set RIGRUN_SANDBOX_HOST_EXECUTION)"
//
// and that error is copied verbatim into ExecutionRefusal.Reason, which
// Server.writeExecutionRefusal puts in the `detail` of a 403 problem document,
// which the renderer prints. A fix applied to the sentence a reader was
// EXPECTED to see, while the sentence they ACTUALLY see went on saying it.
//
// So this test does not check a string. It drives the resolver into each of
// its failure states through a REAL configuration file on disk, and asserts a
// property of whatever comes out.
//
// WHY THIS IS NOT A STRING-MATCH TEST. A banned-substring list over one
// hardcoded sentence proves that sentence. The defect here was a SECOND
// sentence nobody had listed. Driving the real entry point means a third one
// cannot hide the same way: it has to pass this property to exist.

// homeWithConfig points HOME, USERPROFILE and the data dir at a fresh temp
// directory and writes `body` to ~/.rigrun/config.toml.
//
// Never the real home: WAVES.md, after an agent wrote three records into the
// production audit log.
func homeWithConfig(t *testing.T, body string) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("RIGRUN_DATA_DIR", t.TempDir())
	t.Setenv(HostExecutionEnv, "")

	dir := filepath.Join(home, ".rigrun")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("preparing scratch home: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.toml"), []byte(body), 0o600); err != nil {
		t.Fatalf("writing scratch config: %v", err)
	}
	return home
}

// THE SHAPES THIS PRODUCT HAS BEEN CAUGHT SHIPPING.
//
// Note what is NOT here: "> ". The voice gate
// (p3_73_voice_can_be_enabled_test.go) banned that two-character sequence as a
// shell-prompt marker and it fired on EVERY message, because the in-app
// destination those messages are REQUIRED to name is spelled
// "Settings -> Voice". A glyph belongs to a terminal and to a breadcrumb
// alike. A VOCABULARY does not: no in-app destination is spelled
// "config.toml" or "%APPDATA%".
var refusalHomework = []string{
	"config.toml",
	".rigrun/",
	".rigrun\\",
	"%appdata%",
	"%programdata%",
	"/etc/rigrun",
	"http://",
	"https://",
	"terminal",
	"docker ",
	"ollama ",
	"npm ",
	"curl ",
	"fix ~/",
}

func assertNoHomework(t *testing.T, where, text string) {
	t.Helper()
	lower := strings.ToLower(text)
	for _, banned := range refusalHomework {
		if strings.Contains(lower, banned) {
			t.Errorf("%s hands the user homework (%q):\n  %s", where, banned, text)
		}
	}
}

// TestEveryHostExecutionRefusalOffersAControl drives all four failure states.
func TestEveryHostExecutionRefusalOffersAControl(t *testing.T) {
	cases := []struct {
		name   string
		config string
		env    string
	}{
		{
			// THE BRANCH P0-354 IS ABOUT. A configuration file that cannot be
			// parsed makes config.Load return an error, and the resolver used
			// to answer it with a file path and the imperative "fix".
			name:   "the configuration cannot be read",
			config: "this is not [ valid toml at all\n\"\n",
		},
		{
			// The second path-carrying sentence, three lines below the first.
			name:   "the saved policy is not one this build knows",
			config: "[sandbox]\nhost_execution = \"nevr\"\n",
		},
		{
			// The policy resolves, and the refusal comes from the POLICY
			// rather than from the file. hostpolicy.go's remedies, reached
			// through the real resolver rather than called directly.
			name:   "host execution is switched off",
			config: "[sandbox]\nhost_execution = \"never\"\n",
		},
		{
			// The CUI air-gap refusal — the one a person actually meets, on a
			// machine with no container engine.
			name:   "CUI cannot be air-gapped on the host",
			config: "[sandbox]\nhost_execution = \"unclassified\"\n",
		},
	}

	markings := []string{"UNCLASSIFIED", "CUI", "SECRET", "NOFORN-ISH"}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			homeWithConfig(t, tc.config)
			if tc.env != "" {
				t.Setenv(HostExecutionEnv, tc.env)
			}

			refused := 0
			for _, marking := range markings {
				err := AuthorizeHostExecutionForClassification(marking)
				if err == nil {
					continue
				}
				refused++
				assertNoHomework(t, "the refusal for "+marking, err.Error())

				ref, ok := err.(*ExecutionRefusal)
				if !ok {
					t.Fatalf("%s produced a bare error rather than an ExecutionRefusal, so the "+
						"handler cannot answer 403 with a reason: %v", marking, err)
					return
				}
				if strings.TrimSpace(ref.Reason) == "" {
					t.Errorf("%s was refused with no reason at all", marking)
				}
				assertNoHomework(t, "the reason for "+marking, ref.Reason)
				assertNoHomework(t, "the remedy for "+marking, ref.Remedy)
			}

			// A case that refuses nothing proves nothing, and every case above
			// is chosen so that at least SECRET is refused.
			if refused == 0 {
				t.Fatalf("no marking was refused, so this case asserted nothing")
			}
		})
	}
}

// TestTheTwoResolverFailuresDoNotShareOneRemedy.
//
// The second defect in the same code, and it is not about homework: the caller
// attached ONE hardcoded remedy —
//
//	"sandbox.host_execution does not name a policy this build recognises, so
//	 nothing will run outside a container until it does"
//
// — to BOTH resolver failures. So a machine whose configuration could not be
// READ AT ALL was told that its policy name was misspelled. Two causes, one
// sentence, and the sentence was false for one of them.
func TestTheTwoResolverFailuresDoNotShareOneRemedy(t *testing.T) {
	remedyFor := func(t *testing.T, body string) string {
		t.Helper()
		homeWithConfig(t, body)
		err := AuthorizeHostExecutionForClassification("UNCLASSIFIED")
		if err == nil {
			t.Fatalf("a broken policy configuration authorised host execution")
		}
		ref, ok := err.(*ExecutionRefusal)
		if !ok {
			t.Fatalf("not an ExecutionRefusal: %v", err)
		}
		return ref.Remedy
	}

	unreadable := remedyFor(t, "this is not [ valid toml at all\n\"\n")
	unrecognised := remedyFor(t, "[sandbox]\nhost_execution = \"nevr\"\n")

	if unreadable == unrecognised {
		t.Errorf("an unreadable configuration and an unrecognised policy value give the SAME "+
			"remedy, so one of them is being described by the other's sentence:\n  %s", unreadable)
	}
	if !strings.Contains(strings.ToLower(unrecognised), "recognis") {
		t.Errorf("the unrecognised-policy remedy does not say the value was not recognised: %s", unrecognised)
	}
	if strings.Contains(strings.ToLower(unreadable), "recognis") {
		t.Errorf("an UNREADABLE configuration is being reported as an unrecognised value: %s", unreadable)
	}
}

// TestTheOperatorStillLearnsWhichSettingRefused.
//
// The other direction, and it is why this row is not "delete every noun". The
// P0-194 correction that goes too far is one that removes the SETTING as well
// as the file, leaving "something is wrong" — hostpolicy.go's own comment
// argues the point: "an operator refusing to name the policy that refused is
// worse". A refusal that cannot be acted on by anybody is not an improvement
// over one that could be acted on by a text editor.
func TestTheOperatorStillLearnsWhichSettingRefused(t *testing.T) {
	homeWithConfig(t, "[sandbox]\nhost_execution = \"nevr\"\n")

	err := AuthorizeHostExecutionForClassification("UNCLASSIFIED")
	if err == nil {
		t.Fatal("an unparseable policy authorised host execution")
	}
	if !strings.Contains(err.Error(), "sandbox.host_execution") {
		t.Errorf("the refusal names no setting, so nobody can act on it at all: %s", err.Error())
	}
	// And the valid values, so the answer is in the refusal rather than in a
	// document somebody has to find.
	for _, v := range HostExecutionPolicyValues() {
		ref := err.(*ExecutionRefusal)
		if !strings.Contains(ref.Remedy, v) {
			t.Errorf("the remedy does not name the accepted value %q: %s", v, ref.Remedy)
		}
	}
}

// TestALongPolicyValueIsNotRenderedWhole.
//
// The value is quoted into a sentence a user reads. It comes from this
// machine's own configuration rather than from a request, so this is hygiene
// rather than a trust boundary — but an unbounded "policy name" rendered into
// a 403 body is still a defect.
func TestALongPolicyValueIsNotRenderedWhole(t *testing.T) {
	long := strings.Repeat("z", 4096)
	homeWithConfig(t, "[sandbox]\nhost_execution = \""+long+"\"\n")

	err := AuthorizeHostExecutionForClassification("UNCLASSIFIED")
	if err == nil {
		t.Fatal("a 4 KB policy name authorised host execution")
	}
	if len(err.Error()) > 512 {
		t.Errorf("a %d-byte refusal was built from a %d-byte configuration value",
			len(err.Error()), len(long))
	}
}

// TestAPermittedClassificationIsActuallyAuthorized is this file's POSITIVE
// CONTROL, and P3-190 is right that it was owed.
//
// Every assertion above runs only on the branch where err != nil. The four-case
// table even `continue`s past an authorization -- `if err == nil { continue }`
// -- and its only guard is `refused == 0`, which one refusal out of four
// markings satisfies. So an AuthorizeHostExecutionForClassification that
// refused EVERY marking under EVERY policy passed this whole file: the
// homework vocabulary holds trivially, the two remedies still differ, the
// setting is still named, and `refused` is 4 rather than 0.
//
// That is precisely P0-88's shape -- a gate measured only in the direction it
// says no -- so this asserts the other direction against the same real entry
// point and a real configuration file on disk.
func TestAPermittedClassificationIsActuallyAuthorized(t *testing.T) {
	cases := []struct {
		name       string
		config     string
		authorized []string
	}{
		{
			// The shipped default: nothing configured at all.
			name:       "no policy configured, so the default applies",
			config:     "",
			authorized: []string{"UNCLASSIFIED"},
		},
		{
			// The same configuration the "CUI cannot be air-gapped" case above
			// uses, read the other way round: it refuses CUI, and it must still
			// AUTHORIZE the marking it is named for.
			name:       "host execution is switched on for unclassified work",
			config:     "[sandbox]\nhost_execution = \"unclassified\"\n",
			authorized: []string{"UNCLASSIFIED"},
		},
		{
			// The operator who asserted the host is air-gapped gets both.
			name:       "the operator asserted an air-gapped host",
			config:     "[sandbox]\nhost_execution = \"cui\"\n",
			authorized: []string{"UNCLASSIFIED", "CUI"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			homeWithConfig(t, tc.config)

			for _, marking := range tc.authorized {
				if err := AuthorizeHostExecutionForClassification(marking); err != nil {
					t.Errorf("%s was REFUSED under a policy that permits it: %v\n\n"+
						"A gate that refuses everything satisfies every other assertion in "+
						"this file, which is why this one exists.", marking, err)
				}
			}
		})
	}

	// And the environment override, which is the other entry ResolveHostExecutionPolicy
	// has and the only one no case above reaches.
	t.Run("the environment override authorises too", func(t *testing.T) {
		homeWithConfig(t, "[sandbox]\nhost_execution = \"never\"\n")
		t.Setenv(HostExecutionEnv, "unclassified")

		if err := AuthorizeHostExecutionForClassification("UNCLASSIFIED"); err != nil {
			t.Errorf("%s=unclassified did not authorise UNCLASSIFIED over a saved `never`: %v",
				HostExecutionEnv, err)
		}
	})
}
