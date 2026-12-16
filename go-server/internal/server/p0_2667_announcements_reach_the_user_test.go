// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/research"
)

// FINISH.md P0-2667.
//
// The pipeline has 24 `p.emit(ProgressEvent{...})` sites. Five carry no Data,
// and those five are the PHASE ANNOUNCEMENTS -- the sentence the pipeline
// writes when it enters a stretch that produces nothing else until it
// finishes. The SSE handler dropped every Data-less event, so those were
// exactly the five that never reached anyone.
//
// The cases below are the real emit sites, copied from pipeline.go.
func announcementEvents() []research.ProgressEvent {
	return []research.ProgressEvent{
		{Phase: "plan", Status: "Creating research plan..."},
		{Phase: "report", Status: "Writing research report..."},
		{Phase: "plan", Status: "Generating research strategy..."},
		{Phase: "plan", Status: "Wave 2: Creating plan..."},
	}
}

func TestP0_2667_AnnouncementsAreNotDropped(t *testing.T) {
	for _, ev := range announcementEvents() {
		name, payload, ok := researchAnnouncementFrame(ev)
		if !ok {
			t.Errorf("announcement %q (phase %q) was dropped; it is the only thing said during that phase", ev.Status, ev.Phase)
			continue
		}
		if payload.Status != ev.Status {
			t.Errorf("status %q did not survive the frame: got %q", ev.Status, payload.Status)
		}
		if payload.Phase != ev.Phase {
			t.Errorf("phase %q did not survive the frame: got %q", ev.Phase, payload.Phase)
		}
		// The name MUST be research_progress. mapPhaseToSSEEvent would send
		// the "plan" announcements as research_plan, whose renderer arm is
		// setPlan -> data.sub_topics.map(...), and a status-only body throws
		// there. This is the obvious fix measured against the consumer.
		if name != "research_progress" {
			t.Errorf("announcement %q was framed as %q; the renderer's %s arm reads fields this payload does not have", ev.Status, name, name)
		}
		if got := mapPhaseToSSEEvent(ev.Phase); got == name && ev.Phase == "plan" {
			t.Errorf("guard is inert: mapPhaseToSSEEvent(%q) already returns %q", ev.Phase, name)
		}
		// It has to marshal to a JSON OBJECT -- that was the handler's stated
		// reason for dropping it.
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("announcement payload will not marshal: %v", err)
		}
		if len(b) == 0 || b[0] != '{' {
			t.Errorf("announcement payload is not a JSON object: %s", b)
		}
	}
}

// An announcement with nothing to say is still dropped: `data: {"phase":"x",
// "status":""}` is noise, not progress.
func TestP0_2667_EmptyAnnouncementIsStillDropped(t *testing.T) {
	if _, _, ok := researchAnnouncementFrame(research.ProgressEvent{Phase: "plan", Status: "   "}); ok {
		t.Error("an announcement with no text was forwarded")
	}
}

func TestSearchProgressFrameCarriesItsStatus(t *testing.T) {
	payload := progressPayload(research.ProgressEvent{
		Phase:  "search",
		Status: "Searching... 13/20 queries, 116 results",
		Data: research.SearchProgressData{
			Phase:            "search",
			QueriesCompleted: 13,
			QueriesTotal:     20,
			SourcesFound:     116,
		},
	})
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal progressPayload: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal progressPayload: %v", err)
	}
	if decoded["status"] != "Searching... 13/20 queries, 116 results" {
		t.Errorf("status = %v, want %q", decoded["status"], "Searching... 13/20 queries, 116 results")
	}
	if decoded["queries_completed"] != float64(13) {
		t.Errorf("queries_completed = %v, want 13", decoded["queries_completed"])
	}
}
