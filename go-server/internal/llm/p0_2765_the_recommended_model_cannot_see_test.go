// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import "testing"

// FINISH.md P0-2765 / P1-2683. OWNER DECISION TAKEN 2026-09-21 (Jesse): stop
// recommending a model that cannot see.
//
// `gemma4:e4b` was marked vision-capable by every table in this repository
// INCLUDING Ollama's own /api/show, and it is blind. Reproduced independently
// by lane 69D on 2026-09-22 with a nonce minted at run time, rendered to an
// 842-byte greyscale PNG by pure-Python zlib/struct (no image library, so the
// bytes are known), and put to each installed model through Ollama's
// /api/chat:
//
//	NONCE MINTED 53518 at 01:10:16
//	  gemma4:e4b     BLIND  prompt_eval=110   9.5s  "I cannot see the image you
//	                                                 are referring to."
//	  gemma4:12b     READ   prompt_eval=110  26.2s  "53518"
//	  gemma4:26b     READ   prompt_eval=110  47.9s  "53518"
//
// All three consumed the SAME number of prompt-evaluation tokens, so the image
// reaches e4b and is charged for; nothing downstream can tell that it was not
// looked at. That is what makes a wrong entry here worse than no entry: the
// product answers confidently about a picture nobody read.
//
// `gemma4:12b` appeared in NO vision table anywhere in this repository and
// reads every nonce put to it. It is added here on the same measurement.
//
// RigRun cannot make a model see. It can stop claiming this one does.
func TestP0_2765_TheOneVisionTableMatchesWhatTheModelsActuallyDid(t *testing.T) {
	measured := []struct {
		model string
		sees  bool
		note  string
	}{
		{"gemma4:e4b", false, "four probes, two images, three prompts, always blind while consuming 254 image tokens"},
		{"gemma4:12b", true, "read every nonce put to it, and was in no table"},
		{"gemma4:26b", true, "read the nonce through this product's own /v1/chat/completions"},
	}

	for _, m := range measured {
		supported, known := VisionSupport(m.model)
		if !known {
			t.Errorf("%q: the one vision table has no answer, but this model has been MEASURED (%s)", m.model, m.note)
			continue
		}
		if supported != m.sees {
			t.Errorf("%q: table says vision=%v, measurement says %v (%s)", m.model, supported, m.sees, m.note)
		}
	}
}

// The warning's remedy has to be reachable. rich-input-container.tsx offers a
// list of models to switch to when the selected one cannot see; if that list
// names a model this table also refuses, following the advice reproduces the
// warning. Every tag the product can suggest is asserted capable here.
func TestP0_2765_TheSuggestedAlternativesCanActuallySee(t *testing.T) {
	for _, m := range []string{"gemma3:4b", "gemma3:12b", "gemma3:27b", "gemma4:12b", "gemma4:26b"} {
		supported, known := VisionSupport(m)
		if !known || !supported {
			t.Errorf("%q is offered as the cure for a blind model and this table gives it supported=%v known=%v", m, supported, known)
		}
	}
}
