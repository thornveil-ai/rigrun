// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package security

import (
	"errors"
	"io"
	"testing"
)

// FINISH.md P0-260 -- THE SITE THE ROW DOES NOT NAME AND SHOULD HAVE NAMED FIRST.
//
// The row enumerates eight id minters. generateUniqueNonce is not an id minter,
// it sits in the same sweep, and it was the most dangerous of the lot.
//
// It used to answer an entropy failure by filling the random half of an AES-GCM
// nonce with counter-derived bytes, under the comment
//
//	"If random fails, use counter only (still unique but less ideal)"
//
// Three facts make that false rather than merely weak, and all three are
// readable in this package:
//
//  1. e.nonceCounter is a plain in-memory field, set to 0 by every
//     NewEncryptionManager (encrypt.go :137 and :168). Nothing persists it.
//  2. e.usedNonces is an in-memory map with the same lifetime, so the
//     "defense in depth" duplicate check cannot see a previous process either.
//  3. With the fallback engaged the WHOLE nonce is a function of that counter.
//
// Together: two runs of the server against one key emit byte-identical nonces
// in the same order. A repeated nonce under one AES-GCM key is not a degraded
// property. It leaks the XOR of the two plaintexts and permits recovery of the
// GHASH authentication subkey, so confidentiality and integrity fail together.
//
// TestNonceIsNotDeterministicAcrossProcessRestarts is the one that matters: it
// does not simulate anything, it builds two managers the way two process starts
// do and compares their first nonces.

var errNoNonceEntropy = errors.New("simulated entropy source failure")

func failNonceEntropy(t *testing.T) {
	t.Helper()
	orig := randReader
	t.Cleanup(func() { randReader = orig })
	randReader = func() io.Reader {
		return readerFunc(func([]byte) (int, error) { return 0, errNoNonceEntropy })
	}
}

type readerFunc func([]byte) (int, error)

func (f readerFunc) Read(p []byte) (int, error) { return f(p) }

// TestGenerateUniqueNonceRefusesWhenEntropyFails is the direct assertion.
// Restoring the counter-only fallback makes this fail with a nonce returned and
// a nil error.
func TestGenerateUniqueNonceRefusesWhenEntropyFails(t *testing.T) {
	em := &EncryptionManager{usedNonces: make(map[string]bool)}

	failNonceEntropy(t)

	nonce, err := em.generateUniqueNonce()
	if err == nil {
		t.Fatalf("generateUniqueNonce returned %x and a nil error while the entropy source was "+
			"failing. Under AES-GCM that nonce is a deterministic function of an in-memory counter "+
			"that restarts at 1 on every process start.", nonce)
	}
	if nonce != nil {
		t.Errorf("a nonce was returned alongside the error: %x", nonce)
	}
	if !errors.Is(err, errNoNonceEntropy) {
		t.Errorf("error does not wrap the underlying failure: %v", err)
	}
}

// TestNonceIsNotDeterministicAcrossProcessRestarts is the consequence, and it
// needs no injection at all -- it builds two managers the way two process
// starts do. With the counter-only fallback restored AND entropy failing, both
// managers produce the same first nonce. With entropy working, the random tail
// separates them, which is what this asserts.
//
// It is written as a restart test rather than a "two calls differ" test on
// purpose: the removed fallback WAS unique within one process (the counter
// increments), so a same-process test would have passed with the defect in
// place and certified it.
func TestNonceIsNotDeterministicAcrossProcessRestarts(t *testing.T) {
	first := &EncryptionManager{usedNonces: make(map[string]bool)}
	second := &EncryptionManager{usedNonces: make(map[string]bool)}

	a, err := first.generateUniqueNonce()
	if err != nil {
		t.Fatalf("first manager: %v", err)
	}
	b, err := second.generateUniqueNonce()
	if err != nil {
		t.Fatalf("second manager: %v", err)
	}

	if string(a) == string(b) {
		t.Fatalf("two freshly constructed EncryptionManagers produced the SAME first nonce %x.\n\n"+
			"nonceCounter starts at 0 in both, so any nonce derived only from it repeats on every "+
			"process start. A repeated AES-GCM nonce under one key leaks plaintext XOR and the "+
			"GHASH authentication subkey.", a)
	}
	if len(a) != NonceSize || len(b) != NonceSize {
		t.Fatalf("nonce sizes %d and %d; want %d", len(a), len(b), NonceSize)
	}

	// The counter half is expected to match -- that is its job. The point is
	// that the RANDOM half does not, and it is the random half the fallback
	// used to overwrite.
	if NonceSize > 8 && string(a[8:]) == string(b[8:]) {
		t.Fatalf("the random tail of two fresh managers' nonces is identical (%x). "+
			"That is the counter-only fallback's signature.", a[8:])
	}
	t.Logf("counter halves %x / %x, random tails %x / %x", a[:8], b[:8], a[8:], b[8:])
}

// TestTwoProcessStartsWithNoEntropyDoNotAgreeOnANonce is the falsification that
// closes the loop, and it is the one that fails for the RIGHT reason when the
// counter-only fallback comes back.
//
// The test above runs with entropy working, so it demonstrates the shape (the
// counter halves of two fresh managers ARE identical) without driving the
// defect. This one drives it: two freshly constructed managers, entropy
// failing, exactly the state two process restarts on a broken machine are in.
//
// Fixed:    both refuse, nothing is encrypted, nothing repeats.
// Defective: both answer, and they answer with the SAME BYTES.
func TestTwoProcessStartsWithNoEntropyDoNotAgreeOnANonce(t *testing.T) {
	failNonceEntropy(t)

	first := &EncryptionManager{usedNonces: make(map[string]bool)}
	second := &EncryptionManager{usedNonces: make(map[string]bool)}

	a, errA := first.generateUniqueNonce()
	b, errB := second.generateUniqueNonce()

	if errA == nil || errB == nil {
		t.Fatalf("two fresh EncryptionManagers answered with no entropy: %x and %x.\n\n"+
			"If those two are equal, that is nonce reuse across a process restart under one AES-GCM "+
			"key -- the failure that leaks plaintext XOR and the GHASH authentication subkey. The "+
			"counter-only fallback made them equal by construction.", a, b)
	}
	if a != nil || b != nil {
		t.Errorf("nonces returned alongside the errors: %x, %x", a, b)
	}
}
