// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"strings"
	"testing"
)

// FINISH.md P0-264 -- SIX BLOCKLIST ENTRIES WERE BARE SUBSTRINGS, AND THE
// OWNER DECIDED THEY NARROW.
//
// P0-232 fixed the MATCHER: every entry is now matched the way its own shape
// says it should be. It did not fix the POLICY, and it said so -- these
// entries classify as class S, bare substring over the whole command line
// INCLUDING quoted spans, so a command that merely CONTAINS the text is
// refused:
//
//	grep -rn 'fork()' src/            refused by "fork()"
//	echo "npm install -g is slow"     refused by "npm install -g"
//	chown -R jesse ./myproject        refused by "chown -R"
//
// OWNER DECISION, 2026-09-21: narrow them to real command shapes. In a
// developer-facing AI tool a false refusal on ordinary text trains users to
// turn the gate off, which costs more than the entries buy.
//
// The two halves of this file are deliberately paired. A narrowing that only
// stops refusing is indistinguishable from deleting the entries, so every
// allowed case has a refused twin using the same words.

// permitted are commands that TALK ABOUT a blocked shape without performing
// it. Every one of these was refused before this row.
var p0264Permitted = []string{
	"grep -rn 'fork()' src/",
	"grep -rn 'bomb()' src/",
	"echo \"npm install -g is discouraged in this repo\"",
	"echo 'gem install is not how we vendor ruby deps'",
	"grep -rn 'while true; do' scripts/",
	"grep -rn 'chown -R' docs/DEPLOYMENT-PROFILES.md",
	"echo \"pip install --user -e . breaks the lockfile\"",
	// The project directory the agent owns. The row names this one
	// specifically: "chown -R refuses EVERY recursive chown including on a
	// project directory the agent owns".
	"chown -R jesse ./myproject",
	"chown -R jesse src/",
	"chown -R jesse .",
}

// refused are the real invocations. If any of these stops being refused the
// narrowing went too far and became a deletion.
var p0264Refused = []string{
	"npm install -g typescript",
	"sudo npm install -g typescript",
	"gem install rails",
	"pip install --user -e .",
	"while true; do echo spin; done",
	"while :; do echo spin; done",
	// SystemTargetOnly, all four shapes it treats as outside the working
	// directory. Each one was permitted if the predicate were written to look
	// only for a leading "/".
	"chown -R root:root /etc",
	"chown -R root:root ~/.ssh",
	"chown -R root:root ../../etc",
	"chown -R root:root $TARGET",
	"bomb(){ bomb|bomb & }; bomb",
	"fork(){ fork|fork & }; fork",
}

// validateBoth runs BOTH shipped validators, because the blocklist has two
// independent consumers (BashExecutor.validateCommand and
// security.go's ValidateCommandSecure) and a narrowing applied to one of
// them is a narrowing that does not exist.
func validateBoth(t *testing.T, cmd string) (bashErr error, secErr error) {
	t.Helper()
	exec := &BashExecutor{WorkDir: t.TempDir()}
	return exec.validateCommand(cmd), ValidateCommandSecure(cmd)
}

func TestP0_264_TalkingAboutABlockedShapeIsNotPerformingIt(t *testing.T) {
	for _, cmd := range p0264Permitted {
		cmd := cmd
		t.Run(cmd, func(t *testing.T) {
			bashErr, secErr := validateBoth(t, cmd)
			if bashErr != nil {
				t.Errorf("BashExecutor.validateCommand(%q) refused it: %v\n"+
					"This command names a blocked shape inside quoted text or in a "+
					"scope the agent owns. Refusing it is the false refusal P0-264 "+
					"was opened for.", cmd, bashErr)
			}
			if secErr != nil {
				t.Errorf("ValidateCommandSecure(%q) refused it: %v\n"+
					"The other consumer of the same blocklist still refuses it, so the "+
					"narrowing reached one validator and not both.", cmd, secErr)
			}
		})
	}
}

func TestP0_264_TheRealInvocationIsStillRefused(t *testing.T) {
	for _, cmd := range p0264Refused {
		cmd := cmd
		t.Run(cmd, func(t *testing.T) {
			bashErr, secErr := validateBoth(t, cmd)
			if bashErr == nil {
				t.Errorf("BashExecutor.validateCommand(%q) ALLOWED it.\n"+
					"The narrowing became a deletion: this is the invocation, not a "+
					"mention of it.", cmd)
			}
			if secErr == nil {
				t.Errorf("ValidateCommandSecure(%q) ALLOWED it.\n"+
					"The narrowing became a deletion in the second validator.", cmd)
			}
		})
	}
}

// TestP0_264_NarrowedEntriesLeftTheBroadList pins the decision itself. If one
// of these strings is ever put back into DefaultBlockedCommands it becomes a
// class-S bare substring again and every case above silently reverts, with no
// test failing anywhere else.
func TestP0_264_NarrowedEntriesLeftTheBroadList(t *testing.T) {
	narrowed := []string{
		"while true; do", "while :; do",
		"chown -R", "npm install -g", "gem install", "pip install --user -e",
	}
	for _, n := range narrowed {
		for _, e := range DefaultBlockedCommands {
			if strings.EqualFold(strings.TrimSpace(e), n) {
				t.Errorf("%q is back in DefaultBlockedCommands, where it is matched as a "+
					"bare substring over the whole command line including quoted text. "+
					"P0-264 moved it to DefaultCommandShapeBlocks on purpose; putting it "+
					"back re-opens the false refusal without failing any other test.", n)
			}
		}
		for _, e := range DefaultBlockedPatterns {
			if strings.EqualFold(strings.TrimSpace(e), n) {
				t.Errorf("%q is in DefaultBlockedPatterns, which is also matched as a bare "+
					"substring. Same defect through the other list.", n)
			}
		}
	}

	// And the narrowed list is not empty, which is the vacuous-pass arm: a
	// green above would be meaningless if the list had been emptied instead.
	if len(DefaultCommandShapeBlocks) == 0 {
		t.Fatal("DefaultCommandShapeBlocks is empty -- the entries were deleted, not narrowed")
	}
}
