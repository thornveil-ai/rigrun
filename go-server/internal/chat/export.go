// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

// EXPORT SCHEMA VERSION

const (
	// ExportSchemaVersion is the current export format version.
	ExportSchemaVersion = "1.0"
)

// EXPORT TYPES

// ExportEnvelope is the top-level export JSON structure.
type ExportEnvelope struct {
	Version      string             `json:"version"`
	ExportedAt   time.Time          `json:"exported_at"`
	Conversation ExportConversation `json:"conversation"`
}

// ExportConversation holds conversation metadata and the full message tree.
type ExportConversation struct {
	ID             string          `json:"id"`
	Title          string          `json:"title"`
	Model          string          `json:"model"`
	Classification string          `json:"classification"`
	CreatedAt      time.Time       `json:"created_at"`
	UpdatedAt      time.Time       `json:"updated_at"`
	Messages       []ExportMessage `json:"messages"`
	ActivePath     []string        `json:"active_path"`
	Metadata       ExportMetadata  `json:"metadata"`
}

// ExportMessage represents a message in the export tree with nested children.
type ExportMessage struct {
	ID           string         `json:"id"`
	ParentID     *string        `json:"parent_id,omitempty"`
	Role         MessageRole    `json:"role"`
	Content      MessageContent `json:"content"`
	TokensInput  *int           `json:"tokens_input,omitempty"`
	TokensOutput *int           `json:"tokens_output,omitempty"`
	Cost         *float64       `json:"cost,omitempty"`
	CreatedAt    time.Time      `json:"created_at"`
	// Metadata is carried verbatim. It is not decoration: a reasoning model can
	// put its entire reply in metadata.thinking and leave Content empty, and an
	// export that dropped this field wrote a file showing an assistant that said
	// nothing. See recoverContent.
	Metadata json.RawMessage `json:"metadata,omitempty"`
	Children []ExportMessage `json:"children,omitempty"`
}

// ExportMetadata holds computed statistics about the exported conversation.
type ExportMetadata struct {
	TotalTokens  int     `json:"total_tokens"`
	TotalCost    float64 `json:"total_cost"`
	MessageCount int     `json:"message_count"`
	BranchCount  int     `json:"branch_count"`
}

// CLASSIFICATION MARKING

// ErrMissingClassification is returned when an export is attempted for a
// conversation with no classification recorded.
//
// There is deliberately no default. Every conversation the product creates gets
// a classification (Service.CreateConversation assigns "unclassified" when the
// request omits one), so an empty value here does not mean "unclassified" -- it
// means the value was lost somewhere between the store and this function, and
// stamping a marking onto content whose handling caveat is unknown is the one
// outcome worse than refusing to write the file.
var ErrMissingClassification = errors.New("conversation has no classification; refusing to write an unmarked export")

// classificationBanners maps the stored classification to the banner text that
// goes on the file. Uppercase, spelled the way a marking is spelled.
var classificationBanners = map[string]string{
	"unclassified": "UNCLASSIFIED",
	"cui":          "CUI",
	// P0-99: FOUO banners as FOUO. It is a dissemination control, not a
	// classification level, and the banner is the one place where writing
	// CONFIDENTIAL over the user's choice would travel with the bytes.
	"fouo":         "FOUO",
	"confidential": "CONFIDENTIAL",
	"secret":       "SECRET",
	"top_secret":   "TOP SECRET",
}

// ClassificationBanner returns the banner marking for a stored classification
// value. An unrecognized value is an error, never a guess.
func ClassificationBanner(classification string) (string, error) {
	if classification == "" {
		return "", ErrMissingClassification
	}
	banner, ok := classificationBanners[classification]
	if !ok {
		return "", fmt.Errorf("%w: unrecognized classification %q", ErrMissingClassification, classification)
	}
	return banner, nil
}

// CONTENT RECOVERY

