// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import "testing"

func sciEvent(events []SpillageEvent) (SpillageEvent, bool) {
	for _, e := range events {
		if e.PatternName == "SCI Markings" {
			return e, true
		}
	}
	return SpillageEvent{}, false
}

// The SCI rule used to match SI, TK and GAMMA as bare words. Read against
// upper-cased, lookalike-folded text that made SECRET out of unit systems,
// chemistry, Spanish, prices and maths, and SECRET refuses web search and
// research. Every line here was reported as an SCI marking before the rule
// asked for marking context.
func TestSCIMarkingsDoNotFireOnOrdinaryText(t *testing.T) {
	mgr := NewSpillageManager()

	for _, content := range []string{
		"The pressure is measured in SI units (pascals).",
		"Convert the result to SI.",
		"A silicon (Si) wafer is doped with boron.",
		"Si, claro. Si quieres, lo hacemos mañana.",
		"Sí, sí, por supuesto.",
		"Si gamma es mayor que uno, la serie diverge.",
		"Stage S1 feeds stage S2.",
		"There were 51 protected species in the survey.",
		"The meta-analysis pooled 51 controlled trials.",
		"The part costs $1 and ships in a box with 51 compartments.",
		"TK: fill in the quote before publishing.",
		"Build the window with tk and a 7K display.",
		"The gamma function extends the factorial.",
		"Gamma rays and gamma correction are unrelated.",
		"Use the gamma distribution with shape k and scale theta.",
		"The heat pump's COP is given in SI units; gamma is the heat capacity ratio.",
	} {
		if e, found := sciEvent(mgr.Detect(content)); found {
			t.Errorf("ordinary text reported as an SCI marking (matched %q): %q", e.MatchedText, content)
		}
	}
}

// What must still be caught, as an SCI finding in its own right and not only
// because the word SECRET happens to be on the same line.
func TestSCIMarkingsStillFireInMarkingContext(t *testing.T) {
	mgr := NewSpillageManager()

	for _, content := range []string{
		"SECRET//SI//TK//NOFORN",
		"TOP SECRET//SI//HCS//COMINT",
		"TS//SI-G//ORCON",
		"SI/TK compartmented data handling",
		"SI-TK",
		"/classified/SI-TK/report.pdf",
		"SI/TK/HCS access",
		"TK//GAMMA",
		"Handle via SI//NOFORN channels",
		"SI compartmented intelligence report",
		"si compartmented data",
		"TK protected satellite imagery",
		"tk protected intelligence",
		"GAMMA protected collection",
		"HCS controlled humint source",
		"COMINT derived signal intercept",
		"sci: si and tk read-in required",
	} {
		if _, found := sciEvent(mgr.Detect(content)); !found {
			t.Errorf("SCI marking missed: %q", content)
		}
	}
}
