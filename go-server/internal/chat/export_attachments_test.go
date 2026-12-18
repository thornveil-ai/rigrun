// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// export_attachments_test.go - FINISH.md P3-122.
//
// "An export contains what the conversation contains, or names what it
// dropped."
//
// Two things were being dropped in silence.
//
//  1. ATTACHMENTS. A user attaches three PDFs and an image, exports to
//     Markdown, and gets a file with no trace that anything was ever attached.
//     Not a broken link, not a filename -- nothing. The row filed this as a
//     structural impossibility ("chat.MessageContent declares Type may be
//     "image" or "file" and provides no field to hold either"), and that
//     declaration IS a lie, but it is not where the data lives: attachments are
//     carried in Message.Metadata under "attachments", which is what
//     message-bubble.tsx renders from. So the JSON export has carried them
//     since 30C put Metadata on ExportMessage for P0-107 -- see
//     TestExportJSONCarriesAttachments, which pins that so it cannot regress.
//     Markdown carried nothing, and that is what is fixed here.
//
//  2. BRANCHES. Markdown walks the active path only. On a two-branch
//     conversation the JSON file has both answers and the Markdown file has
//     one, and nothing in the file, the dialog, or the filename says so. The
//     user picks a radio button labelled "Markdown" and loses half the
//     conversation with no signal.
//
// The fix for both is the same shape and it is not "put the bytes in the
// Markdown". A Markdown transcript is a readable rendering, not an archive;
// pasting base64 into it would produce a file that is worse at both jobs. What
// it must not do is stay quiet. So the export NAMES what it did not carry, and
// points at the format that did.

package chat

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// attachedConversation builds a conversation whose user turn carries two
// attachments in the same shape the desktop writes them
// (metadata.attachments[] of {fileId, name, mimeType, sizeBytes}), and whose
// assistant turn has TWO children -- a real branch point.
//
//	root(system)
//	  user "what is in these" [2 attachments]
//	    assistant "a manifest and a photo"   <- active
//	    assistant "I cannot open files"      <- the branch Markdown drops
func attachedConversation(t *testing.T) (*Conversation, []*Message) {
	t.Helper()
	now := time.Date(2026, 8, 1, 10, 0, 0, 0, time.UTC)

	rootID, userID, asstA, asstB := "msg_root", "msg_user", "msg_a", "msg_b"

	conv := &Conversation{
		ID:             "conv_attach",
		Title:          "Pier Sixteen Loading Plan",
		Model:          "test-model",
		Classification: "cui",
		CreatedAt:      now,
		UpdatedAt:      now,
		RootID:         rootID,
		ActivePath:     []string{rootID, userID, asstA},
	}

	attachments, err := json.Marshal(map[string]any{
		"attachments": []map[string]any{
			{"fileId": "file_manifest", "name": "pier-manifest.pdf", "mimeType": "application/pdf", "sizeBytes": 184320},
			{"fileId": "file_photo", "name": "berth-photo.png", "mimeType": "image/png", "sizeBytes": 921600},
		},
	})
	if err != nil {
		t.Fatalf("marshal attachments: %v", err)
	}

	ptr := func(s string) *string { return &s }
	messages := []*Message{
		{
			ID: rootID, ConversationID: conv.ID, Role: RoleSystem,
			Content:       MessageContent{Type: "text", Text: "You are terse."},
			ActiveChildID: ptr(userID), CreatedAt: now, Status: StatusDelivered,
		},
		{
			ID: userID, ConversationID: conv.ID, ParentID: ptr(rootID), Role: RoleUser,
			Content:       MessageContent{Type: "text", Text: "what is in these"},
			Metadata:      attachments,
			ActiveChildID: ptr(asstA), CreatedAt: now.Add(time.Minute), Status: StatusDelivered,
		},
		{
			ID: asstA, ConversationID: conv.ID, ParentID: ptr(userID), Role: RoleAssistant,
			Content:   MessageContent{Type: "text", Text: "a manifest and a photo"},
			CreatedAt: now.Add(2 * time.Minute), Status: StatusDelivered,
		},
		{
			ID: asstB, ConversationID: conv.ID, ParentID: ptr(userID), Role: RoleAssistant,
			Content:   MessageContent{Type: "text", Text: "I cannot open files"},
			CreatedAt: now.Add(3 * time.Minute), Status: StatusDelivered,
		},
	}
	return conv, messages
}

