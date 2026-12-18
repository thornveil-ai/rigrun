package chat

import (
	"strings"
	"testing"
)

// A conversation is named by what it is about.
//
// Title was set once at creation and never again, so every conversation kept
// the string "New conversation" forever. The sidebar renders Title, so eighty
// conversations were eighty identical rows separated only by a relative
// timestamp — and a build that had run for an hour could not be found again
// after navigating away from it. Reported as "i left the chat and its gone".
// Nothing was gone; it was unfindable, which amounts to the same thing.
func TestDisplayTitle(t *testing.T) {
	cases := []struct {
		name, stored, preview, want string
	}{
		{
			name:    "the reported case",
			stored:  "New conversation",
			preview: `Add a "diff" subcommand to the tessera CLI that compares two receipt files`,
			want:    `Add a "diff" subcommand to the tessera CLI that compares...`,
		},
		{
			name:    "short preview is kept whole",
			stored:  "New conversation",
			preview: "does Clamp handle lo greater than hi?",
			want:    "does Clamp handle lo greater than hi?",
		},
		{
			// A title somebody chose is never overwritten.
			name:    "a real title wins",
			stored:  "Interpreter work",
			preview: "Build a complete Go implementation of a small programming language",
			want:    "Interpreter work",
		},
		{
			name:    "no messages yet",
			stored:  "New conversation",
			preview: "",
			want:    "New conversation",
		},
		{
			// Newlines would otherwise render as a run of spaces in the sidebar.
			name:    "whitespace is collapsed",
			stored:  "",
			preview: "line one\n\nline two",
			want:    "line one line two",
		},
	}
	for _, c := range cases {
		if got := displayTitle(c.stored, c.preview); got != c.want {
			t.Errorf("%s: displayTitle(%q, %q) = %q, want %q", c.name, c.stored, c.preview, got, c.want)
		}
	}

	// Two different builds must not truncate to the same row. This is the whole
	// point: the failure was rows that looked alike.
	a := displayTitle("New conversation", "Build a complete Go implementation of a small programming language: a lexer")
	b := displayTitle("New conversation", "Build a complete Go static site generator: a config loader reading TOML")
	if a == b {
		t.Errorf("two different goals produced the same sidebar row: %q", a)
	}
}

// And the list actually uses it.
//
// The unit test above passes with the call site unwired — verified by removing
// it — which is the same shape of hole that shipped twice already today: a
// correct helper nothing calls. This drives ListConversations and reads the
// title a sidebar would render.
func TestListConversationsUsesDisplayTitle(t *testing.T) {
	store, err := NewChatStoreWithDir(t.TempDir())
	if err != nil {
		t.Fatalf("store: %v", err)
	}

	conv := &Conversation{
		ID:    "conv_test1",
		Title: defaultConversationTitle,
		Model: "auto",
	}
	msgs := []*Message{{
		ID:      "m1",
		Role:    RoleUser,
		Content: MessageContent{Type: "text", Text: `Add a "diff" subcommand to the tessera CLI`},
	}}
	if err := store.SaveConversation(conv, msgs); err != nil {
		t.Fatalf("save: %v", err)
	}

	page, err := store.ListConversations("", PageCursor{}, false)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(page.Items) == 0 {
		t.Fatal("the conversation did not come back from the list")
	}

	got := page.Items[0].Title
	if got == defaultConversationTitle {
		t.Errorf("the list still returns %q, so every row in the sidebar reads the same "+
			"and a running build cannot be found again", got)
	}
	if !strings.Contains(got, "diff") {
		t.Errorf("title = %q, want it named after the request", got)
	}
}
