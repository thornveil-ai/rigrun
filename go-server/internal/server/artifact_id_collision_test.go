// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

func TestArtifactIDCollision_TwoArtifactsInOneChatAndAcrossTwoChatsNeverCollide(t *testing.T) {
	t.Parallel()

	s, convA := setupArtifactVersionServer(t)
	createdB, err := s.chatService.CreateConversation(testArtifactUser, chat.CreateConversationRequest{
		Title:          "Second conversation",
		Model:          "test-model",
		Classification: "unclassified",
	})
	if err != nil {
		t.Fatalf("CreateConversation(convB): %v", err)
	}
	convB := createdB.ID

	const nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90"

	// 1. Two artifacts in ONE turn that both copy the prompt's `art_app_main` id
	//    must persist as 2 distinct non-placeholder artifacts.
	sameTurn := artifactBlock("art_app_main", nonce, "html", "dice_roller.html", "Dice Roller", "<html>dice v1</html>") +
		artifactBlock("art_app_main", nonce, "css", "styles.css", "Styles", "body { margin: 0; }")
	streamTurn(t, s, convA, nonce, sameTurn)

	artsA, err := s.chatService.GetConversationArtifacts(testArtifactUser, convA)
	if err != nil {
		t.Fatalf("GetConversationArtifacts(convA): %v", err)
	}
	if len(artsA) != 2 {
		t.Fatalf("two artifacts in one turn with id=art_app_main collided: got %d artifact(s), want 2", len(artsA))
	}
	if artsA[0].ID == "art_app_main" || artsA[1].ID == "art_app_main" {
		t.Errorf("prompt placeholder id 'art_app_main' was stored verbatim: %q, %q", artsA[0].ID, artsA[1].ID)
	}
	if artsA[0].ID == artsA[1].ID {
		t.Errorf("two distinct files in convA received identical artifact ID %q", artsA[0].ID)
	}

	// 2. A second turn in convA emitting a DIFFERENT file (`pomodoro.html`) while
	//    again copying `art_app_main` must create a 3rd artifact rather than
	//    overwriting `dice_roller.html`, whereas re-emitting `dice_roller.html`
	//    revises `dice_roller.html` to v2.
	streamTurn(t, s, convA, nonce, artifactBlock(
		"art_app_main", nonce, "html", "pomodoro.html", "Pomodoro Timer", "<html>pomodoro</html>"))
	streamTurn(t, s, convA, nonce, artifactBlock(
		"art_app_main", nonce, "html", "dice_roller.html", "Dice Roller", "<html>dice v2</html>"))

	artsA, err = s.chatService.GetConversationArtifacts(testArtifactUser, convA)
	if err != nil {
		t.Fatalf("GetConversationArtifacts(convA) after turn 3: %v", err)
	}
	if len(artsA) != 3 {
		t.Fatalf("expected 3 distinct artifacts in convA after pomodoro + dice revision, got %d", len(artsA))
	}
	byPath := map[string]*chat.Artifact{}
	for _, a := range artsA {
		byPath[a.Path] = a
	}
	if got := byPath["dice_roller.html"]; got == nil || got.CurrentVersion != 2 {
		t.Errorf("dice_roller.html CurrentVersion = %v, want 2", got)
	}
	if got := byPath["pomodoro.html"]; got == nil || got.CurrentVersion != 1 {
		t.Errorf("pomodoro.html CurrentVersion = %v, want 1", got)
	}

	// 3. Two DIFFERENT chats (convA and convB) where the model picks the same
	//    custom slug (`art_dice_roller`) must receive distinct stored IDs so
	//    cross-chat galleries and client stores never collide.
	streamTurn(t, s, convA, nonce, artifactBlock(
		"art_dice_roller", nonce, "html", "roller_a.html", "Roller A", "<html>A</html>"))
	streamTurn(t, s, convB, nonce, artifactBlock(
		"art_dice_roller", nonce, "html", "roller_b.html", "Roller B", "<html>B</html>"))

	allUserArts, err := s.chatService.ListAllUserArtifacts(testArtifactUser, true)
	if err != nil {
		t.Fatalf("ListAllUserArtifacts: %v", err)
	}
	seenGlobalIDs := map[string]string{}
	for _, row := range allUserArts {
		if prevConv, exists := seenGlobalIDs[row.Artifact.ID]; exists {
			t.Errorf("cross-chat artifact ID collision on %q between %s and %s",
				row.Artifact.ID, prevConv, row.ConversationID)
		}
		seenGlobalIDs[row.Artifact.ID] = row.ConversationID
	}
}

func TestArtifactIDCollision_ExplicitRevisionUpdatesSameArtifact(t *testing.T) {
	t.Parallel()

	s, convA := setupArtifactVersionServer(t)
	const nonce = "a1b2c3d4e5f60718293a4b5c6d7e8f90"

	streamTurn(t, s, convA, nonce, artifactBlock(
		"art_app_main", nonce, "html", "report.html", "Report", "<html>v1</html>"))
	arts1, err := s.chatService.GetConversationArtifacts(testArtifactUser, convA)
	if err != nil {
		t.Fatalf("GetConversationArtifacts(v1): %v", err)
	}
	if len(arts1) != 1 {
		t.Fatalf("expected 1 artifact after initial emit, got %d", len(arts1))
	}
	firstID := arts1[0].ID

	streamTurn(t, s, convA, nonce, artifactBlock(
		firstID, nonce, "html", "report.html", "Report", "<html>v2</html>"))
	arts2, err := s.chatService.GetConversationArtifacts(testArtifactUser, convA)
	if err != nil {
		t.Fatalf("GetConversationArtifacts(v2): %v", err)
	}
	if len(arts2) != 1 {
		t.Fatalf("expected revision to keep 1 artifact, got %d", len(arts2))
	}
	if arts2[0].ID != firstID {
		t.Errorf("revision minted new ID %q, want %q", arts2[0].ID, firstID)
	}
	if arts2[0].CurrentVersion != 2 {
		t.Errorf("CurrentVersion = %d, want 2", arts2[0].CurrentVersion)
	}
}
