// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package files

import (
	"errors"
	"strings"
	"testing"
	"time"
)

// FINISH.md P0-250 -- A RANDOM ID FAILS CLOSED WHEN ENTROPY FAILS.
//
// GenerateFileID used to answer a crypto/rand failure with
//
//	return "file_" + hex.EncodeToString([]byte(fmt.Sprintf("%016x", time.Now().UnixNano())))
//
// which mints a GUESSABLE id at the one moment the system has said it cannot
// provide an unguessable one. A file id is the capability here -- it is the
// whole of the URL that downloads, text-extracts and deletes an upload -- so a
// timestamp id is enumerable by anyone who knows roughly when a file was
// uploaded.
//
// These two tests fail if the fallback comes back, in both of the ways it could:
// as any successful return at all, and as a return whose bytes are derived from
// the clock.

var errNoEntropy = errors.New("simulated entropy source failure")

// TestGenerateFileIDRefusesWhenEntropyFails is the direct assertion: no id, and
// an error that names the cause. Restoring the old fallback makes this fail,
// because the old code returned a non-empty id and a nil error.
func TestGenerateFileIDRefusesWhenEntropyFails(t *testing.T) {
	orig := randRead
	t.Cleanup(func() { randRead = orig })
	randRead = func(b []byte) (int, error) { return 0, errNoEntropy }

	id, err := GenerateFileID()
	if err == nil {
		t.Fatalf("GenerateFileID returned id %q and a nil error while crypto/rand was failing. "+
			"That is the P0-250 defect: a predictable id minted at the exact moment the system "+
			"reported it could not produce an unpredictable one.", id)
	}
	if id != "" {
		t.Errorf("GenerateFileID returned id %q alongside its error. A caller that ignores the "+
			"error must not end up with a usable-looking id.", id)
	}
	if !errors.Is(err, errNoEntropy) {
		t.Errorf("the error does not wrap the underlying failure: %v", err)
	}
}

// TestGenerateFileIDDoesNotDeriveFromTheClock is the SECOND direction, and it is
// the one that survives a fallback rewritten to use some other clock-shaped
// source. Two calls straddling a measurable wall-clock gap, with entropy
// failing, must produce nothing at all -- not two ids that differ only by the
// time between them.
func TestGenerateFileIDDoesNotDeriveFromTheClock(t *testing.T) {
	orig := randRead
	t.Cleanup(func() { randRead = orig })
	randRead = func(b []byte) (int, error) { return 0, errNoEntropy }

	first, err1 := GenerateFileID()
	time.Sleep(2 * time.Millisecond)
	second, err2 := GenerateFileID()

	if err1 == nil || err2 == nil {
		t.Fatalf("entropy failed and GenerateFileID still answered: %q then %q. "+
			"A time-derived id is exactly what the old fallback produced, and two calls two "+
			"milliseconds apart are enough to show the derivation.", first, second)
	}
	if first != "" || second != "" {
		t.Fatalf("ids were returned despite the errors: %q, %q", first, second)
	}
}

// TestGenerateFileIDStillWorksNormally pins the other half: the fail-closed
// change must not have broken the success path. Without this, deleting the
// entire function body would pass both tests above.
func TestGenerateFileIDStillWorksNormally(t *testing.T) {
	id, err := GenerateFileID()
	if err != nil {
		t.Fatalf("GenerateFileID failed with a working entropy source: %v", err)
	}
	if !strings.HasPrefix(id, "file_") || len(id) != 21 {
		t.Fatalf("GenerateFileID returned %q; want a \"file_\" prefix and 21 characters", id)
	}
}