// recoverContent returns the content an export should carry for a message, and
// whether it had to be recovered from metadata.
//
// A native-thinking model can spend its whole budget in the reasoning channel:
// the turn is persisted with an empty text Content and the actual reply sitting
// in metadata.thinking. Every export path read Content and nothing else, so
// those turns exported as "" -- a transcript in which the assistant is silent.
// The recovered text is returned as the content AND the source is stamped into
// the metadata, so the file never quietly passes off reasoning as a reply.
func recoverContent(msg *Message) (MessageContent, json.RawMessage) {
	content := msg.Content
	metadata := msg.Metadata

	if content.Type != "text" || strings.TrimSpace(content.Text) != "" {
		return content, metadata
	}
	if len(metadata) == 0 {
		return content, metadata
	}

	var fields map[string]json.RawMessage
	if err := json.Unmarshal(metadata, &fields); err != nil {
		return content, metadata
	}
	raw, ok := fields["thinking"]
	if !ok {
		return content, metadata
	}
	var thinking string
	if err := json.Unmarshal(raw, &thinking); err != nil || strings.TrimSpace(thinking) == "" {
		return content, metadata
	}

	content.Text = thinking
	fields["content_recovered_from"] = json.RawMessage(`"metadata.thinking"`)
	if stamped, err := json.Marshal(fields); err == nil {
		metadata = stamped
	}
	return content, metadata
}

// EXPORT JSON

// ExportJSON exports a full conversation including ALL branches as indented JSON.
func ExportJSON(conv *Conversation, messages []*Message) ([]byte, error) {
	if conv == nil {
		return nil, fmt.Errorf("conversation is nil")
	}
	// P0-107: fail before writing rather than write an unmarked file.
	if _, err := ClassificationBanner(conv.Classification); err != nil {
		return nil, err
	}

	tree := buildExportTree(messages, conv.RootID)

	// Count branches (messages that have more than one child)
	branchCount := countBranches(messages)

	envelope := ExportEnvelope{
		Version:    ExportSchemaVersion,
		ExportedAt: time.Now().UTC(),
		Conversation: ExportConversation{
			ID:             conv.ID,
			Title:          conv.Title,
			Model:          conv.Model,
			Classification: conv.Classification,
			CreatedAt:      conv.CreatedAt,
			UpdatedAt:      conv.UpdatedAt,
			Messages:       tree,
			ActivePath:     conv.ActivePath,
			Metadata: ExportMetadata{
				TotalTokens:  conv.TotalTokens,
				TotalCost:    conv.TotalCost,
				MessageCount: len(messages),
				BranchCount:  branchCount,
			},
		},
	}

	return json.MarshalIndent(envelope, "", "  ")
}

// ATTACHMENTS

// exportAttachment is one file the user attached to a turn.
//
// P3-122. The row filed this as a structural impossibility: MessageContent's
// Type comment promises "image" and "file" and the struct provides no field to
// hold either, so "the model has nowhere to put it". The declaration is indeed
// a lie -- markdownContent below now says so in the file rather than rendering
// an empty heading -- but it is not where attachments actually live. They live
// in Message.Metadata under "attachments", which is the shape useSendMessage.ts
// writes and message-bubble.tsx renders. That is why the JSON export has
// carried them since ExportMessage gained its Metadata field, and why the real
// loss was Markdown, which read Content and nothing else.
type exportAttachment struct {
	FileID    string `json:"fileId"`
	Name      string `json:"name"`
	MimeType  string `json:"mimeType"`
	SizeBytes int64  `json:"sizeBytes"`
}

// attachmentsOf reads the attachment list off a message's metadata.
//
// Anything unreadable yields no attachments rather than an error: this is a
// rendering path, and a malformed metadata blob must not be able to stop an
// export that would otherwise succeed.
func attachmentsOf(metadata json.RawMessage) []exportAttachment {
	if len(metadata) == 0 {
		return nil
	}
	var wrapper struct {
		Attachments []exportAttachment `json:"attachments"`
	}
	if err := json.Unmarshal(metadata, &wrapper); err != nil {
		return nil
	}
	return wrapper.Attachments
}

// humanBytes renders a size the way the app's own file list does.
func humanBytes(n int64) string {
	switch {
	case n >= 1<<20:
		return fmt.Sprintf("%.1f MB", float64(n)/float64(1<<20))
	case n >= 1<<10:
		return fmt.Sprintf("%.1f KB", float64(n)/float64(1<<10))
	default:
		return fmt.Sprintf("%d B", n)
	}
}

