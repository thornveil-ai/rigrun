// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/envutil"
)

// TestAVoiceRefusalNeverStatesTheSwitch.
//
// FINISH.md P3-1040. The 2026-09-15 dumb-user audit measured, 25 px apart in
// one card: a voice switch rendered OFF, and under it the sentence "Voice
// input is on, but there is no speech-to-text engine on this machine yet."
// Two contradictory statements of one fact, in one box.
//
// WHY THE SENTENCE WAS THERE AND WHY THE RENDERER WAS NOT THE BUG.
// handleGetVoiceConfig answers "could this be turned on?" by resolving a
// HYPOTHETICAL WhisperConfig{Enabled: true} and publishing that resolution's
// reason as can_enable_reason. That design is deliberate and worth keeping --
// its own comment says two copies of "is voice possible" is how the answer
// starts depending on which one you asked. But it means ONE sentence is read
// by two callers in two opposite states, so any sentence that opens by
// asserting the switch is false for one of them by construction.
//
// WHAT THIS TEST PINS, AND WHAT IT CANNOT SEE. It reads the reasons
// ResolveWhisper produces and requires that none of them make a claim about
// whether voice is currently switched on. It is deliberately about the TEXT,
// because the defect is the text: a resolution can be perfectly correct and
// still be unusable by the hypothetical caller. It cannot see how the desktop
// lays the sentence out, whether the switch is drawn disabled, or the pairing
// the audit actually photographed -- only that the string handed to both
// callers is true for both.
//
// MUTATION CHECK. Restoring any one of the four original openings in
// whisper_engine.go ("Voice input is on, but ...", "Voice input is on and the
// engine at %s was found, but ...") fails this test and no other.
func TestAVoiceRefusalNeverStatesTheSwitch(t *testing.T) {
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())

	missing := t.TempDir() + "/absent"

	// The same four shapes TestTheRefusalNeverHandsOutHomework drives, for the
	// same reason: they are every arm of ResolveWhisper that writes a reason.
	cases := []*WhisperConfig{
		{Enabled: true},
		{Enabled: true, BinaryPath: missing},
		{Enabled: true, BinaryPath: transcribingWhisper(t, t.TempDir()), ModelDir: t.TempDir(), Model: "base.en"},
		{Enabled: true, UseOpenAI: true},
	}

	// Claims about the switch, not words about voice. "Voice input needs ..."
	// and "Voice input found ..." are the forms these sentences are supposed
	// to take and neither appears here.
	banned := []string{
		"voice input is on",
		"voice input is off",
		"voice input is enabled",
		"voice input is disabled",
		"you have voice input on",
	}

	checked := 0
	for _, cfg := range cases {
		res := ResolveWhisper(cfg)
		if res.Ready {
			continue
		}
		if strings.TrimSpace(res.Reason) == "" {
			t.Errorf("an unusable configuration produced no reason at all: %+v", cfg)
			continue
		}
		checked++
		lower := strings.ToLower(res.Reason)
		for _, b := range banned {
			if strings.Contains(lower, b) {
				t.Errorf("a voice refusal states the switch (%q), so it is false for the "+
					"can_enable probe that reads the same sentence with voice off: %s", b, res.Reason)
			}
		}
	}

	// A gate that examined nothing reports clean. Say how much it saw.
	if checked == 0 {
		t.Fatal("no unusable configuration produced a reason; this test examined nothing")
	}
	t.Logf("reasons examined: %d", checked)
}

// TestAWorkingVoiceConfigurationResolvesReady is the POSITIVE CONTROL for
// this file (P3-190).
//
// The test above drives every arm of ResolveWhisper that writes a reason and
// requires none of them to claim the switch is on or off. It already fails an
// EMPTY reason, so deleting the sentence is not a way to pass it. What it
// cannot distinguish is "the refusal text was corrected" from "ResolveWhisper
// never resolves READY at all" -- its loop `continue`s past every ready case
// without asserting anything, so a function that refused every input in
// existence would sail through the whole file.
//
// So this drives the allowed path and asserts it succeeds, and then asserts
// the thing that only matters there: a READY resolution carries no refusal
// reason. A sentence explaining why voice cannot run, printed beside a switch
// that is running, is the same contradiction the 2026-09-15 audit
// photographed -- measured from the success side instead of the failure side.
func TestAWorkingVoiceConfigurationResolvesReady(t *testing.T) {
	t.Setenv(envutil.DataDirEnvVar, t.TempDir())

	cfg := &WhisperConfig{
		Enabled:    true,
		BinaryPath: transcribingWhisper(t, t.TempDir()),
		// P3-479: ResolveWhisper requires the model FILE to exist, not just a
		// directory -- "switched on" and "able to run" are different facts. An
		// empty ModelDir is a configuration no user can have, so the shared
		// fixture writes a stand-in.
		ModelDir: whisperModel(t, t.TempDir(), "base.en"),
		Model:    "base.en",
	}

	res := ResolveWhisper(cfg)
	if !res.Ready {
		t.Fatalf("a whisper binary that transcribes, with a model directory, did not "+
			"resolve ready. Every other case in this file is a refusal, so if this "+
			"cannot succeed then none of them proves the text was corrected -- they "+
			"prove only that voice never resolves.\nreason: %q", res.Reason)
	}
	if strings.TrimSpace(res.Reason) != "" {
		t.Errorf("a READY resolution still carries a refusal reason: %q.\n"+
			"That is the contradiction P3-1040 is about, from the other side: a "+
			"sentence saying why voice cannot run, beside a switch that is running.",
			res.Reason)
	}
}