// TestExportJSONCarriesAttachments pins what 30C's P0-107 fix already bought.
//
// Before ExportMessage had a Metadata field, the JSON export dropped the
// attachment list on the floor along with everything else in metadata. It does
// not any more, and this test exists so that a future change to ExportMessage
// cannot quietly take it back -- the field is easy to look at and think
// "decoration".
func TestExportJSONCarriesAttachments(t *testing.T) {
	conv, messages := attachedConversation(t)

	data, err := ExportJSON(conv, messages)
	if err != nil {
		t.Fatalf("ExportJSON: %v", err)
	}

	var env ExportEnvelope
	if err := json.Unmarshal(data, &env); err != nil {
		t.Fatalf("unmarshal export: %v", err)
	}

	var found *ExportMessage
	var walk func([]ExportMessage)
	walk = func(nodes []ExportMessage) {
		for i := range nodes {
			if nodes[i].ID == "msg_user" {
				found = &nodes[i]
			}
			walk(nodes[i].Children)
		}
	}
	walk(env.Conversation.Messages)

	if found == nil {
		t.Fatal("the user turn is not in the export at all")
	}
	var meta struct {
		Attachments []struct {
			FileID    string `json:"fileId"`
			Name      string `json:"name"`
			MimeType  string `json:"mimeType"`
			SizeBytes int    `json:"sizeBytes"`
		} `json:"attachments"`
	}
	if err := json.Unmarshal(found.Metadata, &meta); err != nil {
		t.Fatalf("the exported message carries no readable metadata (%v); metadata was %q", err, string(found.Metadata))
	}
	if len(meta.Attachments) != 2 {
		t.Fatalf("want 2 attachments in the JSON export, got %d", len(meta.Attachments))
	}
	if meta.Attachments[0].Name != "pier-manifest.pdf" || meta.Attachments[1].Name != "berth-photo.png" {
		t.Fatalf("attachment names did not survive: %+v", meta.Attachments)
	}
	if meta.Attachments[0].SizeBytes != 184320 {
		t.Fatalf("attachment size did not survive: %+v", meta.Attachments[0])
	}
}

// TestExportMarkdownNamesAttachments: the Markdown transcript does not carry
// file bytes and should not pretend to, but it must not be silent about them.
func TestExportMarkdownNamesAttachments(t *testing.T) {
	conv, messages := attachedConversation(t)

	md, err := ExportMarkdown(conv, messages)
	if err != nil {
		t.Fatalf("ExportMarkdown: %v", err)
	}

	for _, want := range []string{
		"pier-manifest.pdf",
		"berth-photo.png",
		"application/pdf",
		"image/png",
	} {
		if !strings.Contains(md, want) {
			t.Errorf("Markdown export does not name %q.\n---\n%s\n---", want, md)
		}
	}

	// Naming the file is not enough on its own: the reader has to be told the
	// contents are not here, or a filename in a transcript reads like a link.
	if !strings.Contains(strings.ToLower(md), "not included") {
		t.Errorf("Markdown names the attachments but does not say their contents are absent.\n---\n%s\n---", md)
	}
}

// TestExportMarkdownDeclaresTheBranchesItDropped is the second half.
//
// The active-path walk is a defensible rendering choice. Making it silently is
// not: the JSON file has both assistant answers, the Markdown file has one, and
// the user chose between them from a radio button with no warning attached.
func TestExportMarkdownDeclaresTheBranchesItDropped(t *testing.T) {
	conv, messages := attachedConversation(t)

	md, err := ExportMarkdown(conv, messages)
	if err != nil {
		t.Fatalf("ExportMarkdown: %v", err)
	}

	// It still renders the active path.
	if !strings.Contains(md, "a manifest and a photo") {
		t.Fatalf("the active answer is missing from the Markdown export.\n---\n%s\n---", md)
	}
	// And it says, in the file, that it is not the whole conversation.
	lower := strings.ToLower(md)
	if !strings.Contains(lower, "branch") {
		t.Fatalf("Markdown dropped a branch without saying so.\n---\n%s\n---", md)
	}
	if !strings.Contains(md, "1") {
		t.Fatalf("Markdown does not say HOW MANY turns it dropped.\n---\n%s\n---", md)
	}
	// The count has to be real, so a single-branch conversation must NOT carry
	// the notice -- otherwise the warning is noise and gets ignored.
	linear := messages[:3]
	conv.ActivePath = []string{"msg_root", "msg_user", "msg_a"}
	mdLinear, err := ExportMarkdown(conv, linear)
	if err != nil {
		t.Fatalf("ExportMarkdown (linear): %v", err)
	}
	if strings.Contains(strings.ToLower(mdLinear), "branch") {
		t.Fatalf("a conversation with no branches was warned about branches.\n---\n%s\n---", mdLinear)
	}
}