// writeAttachments names the files a turn carried.
//
// It deliberately does NOT embed them. A Markdown transcript is a readable
// rendering, not an archive; base64 pasted into it would produce a file that is
// worse at both jobs, and the restorable archive already exists -- the JSON
// envelope, which carries the ids these names point at. What the transcript
// must not do is stay quiet: a filename with no caveat beside it reads like a
// link, so the absence is stated in the same breath as the name.
func writeAttachments(sb *strings.Builder, attachments []exportAttachment) {
	if len(attachments) == 0 {
		return
	}
	sb.WriteString("**Attachments** (file contents are *not included* in a Markdown export; export as JSON to keep the references):\n\n")
	for _, a := range attachments {
		sb.WriteString("- `")
		sb.WriteString(a.Name)
		sb.WriteString("` - ")
		sb.WriteString(a.MimeType)
		if a.SizeBytes > 0 {
			sb.WriteString(", ")
			sb.WriteString(humanBytes(a.SizeBytes))
		}
		if a.FileID != "" {
			sb.WriteString(" (id `")
			sb.WriteString(a.FileID)
			sb.WriteString("`)")
		}
		sb.WriteString("\n")
	}
	sb.WriteString("\n")
}

// markdownContent renders one message body.
//
// P3-122: every branch of this used to be a partial truth.
//   - tool_use printed the tool's NAME and discarded its Input, so the
//     transcript recorded that something ran and never what it ran on.
//   - "image" and "file" fell through every case and produced a heading with
//     nothing under it, which a reader cannot tell apart from a turn the model
//     genuinely left blank.
//   - so did any other type.
//
// The rule now is that a body this function cannot render says what it was.
func markdownContent(sb *strings.Builder, content MessageContent) {
	switch content.Type {
	case "text":
		sb.WriteString(content.Text)
	case "tool_use":
		sb.WriteString("**Tool:** `")
		sb.WriteString(content.ToolName)
		sb.WriteString("`\n")
		if len(content.Input) > 0 {
			sb.WriteString("\n```json\n")
			var pretty bytes.Buffer
			if err := json.Indent(&pretty, content.Input, "", "  "); err == nil {
				sb.WriteString(pretty.String())
			} else {
				// Not valid JSON. Written verbatim rather than dropped: an
				// argument the transcript cannot pretty-print is still the
				// argument the tool was called with.
				sb.Write(content.Input)
			}
			sb.WriteString("\n```\n")
		}
	case "tool_result":
		sb.WriteString("**Tool Result:**\n")
		sb.WriteString(content.Output)
	case "image", "file":
		// MessageContent has no field to hold either, so there is genuinely
		// nothing to render. Saying so is the only honest output.
		sb.WriteString("*(a `")
		sb.WriteString(content.Type)
		sb.WriteString("` message: the conversation model has no field to carry its contents, so nothing could be rendered here. Attachments the product actually stores are listed above.)*")
	default:
		if content.Type != "" {
			sb.WriteString("*(a `")
			sb.WriteString(content.Type)
			sb.WriteString("` message, which this export does not know how to render)*")
		}
	}
}

// EXPORT MARKDOWN

