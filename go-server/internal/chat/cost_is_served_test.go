// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

// FINISH.md P3-3220 -- "the canonical cost table has zero production
// callers, so P3-1892's taken decision does not yet describe a working
// product."
//
// CalculateCost, GetModelPricing and IsFreeTier were reachable only from
// service_test.go. The decision was DELETE the TypeScript table and keep this
// one -- which, executed literally, would have promoted a table nothing reads
// and left the footer showing nothing at all rather than the wrong zero it
// showed before. AddMessage is the production caller that closes the gap, and
// these are the cases that fail if it stops being one.

import "testing"

func strp(s string) *string { return &s }
func intp(i int) *int       { return &i }

func TestAddMessagePricesTheTurnServerSide(t *testing.T) {
	t.Parallel()

	svc := setupTestService(t)
	conv := createTestConversation(t, svc, "user1")

	// 3,200 prompt + 1,936 completion on a priced model.
	// sonnet: 300c/1M in, 1500c/1M out -> 0.96 + 2.904 = 3.864 cents.
	msg, err := svc.AddMessage("user1", conv.ID, AddMessageRequest{
		Role:         RoleAssistant,
		Content:      MessageContent{Type: "text", Text: "42."},
		Model:        strp("sonnet"),
		TokensInput:  intp(3200),
		TokensOutput: intp(1936),
	})
	if err != nil {
		t.Fatalf("AddMessage: %v", err)
	}
	if msg.Cost == nil {
		t.Fatal("a priced model produced no cost -- the table has no production caller again")
	}
	if diff := *msg.Cost - 3.864; diff > 1e-9 || diff < -1e-9 {
		t.Errorf("cost = %f, want 3.864", *msg.Cost)
	}
}

// The P0-217 defect, at its new address. Billing only the completion half is
// what that row was filed about; here it would mean a cost of 2.904 instead
// of 3.864, i.e. short by the entire prompt.
func TestAddMessageBillsBothHalves(t *testing.T) {
	t.Parallel()

	svc := setupTestService(t)
	conv := createTestConversation(t, svc, "user1")

	msg, err := svc.AddMessage("user1", conv.ID, AddMessageRequest{
		Role:         RoleAssistant,
		Content:      MessageContent{Type: "text", Text: "42."},
		Model:        strp("sonnet"),
		TokensInput:  intp(3200),
		TokensOutput: intp(1936),
	})
	if err != nil {
		t.Fatalf("AddMessage: %v", err)
	}
	outputOnly := 1936.0 * 1500 / 1_000_000
	if msg.Cost != nil && *msg.Cost == outputOnly {
		t.Error("the prompt half is being discarded -- this is P0-217 at its new address")
	}
}

// A model this build cannot price reports NOTHING, never zero. Message.Cost is
// a *float64 for exactly this reason, and the client renders an absent cost as
// blank and a zero as free.
func TestAnUnpricedModelReportsNoCostRatherThanFree(t *testing.T) {
	t.Parallel()

	svc := setupTestService(t)
	conv := createTestConversation(t, svc, "user1")

	msg, err := svc.AddMessage("user1", conv.ID, AddMessageRequest{
		Role:         RoleAssistant,
		Content:      MessageContent{Type: "text", Text: "hi"},
		Model:        strp("some-model-nobody-priced"),
		TokensInput:  intp(100),
		TokensOutput: intp(100),
	})
	if err != nil {
		t.Fatalf("AddMessage: %v", err)
	}
	if msg.Cost != nil {
		t.Errorf("an unpriced model reported a cost of %f -- absent is the only honest answer", *msg.Cost)
	}
}

// A turn cancelled before the first token has no model and no counts. Nothing
// is known, so nothing is claimed.
func TestNoModelOrNoCountsMeansNoCost(t *testing.T) {
	t.Parallel()

	svc := setupTestService(t)
	conv := createTestConversation(t, svc, "user1")

	cases := []struct {
		name string
		req  AddMessageRequest
	}{
		{"no model", AddMessageRequest{
			Role: RoleAssistant, Content: MessageContent{Type: "text", Text: "x"},
			TokensInput: intp(10), TokensOutput: intp(10),
		}},
		{"no input count", AddMessageRequest{
			Role: RoleAssistant, Content: MessageContent{Type: "text", Text: "x"},
			Model: strp("sonnet"), TokensOutput: intp(10),
		}},
		{"no output count", AddMessageRequest{
			Role: RoleAssistant, Content: MessageContent{Type: "text", Text: "x"},
			Model: strp("sonnet"), TokensInput: intp(10),
		}},
	}

	for _, tc := range cases {
		msg, err := svc.AddMessage("user1", conv.ID, tc.req)
		if err != nil {
			t.Fatalf("%s: AddMessage: %v", tc.name, err)
		}
		if msg.Cost != nil {
			t.Errorf("%s: cost = %f, want none", tc.name, *msg.Cost)
		}
	}
}
