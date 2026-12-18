// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package config

import "testing"

// FINISH.md GATE-CONTRACT. `security.classification` in config.toml was
// validated against a SEVENTH hand-maintained copy of the marking vocabulary --
// a map literal inside Validate() -- and that copy disagreed with the other six
// in both directions:
//
//   * it spelled the top level "TOP SECRET", with a SPACE. Every other layer
//     uses the token `TOP_SECRET`: routingapi.ValidClassificationLevels,
//     security.ValidClassificationValues, openapi.yaml, the generated
//     TypeScript. So the canonical spelling was REJECTED by the config loader,
//     and an operator who wrote the value their server accepts on every request
//     got "invalid classification".
//   * it had no FOUO, which chat.ValidClassifications persists,
//     storage.validClassificationFloors accepts as a project floor and
//     routingapi accepts on the wire.
//
// The copy is unavoidable here -- internal/security imports internal/config, so
// this package cannot call ParseClassification -- so it is a package-level var
// instead, registered in .github/scripts/check-contract-enums.mjs as an EXACT
// copy of routingapi.ValidClassificationLevels. That gate is what stops it
// drifting again; these tests are what fail if the behaviour is reverted.

func configWithClassification(marking string) *Config {
	c := Default()
	c.Security.Classification = marking
	return c
}

func TestConfigAcceptsEveryCanonicalMarking(t *testing.T) {
	for marking := range ValidConfigClassifications {
		t.Run(marking, func(t *testing.T) {
			if err := configWithClassification(marking).Validate(); err != nil {
				t.Fatalf("security.classification = %q was refused: %v\n"+
					"This is the marking vocabulary the rest of the product accepts. A config "+
					"that cannot name what the server accepts is FINISH.md GATE-CONTRACT's "+
					"defect class pointed at the operator.", marking, err)
			}
		})
	}
}

// The two that were actually broken, named explicitly so a reader of a future
// failure sees the defect rather than a table index.
func TestConfigAcceptsTheCanonicalTopSecretToken(t *testing.T) {
	if err := configWithClassification("TOP_SECRET").Validate(); err != nil {
		t.Fatalf("TOP_SECRET refused: %v — this is the token openapi.yaml publishes", err)
	}
	if err := configWithClassification("FOUO").Validate(); err != nil {
		t.Fatalf("FOUO refused: %v — chat.ValidClassifications persists it", err)
	}
}

// Nothing that used to work stopped working. The old literal spelled it with a
// space, and an operator's existing config.toml must keep loading.
func TestConfigStillAcceptsTheSpacedAndLowercaseSpellings(t *testing.T) {
	for _, marking := range []string{"TOP SECRET", "top secret", "top_secret", "  Unclassified  "} {
		if err := configWithClassification(marking).Validate(); err != nil {
			t.Errorf("security.classification = %q was refused: %v", marking, err)
		}
	}
}

// The negative arm. Without it every test above passes for a validator that
// accepts anything, which is the P0-88 shape: an assertion that cannot fail.
func TestConfigStillRefusesAnInventedMarking(t *testing.T) {
	if err := configWithClassification("COSMIC_TOP_SECRET").Validate(); err == nil {
		t.Fatal("an invented marking was accepted; the validation no longer validates")
	}
}