// ExportMarkdown exports ONLY the active path as readable Markdown.
//
// P3-122: it still walks only the active path -- a readable transcript of a
// tree is a rendering choice, not a bug -- but it no longer does so in silence.
// The turns left behind are counted and named in the file, because the user
// picks "Markdown" from a radio button beside "JSON" with nothing telling them
// that one of the two loses half the conversation.
func ExportMarkdown(conv *Conversation, messages []*Message) (string, error) {
	if conv == nil {
		return "", fmt.Errorf("conversation is nil")
	}
	// P0-107: the Markdown export used to be the one format that said nothing
	// about what it held. A marking is not optional on a file that leaves the
	// application, so failing to determine one stops the export.
	banner, err := ClassificationBanner(conv.Classification)
	if err != nil {
		return "", err
	}

	// Build a message index for fast lookup
	index := make(map[string]*Message, len(messages))
	for _, msg := range messages {
		index[msg.ID] = msg
	}

	// Walk the active path: start at root, follow ActiveChildID pointers
	var activePath []*Message
	current := index[conv.RootID]
	for current != nil {
		activePath = append(activePath, current)
		if current.ActiveChildID == nil {
			break
		}
		current = index[*current.ActiveChildID]
	}

	var sb strings.Builder

	// Banner marking, top of document. Repeated at the bottom, which is how a
	// marked document is marked: a reader who lands at the end still sees it.
	sb.WriteString(banner)
	sb.WriteString("\n\n")

	// Header
	sb.WriteString("# ")
	sb.WriteString(conv.Title)
	sb.WriteString("\n\n")
	sb.WriteString("**Classification:** ")
	sb.WriteString(banner)
	sb.WriteString(" | **Model:** ")
	sb.WriteString(conv.Model)
	sb.WriteString(" | **Created:** ")
	sb.WriteString(conv.CreatedAt.Format("2006-01-02 15:04:05"))
	sb.WriteString("\n")

	// P3-122: say, in the file, that this is one path through a tree.
	//
	// The count is of turns actually left out, computed against the messages
	// handed in -- not a blanket "this format may drop things". A warning that
	// fires on every export is a warning nobody reads, so a conversation with
	// no branches carries no notice at all.
	if dropped := len(messages) - len(activePath); dropped > 0 {
		sb.WriteString("\n> **This is one branch of a branched conversation.** ")
		sb.WriteString(strconv.Itoa(dropped))
		if dropped == 1 {
			sb.WriteString(" turn on other branches was not included, because a Markdown transcript renders a single path.")
		} else {
			sb.WriteString(" turns on other branches were not included, because a Markdown transcript renders a single path.")
		}
		sb.WriteString(" Export as JSON to keep every branch.\n")
	}
	sb.WriteString("\n---\n")

	// Messages (skip system root sentinel if content is empty or is system prompt)
	for _, msg := range activePath {
		// A turn whose entire reply landed in metadata.thinking carries an empty
		// Content; recoverContent puts the reply back rather than rendering a
		// heading with nothing under it.
		content, meta := recoverContent(msg)
		recovered := bytes.Contains(meta, []byte(`"content_recovered_from"`))

		if msg.Role == RoleSystem {
			// Include system messages only if they have meaningful content
			if content.Type == "text" && content.Text != "" {
				sb.WriteString("\n## System\n\n")
				sb.WriteString(content.Text)
				sb.WriteString("\n")
			}
			continue
		}

		roleName := strings.Title(string(msg.Role)) //nolint:staticcheck
		sb.WriteString("\n## ")
		sb.WriteString(roleName)
		sb.WriteString("\n\n")

		if recovered {
			sb.WriteString("*(recovered from the model's reasoning channel: this turn was stored with no reply text)*\n\n")
		}

		// P3-122: the files the user attached to this turn. Named before the
		// body, which is where the composer showed them and where a reader
		// needs them to make sense of the question that follows.
		writeAttachments(&sb, attachmentsOf(msg.Metadata))

		markdownContent(&sb, content)

		sb.WriteString("\n")
	}

	// Banner marking, bottom of document.
	sb.WriteString("\n---\n\n")
	sb.WriteString(banner)
	sb.WriteString("\n")

	return sb.String(), nil
}

// IMPORT JSON

