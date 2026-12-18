// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import (
	"context"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

func TestGenerateFollowUpQuestionsParsesObjectAndArrayForms(t *testing.T) {
	digests := []Digest{{Name: "Mirror", Summary: "6.5 m"}}

	cases := []struct {
		name string
		resp string
	}{
		{
			name: "FollowUpData questions wrapper",
			resp: `{"questions":[{"question":"How was the beryllium polished?","rationale":"r","depth":"standard"}]}`,
		},
		{
			name: "single array-valued object key",
			resp: `{"follow_up_questions":[{"question":"How was the beryllium polished?","rationale":"r","depth":"standard"},{"question":"   ","rationale":"blank","depth":"quick"}]}`,
		},
		{
			name: "bare array",
			resp: `[{"question":"How was the beryllium polished?","rationale":"r","depth":"standard"}]`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := &Pipeline{
				PlanningModel: "m",
				Chat: func(_ context.Context, _ string, _ []llm.Message, _ *llm.Options, _ string) (string, error) {
					return tc.resp, nil
				},
			}
			got := p.generateFollowUpQuestions(context.Background(), "JWST mirror", digests)
			if len(got) != 1 || got[0].Question != "How was the beryllium polished?" {
				t.Fatalf("got %+v, want 1 question %q", got, "How was the beryllium polished?")
			}
		})
	}
}
