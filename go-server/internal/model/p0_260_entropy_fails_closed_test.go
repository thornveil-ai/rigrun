// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package model

import (
	"errors"
	"strings"
	"testing"
)

// FINISH.md P0-260 -- THE ALL-ZERO ID CLASS.
//
// generateID and generateConversationID used to read
//
//	rand.Read(bytes)
//
// with the error DISCARDED. Go's crypto/rand leaves the destination buffer
// untouched when Read fails, and make([]byte, 8) is already zeroed, so the
// minted id was the CONSTANT "msg_0000000000000000" / "conv_0000000000000000"
// -- identical for every entity minted while the entropy source was down.
//
// That is strictly worse than the timestamp fallbacks elsewhere in this sweep.
// A timestamp id is guessable; a constant id COLLIDES. Two messages with the
// same id overwrite each other in any map or on-disk store keyed on it, so this
// was a data-corruption bug wearing a predictability bug's clothes.
//
// These tests are only possible because randRead is a seam. Without it the
// fail-closed behaviour could be asserted by reading the source and no other
// way, and a test that reads source proves the code SAYS the right thing.

var errNoEntropy = errors.New("simulated entropy source failure")

func failEntropy(t *testing.T) {
	t.Helper()
	orig := randRead
	t.Cleanup(func() { randRead = orig })
	randRead = func(b []byte) (int, error) { return 0, errNoEntropy }
}

// TestMessageIDsDoNotCollideWhenEntropyFails is the collision assertion, and it
// is the one that names the actual defect. With the old body restored, both
// calls succeed and both return "msg_0000000000000000" -- the failure message
// prints them so the collision is visible in the output rather than argued in
// prose.
func TestMessageIDsDoNotCollideWhenEntropyFails(t *testing.T) {
	failEntropy(t)

	first, err1 := generateID()
	second, err2 := generateID()

	if err1 == nil || err2 == nil {
		t.Fatalf("entropy failed and generateID still answered: %q then %q. "+
			"If those two strings are equal, that is the P0-260 collision: every message "+
			"minted after an entropy failure shares one id.", first, second)
	}
	if first != "" || second != "" {
		t.Fatalf("ids returned alongside errors: %q, %q", first, second)
	}
	if !errors.Is(err1, errNoEntropy) {
		t.Errorf("error does not wrap the underlying failure: %v", err1)
	}
}

// TestConversationIDsDoNotCollideWhenEntropyFails is the same assertion for the
// conversation id, which is the one a store keys on.
func TestConversationIDsDoNotCollideWhenEntropyFails(t *testing.T) {
	failEntropy(t)

	first, err1 := generateConversationID()
	second, err2 := generateConversationID()

	if err1 == nil || err2 == nil {
		t.Fatalf("entropy failed and generateConversationID still answered: %q then %q. "+
			"Equal strings here mean one conversation silently overwrites the next.", first, second)
	}
	if first != "" || second != "" {
		t.Fatalf("ids returned alongside errors: %q, %q", first, second)
	}
}

// TestConstructorsRefuseWhenEntropyFails drives the exported entry points
// rather than the private minter, because the minter is not what a caller
// touches. NewConversation, NewMessage and the Add*Message helpers must all
// refuse, and must return a nil value so a caller that ignores the error cannot
// end up holding a zero-id entity.
func TestConstructorsRefuseWhenEntropyFails(t *testing.T) {
	failEntropy(t)

	if conv, err := NewConversation(); err == nil {
		t.Errorf("NewConversation succeeded with no entropy and returned id %q", conv.ID)
	} else if conv != nil {
		t.Errorf("NewConversation returned a non-nil conversation alongside its error")
	}

	if conv, err := NewConversationWithModel("gemma3:4b"); err == nil || conv != nil {
		t.Errorf("NewConversationWithModel did not fail closed: conv=%v err=%v", conv, err)
	}

	for name, fn := range map[string]func() (*Message, error){
		"NewMessage":          func() (*Message, error) { return NewMessage(RoleUser, "hi") },
		"NewUserMessage":      func() (*Message, error) { return NewUserMessage("hi") },
		"NewAssistantMessage": NewAssistantMessage,
		"NewSystemMessage":    func() (*Message, error) { return NewSystemMessage("hi") },
		"NewToolMessage":      func() (*Message, error) { return NewToolMessage("bash", "ok", true) },
	} {
		msg, err := fn()
		if err == nil {
			t.Errorf("%s succeeded with no entropy and returned id %q", name, msg.ID)
		}
		if msg != nil {
			t.Errorf("%s returned a non-nil message alongside its error", name)
		}
	}
}

// TestAddMessageHelpersDoNotAppendWhenEntropyFails pins the second half: a
// conversation must not grow a message it could not name.
func TestAddMessageHelpersDoNotAppendWhenEntropyFails(t *testing.T) {
	conv, err := NewConversation()
	if err != nil {
		t.Fatalf("NewConversation failed with a working entropy source: %v", err)
	}
	before := len(conv.Messages)

	failEntropy(t)

	if _, err := conv.AddUserMessage("hi"); err == nil {
		t.Error("AddUserMessage succeeded with no entropy")
	}
	if _, err := conv.AddAssistantMessage(); err == nil {
		t.Error("AddAssistantMessage succeeded with no entropy")
	}
	if _, err := conv.AddSystemMessage("sys"); err == nil {
		t.Error("AddSystemMessage succeeded with no entropy")
	}
	if _, err := conv.AddToolMessage("bash", "ok", true); err == nil {
		t.Error("AddToolMessage succeeded with no entropy")
	}
	if got := len(conv.Messages); got != before {
		t.Fatalf("conversation grew from %d to %d messages while every mint was failing", before, got)
	}
}

// TestIDsStillWorkNormally pins the success path. Without it, deleting the
// function bodies entirely would pass every test above.
func TestIDsStillWorkNormally(t *testing.T) {
	msg, err := NewUserMessage("hello")
	if err != nil {
		t.Fatalf("NewUserMessage failed with a working entropy source: %v", err)
	}
	if !strings.HasPrefix(msg.ID, "msg_") || len(msg.ID) != 20 {
		t.Fatalf("NewUserMessage minted %q; want a \"msg_\" prefix and 20 characters", msg.ID)
	}

	conv, err := NewConversation()
	if err != nil {
		t.Fatalf("NewConversation failed with a working entropy source: %v", err)
	}
	if !strings.HasPrefix(conv.ID, "conv_") || len(conv.ID) != 21 {
		t.Fatalf("NewConversation minted %q; want a \"conv_\" prefix and 21 characters", conv.ID)
	}

	other, err := NewConversation()
	if err != nil {
		t.Fatalf("second NewConversation failed: %v", err)
	}
	if conv.ID == other.ID {
		t.Fatalf("two conversations minted the same id %q", conv.ID)
	}
}