// ImportJSON round-trips an exported JSON back into a Conversation and Messages.
func ImportJSON(data []byte) (*Conversation, []*Message, error) {
	var envelope ExportEnvelope
	if err := json.Unmarshal(data, &envelope); err != nil {
		return nil, nil, fmt.Errorf("invalid export JSON: %w", err)
	}

	if envelope.Version != ExportSchemaVersion {
		return nil, nil, fmt.Errorf("unsupported export version: %s (expected %s)", envelope.Version, ExportSchemaVersion)
	}

	ec := envelope.Conversation

	conv := &Conversation{
		ID:             ec.ID,
		Title:          ec.Title,
		Model:          ec.Model,
		Classification: ec.Classification,
		CreatedAt:      ec.CreatedAt,
		UpdatedAt:      ec.UpdatedAt,
		ActivePath:     ec.ActivePath,
		TotalTokens:    ec.Metadata.TotalTokens,
		TotalCost:      ec.Metadata.TotalCost,
		MessageCount:   ec.Metadata.MessageCount,
	}

	// Flatten the tree back into a message list
	var messages []*Message
	flattenExportTree(ec.Messages, ec.ID, &messages)

	// Set RootID if we have messages
	if len(messages) > 0 {
		conv.RootID = messages[0].ID
	}

	// Rebuild Children and ActiveChildID from the tree structure
	rebuildActiveChildren(messages)

	conv.MessageCount = CountUserMessages(messages)

	return conv, messages, nil
}

// HELPERS

// buildExportTree recursively builds a tree of ExportMessage from a flat message list.
func buildExportTree(messages []*Message, rootID string) []ExportMessage {
	// Build parent -> children map
	childrenOf := make(map[string][]*Message)
	var roots []*Message

	for _, msg := range messages {
		if msg.ParentID == nil {
			// This is a root message (or the root sentinel)
			roots = append(roots, msg)
		} else {
			childrenOf[*msg.ParentID] = append(childrenOf[*msg.ParentID], msg)
		}
	}

	// If rootID is specified, find it specifically
	if rootID != "" {
		for _, msg := range messages {
			if msg.ID == rootID {
				return []ExportMessage{buildExportNode(msg, childrenOf)}
			}
		}
	}

	// Fallback: build from all root messages
	var result []ExportMessage
	for _, root := range roots {
		result = append(result, buildExportNode(root, childrenOf))
	}
	return result
}

// buildExportNode recursively converts a Message into an ExportMessage with children.
func buildExportNode(msg *Message, childrenOf map[string][]*Message) ExportMessage {
	content, metadata := recoverContent(msg)
	node := ExportMessage{
		ID:           msg.ID,
		ParentID:     msg.ParentID,
		Role:         msg.Role,
		Content:      content,
		TokensInput:  msg.TokensInput,
		TokensOutput: msg.TokensOutput,
		Cost:         msg.Cost,
		CreatedAt:    msg.CreatedAt,
		Metadata:     metadata,
	}

	for _, child := range childrenOf[msg.ID] {
		node.Children = append(node.Children, buildExportNode(child, childrenOf))
	}

	return node
}

// flattenExportTree recursively flattens an ExportMessage tree into a flat message list.
func flattenExportTree(nodes []ExportMessage, convID string, out *[]*Message) {
	for _, node := range nodes {
		msg := &Message{
			ID:             node.ID,
			ConversationID: convID,
			ParentID:       node.ParentID,
			Role:           node.Role,
			Content:        node.Content,
			TokensInput:    node.TokensInput,
			TokensOutput:   node.TokensOutput,
			Cost:           node.Cost,
			CreatedAt:      node.CreatedAt,
			Metadata:       node.Metadata,
			Status:         StatusDelivered,
		}
		*out = append(*out, msg)
		flattenExportTree(node.Children, convID, out)
	}
}

// rebuildActiveChildren sets ActiveChildID on parent messages based on the last child
// in the flattened order (same heuristic used by the store's rebuildChildren).
func rebuildActiveChildren(messages []*Message) {
	index := make(map[string]*Message, len(messages))
	for _, msg := range messages {
		msg.Children = nil
		index[msg.ID] = msg
	}
	for _, msg := range messages {
		if msg.ParentID != nil {
			if parent, ok := index[*msg.ParentID]; ok {
				parent.Children = append(parent.Children, msg.ID)
				// Set ActiveChildID to the last child encountered
				id := msg.ID
				parent.ActiveChildID = &id
			}
		}
	}
}

// countBranches counts the number of messages that have more than one child (branch points).
func countBranches(messages []*Message) int {
	childCount := make(map[string]int)
	for _, msg := range messages {
		if msg.ParentID != nil {
			childCount[*msg.ParentID]++
		}
	}
	count := 0
	for _, c := range childCount {
		if c > 1 {
			count++
		}
	}
	return count
}
