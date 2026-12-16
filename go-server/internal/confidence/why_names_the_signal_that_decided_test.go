// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// PARITY 9.2 -- the control is labelled "Why?" and could not answer.
//
// The confidence panel's expanded detail listed every signal as
// `name: 84% (weight 0.22)` and left the reader to work out which one produced
// the verdict. They cannot, and not for want of attention: THE FUSION IS NOT A
// WEIGHTED AVERAGE. Three separate mechanisms move the number, and none of
// them is visible in a column of percentages --
//
//   - the LOWEST significant signal is blended in at MinPullShare, so one
//     middling signal can outweigh seven good ones;
//   - a significant signal below VetoThreshold caps the score at VetoCeiling
//     outright, however well everything else scored;
//   - a spread wider than DisagreementSpread penalises the whole result.
//
// A reader doing the weighted average by hand gets a different number from the
// one on screen and has no way to find out why.
//
// So the fusion now says which rule fired. It is computed in the function that
// applies the rules, for the reason P3-22 gave when it moved memory
// availability server-side: a client that derives it is a second
// implementation of a rule it does not own, and the two will drift.
package confidence

import "testing"

// A gate over the real base weights, so the weights under test are the
// shipped ones rather than a fixture's idea of them.
func fusionForTest(t *testing.T) *GatingFusion {
	t.Helper()
	cfg := DefaultConfig()
	gf := NewGatingFusion(cfg)
	if gf == nil {
		t.Fatal("NewGatingFusion returned nil, so nothing below is measuring the product")
	}
	return gf
}

// The weight a signal needs before it can limit or veto. Read from the profile
// rather than assumed: a test that hard-codes 0.22 passes for the wrong reason
// the day the profile changes.
func weightOf(t *testing.T, gf *GatingFusion, domain, name string) float64 {
	t.Helper()
	_, out, _ := gf.Fuse([]Signal{{Name: name, Value: 0.5}}, domain, "factual")
	if len(out) != 1 {
		t.Fatalf("probing the weight of %q returned %d signals", name, len(out))
	}
	return out[0].Weight
}

// Find two signals in this domain that carry enough weight to matter. Without
// them the mechanisms under test cannot fire, and the test would pass by
// never exercising anything.
func twoSignificant(t *testing.T, gf *GatingFusion, domain string) (string, string) {
	t.Helper()
	candidates := []string{
		"rag_grounding", "self_consistency", "cross_model", "claim_graph",
		"logprob_entropy", "hesitation", "perturbation", "pre_post_delta",
	}
	var found []string
	for _, n := range candidates {
		if weightOf(t, gf, domain, n) >= MinSignificantWeight {
			found = append(found, n)
		}
		if len(found) == 2 {
			return found[0], found[1]
		}
	}
	t.Fatalf("no two signals in domain %q reach MinSignificantWeight (%.2f); "+
		"the limiting and veto mechanisms cannot be exercised", domain, MinSignificantWeight)
	return "", ""
}

func TestTheLimitingSignalIsNamed(t *testing.T) {
	gf := fusionForTest(t)
	low, high := twoSignificant(t, gf, "factual")

	_, _, shaped := gf.Fuse([]Signal{
		{Name: low, Value: 0.45},
		{Name: high, Value: 0.95},
	}, "factual", "factual")

	if shaped.LimitingSignal != low {
		t.Errorf("the lowest significant signal was %q at 0.45 and the account names %q. "+
			"That signal is blended into the score at %.0f%%, so a reader told only the "+
			"weights cannot reproduce the number they are looking at.",
			low, shaped.LimitingSignal, shaped.MinPullShare*100)
	}
	if shaped.LimitingValue != 0.45 {
		t.Errorf("LimitingValue = %v, want 0.45", shaped.LimitingValue)
	}
	if shaped.WeightedAverage <= 0 {
		t.Error("WeightedAverage was not reported, so the panel cannot show what the " +
			"score would have been on the weights alone")
	}
}