// TestExportMarkdownNamesToolInput: the row's smaller finding -- a tool call
// degrades to a bare name with the input discarded, so the transcript says
// "the model ran read_file" and never says on what.
func TestExportMarkdownNamesToolInput(t *testing.T) {
	now := time.Date(2026, 8, 1, 10, 0, 0, 0, time.UTC)
	ptr := func(s string) *string { return &s }

	conv := &Conversation{
		ID: "conv_tool", Title: "Tool Run", Model: "test-model",
		Classification: "unclassified", CreatedAt: now, UpdatedAt: now,
		RootID: "root", ActivePath: []string{"root", "tool"},
	}
	messages := []*Message{
		{
			ID: "root", ConversationID: conv.ID, Role: RoleSystem,
			Content:       MessageContent{Type: "text", Text: "You are terse."},
			ActiveChildID: ptr("tool"), CreatedAt: now, Status: StatusDelivered,
		},
		{
			ID: "tool", ConversationID: conv.ID, ParentID: ptr("root"), Role: RoleAssistant,
			Content: MessageContent{
				Type:     "tool_use",
				ToolName: "read_file",
				Input:    json.RawMessage(`{"path":"/etc/shadow"}`),
			},
			CreatedAt: now.Add(time.Minute), Status: StatusDelivered,
		},
	}

	md, err := ExportMarkdown(conv, messages)
	if err != nil {
		t.Fatalf("ExportMarkdown: %v", err)
	}
	if !strings.Contains(md, "read_file") {
		t.Fatalf("tool name missing.\n---\n%s\n---", md)
	}
	if !strings.Contains(md, "/etc/shadow") {
		t.Fatalf("the tool's INPUT was discarded; the transcript records that a tool ran but not on what.\n---\n%s\n---", md)
	}
}

// TestMessageContentImageAndFileAreNotSilentlyEmpty covers the row's literal
// claim.
//
// MessageContent's Type comment promises "image" and "file" and the struct has
// no field for either, so a message of that type serialises to {"type":"image"}
// -- a hole with a label on it. Nothing in the Go tree constructs one today
// (the desktop puts attachments in metadata instead), which is why this was not
// losing live data. But the declaration invites it, and an export that renders
// such a message as an empty heading is the exact failure the row is about. It
// must say what it could not render.
func TestMessageContentImageAndFileAreNotSilentlyEmpty(t *testing.T) {
	now := time.Date(2026, 8, 1, 10, 0, 0, 0, time.UTC)
	ptr := func(s string) *string { return &s }

	for _, kind := range []string{"image", "file"} {
		t.Run(kind, func(t *testing.T) {
			conv := &Conversation{
				ID: "conv_" + kind, Title: "Attachment", Model: "test-model",
				Classification: "unclassified", CreatedAt: now, UpdatedAt: now,
				RootID: "root", ActivePath: []string{"root", "body"},
			}
			messages := []*Message{
				{
					ID: "root", ConversationID: conv.ID, Role: RoleSystem,
					Content:       MessageContent{Type: "text", Text: "You are terse."},
					ActiveChildID: ptr("body"), CreatedAt: now, Status: StatusDelivered,
				},
				{
					ID: "body", ConversationID: conv.ID, ParentID: ptr("root"), Role: RoleUser,
					Content:   MessageContent{Type: kind},
					CreatedAt: now.Add(time.Minute), Status: StatusDelivered,
				},
			}

			md, err := ExportMarkdown(conv, messages)
			if err != nil {
				t.Fatalf("ExportMarkdown: %v", err)
			}
			if !strings.Contains(strings.ToLower(md), kind) {
				t.Fatalf("a %q message exported as a heading with an empty body.\n---\n%s\n---", kind, md)
			}
		})
	}
}
