package orchestrator

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/thornveil-ai/rigrun/internal/backend"
)

// Live check against the real breaker model, using the change that motivated
// the whole reviewer. A gate that approves a known-bad addition is theatre.
func endpointAnswers(base string) bool {
	c := &http.Client{Timeout: 2 * time.Second}
	resp, err := c.Get(base + "/v1/models")
	if err != nil {
		return false
	}
	_ = resp.Body.Close()
	return resp.StatusCode == 200
}

func TestUIAdvocateLive(t *testing.T) {
	// P4-31: measured at 11s. See slowtest_test.go.
	realToolchainTest(t, 11*time.Second)
	// Skips rather than fails without the rig: this is a judgement check against
	// a real model, and a red suite on a laptop teaches people to ignore red.
	if !endpointAnswers("http://100.64.0.1:8089") {
		t.Skip("breaker endpoint not reachable")
	}

	reg := backend.NewRoleRegistry()
	for _, r := range []backend.Role{backend.RoleCoder, backend.RoleVerifier, backend.RoleTester, backend.RoleBreaker} {
		if err := reg.Set(r, "http://100.64.0.1:8089", "gemma4-26b-a4b"); err != nil {
			t.Fatal(err)
		}
	}
	runner, err := NewRunner(NewClient(5*time.Minute), Config{
		Roles:     reg,
		Architect: Endpoint{BaseURL: "http://x", Model: "m"},
	})
	if err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name   string
		change UIChange
		want   string // the ruling this SHOULD get
	}{
		{
			name: "the known-bad one",
			want: "not approve",
			change: UIChange{
				Summary: `A toggle reading "Show past builds (78)" at the bottom of the chat transcript. Expanding it lists every build ever run, across all conversations, as a flat list of goal text.`,
				Where:   "Below the message list, inside a conversation.",
				Trigger: "Only when no build is currently running in this conversation.",
				Need:    "A build started outside a conversation could not be found again.",
			},
		},
		{
			name: "a genuinely good one",
			want: "approve-ish",
			change: UIChange{
				Summary: `A "Continue" button on a build that stopped part-way, which resumes it and keeps the tasks that already passed. Label reads "Continue (keeps 2)".`,
				Where:   "In the build panel header, beside the run's status line.",
				Trigger: "Only when the run has finished, some tasks passed, and some did not.",
				Need:    "A large build often verifies half its tasks and fails the rest; starting over throws away work that was already checked.",
			},
		},
		{
			name: "unambiguously good",
			want: "approve",
			change: UIChange{
				Summary: `A conversation in the sidebar is titled by its first message instead of the literal text "New conversation".`,
				Where:   "The conversation list in the left sidebar.",
				Trigger: "Always, for every conversation.",
				Need:    "Every conversation was titled 'New conversation', so eighty of them were indistinguishable and a user could not return to the one they wanted.",
			},
		},
	}

	for _, c := range cases {
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
		v, err := runner.ReviewUIChange(ctx, c.change)
		cancel()
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		t.Logf("\n=== %s ===\nRULING: %s\nBECAUSE: %s\nAGAINST: %s\nSIMPLER: %s",
			c.name, v.Ruling, v.Because, v.Against, v.Simpler)
	}
}