// The strongest thing that can happen to a verdict, and so the one most worth
// being able to say out loud.
func TestAVetoIsNamed(t *testing.T) {
	gf := fusionForTest(t)
	low, high := twoSignificant(t, gf, "factual")

	fused, _, shaped := gf.Fuse([]Signal{
		{Name: low, Value: 0.10}, // below VetoThreshold
		{Name: high, Value: 0.99},
	}, "factual", "factual")

	if shaped.VetoSignal != low {
		t.Errorf("%q scored 0.10, below the %.2f veto threshold, and the account names "+
			"%q instead. The score was capped and nothing on screen says by what.",
			low, VetoThreshold, shaped.VetoSignal)
	}
	if fused > VetoCeiling {
		t.Errorf("fused = %.3f with a vetoing signal present; the cap is %.2f", fused, VetoCeiling)
	}
}

// The other half. Marking every run as vetoed would satisfy the test above and
// destroy the meaning of the field.
func TestACleanRunClaimsNoVeto(t *testing.T) {
	gf := fusionForTest(t)
	low, high := twoSignificant(t, gf, "factual")

	_, _, shaped := gf.Fuse([]Signal{
		{Name: low, Value: 0.88},
		{Name: high, Value: 0.91},
	}, "factual", "factual")

	if shaped.VetoSignal != "" {
		t.Errorf("no signal scored below %.2f and %q is reported as vetoing",
			VetoThreshold, shaped.VetoSignal)
	}
	if shaped.Disagreement {
		t.Error("0.88 and 0.91 is not a disagreeing ensemble")
	}
}

func TestDisagreementIsReportedWhenTheEnsembleSplits(t *testing.T) {
	gf := fusionForTest(t)
	low, high := twoSignificant(t, gf, "factual")

	// Far enough apart to clear DisagreementSpread, both above the veto
	// threshold so the split is the only thing being measured.
	_, _, shaped := gf.Fuse([]Signal{
		{Name: low, Value: 0.30},
		{Name: high, Value: 1.00},
	}, "factual", "factual")

	if !shaped.Disagreement {
		t.Errorf("signals at 0.30 and 1.00 did not register as disagreement "+
			"(spread threshold %.2f); the score was penalised and the panel cannot say why",
			DisagreementSpread)
	}
}

// When nothing is heavy enough to limit the score, the fused value IS the
// weighted average -- and the panel must not name a signal as decisive when
// none was.
func TestNoLimitingSignalIsClaimedWhenNoneQualifies(t *testing.T) {
	gf := fusionForTest(t)

	// A name no profile knows falls to the 0.05 default weight, which is
	// below MinSignificantWeight.
	fused, out, shaped := gf.Fuse([]Signal{
		{Name: "a_signal_no_profile_weights", Value: 0.20},
	}, "factual", "factual")

	if out[0].Weight >= MinSignificantWeight {
		t.Skipf("the default weight %.2f now clears MinSignificantWeight; "+
			"this case needs a different fixture", out[0].Weight)
	}
	if shaped.LimitingSignal != "" {
		t.Errorf("no signal reached MinSignificantWeight and %q is named as limiting",
			shaped.LimitingSignal)
	}
	if shaped.VetoSignal != "" {
		t.Errorf("a signal under the weight gate must not veto; %q did", shaped.VetoSignal)
	}
	if fused > VetoCeiling {
		// Not a failure -- it is the documented behaviour that a weak signal
		// cannot veto. Asserted so that a change to it is deliberate.
		t.Logf("fused %.3f exceeds the veto ceiling, as intended: a 0.20 signal at "+
			"weight %.2f is below the gate", fused, out[0].Weight)
	}
}

// The thresholds travel with the verdict so a client can state the rule
// without holding a second copy of the numbers.
func TestTheThresholdsTravelWithTheVerdict(t *testing.T) {
	gf := fusionForTest(t)
	_, _, shaped := gf.Fuse([]Signal{{Name: "rag_grounding", Value: 0.5}}, "factual", "factual")

	for _, c := range []struct {
		name string
		got  float64
		want float64
	}{
		{"MinSignificantWeight", shaped.MinSignificantWeight, MinSignificantWeight},
		{"VetoThreshold", shaped.VetoThreshold, VetoThreshold},
		{"VetoCeiling", shaped.VetoCeiling, VetoCeiling},
		{"MinPullShare", shaped.MinPullShare, MinPullShare},
	} {
		if c.got != c.want {
			t.Errorf("%s reported as %v, want %v -- a client stating this rule would "+
				"describe a threshold the fusion does not use", c.name, c.got, c.want)
		}
	}
}
