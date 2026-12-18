// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/auditid"
	"github.com/thornveil-ai/rigrun/internal/chat"
	"github.com/thornveil-ai/rigrun/internal/storage"
)

// GET /v1/conversations/{id}/export - Export conversation

// handleExportConversationV1 exports a conversation in JSON, Markdown, or plain text (PDF-like) format.
//
// Query parameters:
//   - format: json|md|pdf (default: json)
//
// Sets Content-Disposition header for file download.
// Audit logs the export event.
func (s *Server) handleExportConversationV1(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		s.writeProblem(w, ProblemValidationInvalidParameter("id", "conversation ID is required"))
		return
	}

	convStore := s.getConvStore(w, r)
	if convStore == nil {
		return
	}

	conv, err := convStore.Load(id)
	if err != nil {
		if errors.Is(err, storage.ErrConversationNotFound) {
			s.writeProblem(w, ProblemResourceNotFound("Conversation", id))
			return
		}
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	format := r.URL.Query().Get("format")
	if format == "" {
		format = "json"
	}

	// P0-111 / P0-86: the third renderer, gated by the same policy as the other
	// two and now able to mark what it writes.
	//
	// This route could not be marked by fixing the renderer: it renders from
	// storage.StoredConversation, which had no conversation-level
	// classification field at all. The schema grew one, the adapter carries it
	// across from chat.Conversation, and both halves are load-bearing here --
	// without either, conv.Classification is "" and this gate refuses every
	// export rather than silently emitting an unmarked file, which is the
	// correct failure but not the intended one.
	//
	// encrypted is false and not a parameter: this route has no encrypted
	// format, so CUI and CONFIDENTIAL are refused here and the user is directed
	// to the encrypted path rather than handed a plaintext CUI file.
	if !s.allowExport(w, r, id, format, conv.Classification, false, nil, nil) {
		return
	}

	// FINISH.md P3-177: "pdf" is refused rather than answered with something
	// that is not a PDF.
	//
	// This arm used to call s.exportPlainText, which writes
	// `Content-Type: text/plain` and `filename="conversation-<id>.txt"`. A
	// caller asking for PDF received a plain-text dump under a .txt name and an
	// HTTP 200 -- the route did not render PDFs and did not say so. 33C fixed
	// the DESKTOP by rendering PDFs client-side, so the app no longer asks; the
	// TUI and every other /v1 client still did, and still got the mislabelled
	// file. A format that returns a file it is not is worse than a 400, because
	// the caller has no way to learn it was lied to.
	//
	// The renderer itself is fine and is not deleted -- it is a genuinely
	// useful printable transcript. It is simply exposed under the name it
	// actually produces, "txt". Deleting the capability to fix the label would
	// have been an over-correction; renaming it costs nothing and the honest
	// name is now the one in the error message below, so a client asking for
	// "pdf" is told exactly what to ask for instead.
	if format == "pdf" {
		s.auditExport(r, "conversation.export.blocked", id, "pdf", nil, map[string]string{
			"classification": conv.Classification,
			"reason":         "this route does not render PDF",
		})
		s.writeProblem(w, ProblemValidationInvalidParameter("format",
			"this endpoint does not render PDF; use 'txt' for a printable plain-text transcript, or render PDF client-side"))
		return
	}

	// The audit record is written only for a format this route will actually
	// serve.
	//
	// P3-177, found while fixing the arm above: this LogEvent used to sit ahead
	// of the switch, so every unrecognised format -- ?format=banana -- wrote a
	// successful `conversation.export` record into the tamper-evident chain and
	// then returned 400. The chain claimed exports that never happened, at the
	// one boundary P0-103 added it to watch.
	switch format {
	case "json":
		s.auditConversationExport(r, id, format, conv)
		s.exportJSON(w, conv)
	case "md", "markdown":
		s.auditConversationExport(r, id, format, conv)
		s.exportMarkdown(w, conv)
	case "txt", "text":
		s.auditConversationExport(r, id, format, conv)
		s.exportPlainText(w, conv)
	default:
		s.writeProblem(w, ProblemValidationInvalidParameter("format", "must be 'json', 'md', or 'txt'"))
	}
}

// auditConversationExport writes the success record for this route.
//
// Extracted so the record cannot drift between the three formats and, more to
// the point, so it is written per-arm rather than once before the switch --
// see P3-177 above.
func (s *Server) auditConversationExport(r *http.Request, id, format string, conv *storage.StoredConversation) {
	auditid.LogEvent(r.Context(), "", "conversation.export", map[string]string{
		"conversation_id": id,
		"format":          format,
		"classification":  conv.Classification,
	})
}

// exportBanner is the marking that goes on a file this route writes.
//
// It cannot fail by the time a renderer calls it: handleExportConversationV1
// has already run the gate, and a classification with a disposition is a
// classification with a banner. The error is still checked rather than
// discarded, and the renderers refuse rather than write an unmarked file if it
// ever does -- a marking helper that returns "" on error is how an unmarked
// export gets written the next time someone adds a fourth format.
func exportBanner(conv *storage.StoredConversation) (string, error) {
	return chat.ClassificationBanner(conv.Classification)
}

// EXPORT: JSON

func (s *Server) exportJSON(w http.ResponseWriter, conv *storage.StoredConversation) {
	// P0-111: the marking rides in the serialised struct itself, because
	// StoredConversation now has the field. Belt and braces on the refusal
	// though -- a struct that marshals with `classification` omitted (the
	// omitempty tag firing on an empty value) is an unmarked file, and this
	// route must not write one.
	if _, err := exportBanner(conv); err != nil {
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	data, err := json.MarshalIndent(conv, "", "  ")
	if err != nil {
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Content-Disposition",
		fmt.Sprintf(`attachment; filename="conversation-%s.json"`, conv.ID))
	w.WriteHeader(http.StatusOK)
	w.Write(data)
}

// EXPORT: MARKDOWN

func (s *Server) exportMarkdown(w http.ResponseWriter, conv *storage.StoredConversation) {
	banner, err := exportBanner(conv)
	if err != nil {
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	var sb strings.Builder

	// P0-111: the banner, above the frontmatter, so it is the first thing in
	// the file whether the reader's tool renders frontmatter or not. Repeated
	// at the bottom, which is how a marked document is marked -- a reader who
	// lands at the end still sees it. Same shape as chat.ExportMarkdown, so the
	// product's two Markdown exports do not mark files differently.
	sb.WriteString(banner)
	sb.WriteString("\n\n")

	// Frontmatter
	sb.WriteString("---\n")
	sb.WriteString(fmt.Sprintf("title: %s\n", conv.Summary))
	sb.WriteString(fmt.Sprintf("classification: %s\n", banner))
	sb.WriteString(fmt.Sprintf("date: %s\n", conv.CreatedAt.Format(time.RFC3339)))
	sb.WriteString(fmt.Sprintf("model: %s\n", conv.Model))
	sb.WriteString(fmt.Sprintf("tokens: %d\n", conv.TokensUsed))
	sb.WriteString(fmt.Sprintf("messages: %d\n", len(conv.Messages)))
	sb.WriteString("---\n\n")

	// Title
	sb.WriteString(fmt.Sprintf("# %s\n\n", conv.Summary))

	// Messages
	for _, msg := range conv.Messages {
		role := roleLabel(msg.Role)
		timestamp := msg.Timestamp.Format("15:04:05")

		sb.WriteString(fmt.Sprintf("## %s (%s)\n\n", role, timestamp))

		// Check if content contains code blocks - if so, write as-is
		// Otherwise, wrap in paragraph
		content := strings.TrimSpace(msg.Content)
		if content != "" {
			sb.WriteString(content)
			sb.WriteString("\n\n")
		}

		sb.WriteString("---\n\n")
	}

	// Closing marking.
	sb.WriteString(banner)
	sb.WriteString("\n")

	w.Header().Set("Content-Type", "text/markdown; charset=utf-8")
	w.Header().Set("Content-Disposition",
		fmt.Sprintf(`attachment; filename="conversation-%s.md"`, conv.ID))
	w.WriteHeader(http.StatusOK)
	w.Write([]byte(sb.String()))
}

// EXPORT: PDF (Plain text formatted, no external dependency)

func (s *Server) exportPlainText(w http.ResponseWriter, conv *storage.StoredConversation) {
	banner, err := exportBanner(conv)
	if err != nil {
		s.writeProblem(w, ProblemServerInternal(err))
		return
	}

	var sb strings.Builder

	// P0-111: banner at the top of the cover page and again at the foot. This
	// format is the one presented to the user as "PDF" -- the printable one --
	// which makes an unmarked copy the most likely to end up on paper in a
	// place a marking would have mattered.
	sb.WriteString(centerText(banner, 72) + "\n")

	// Cover page
	sb.WriteString(strings.Repeat("=", 72) + "\n")
	sb.WriteString(centerText(conv.Summary, 72) + "\n")
	sb.WriteString(strings.Repeat("=", 72) + "\n\n")
	sb.WriteString(fmt.Sprintf("  Classification: %s\n", banner))
	sb.WriteString(fmt.Sprintf("  Date:     %s\n", conv.CreatedAt.Format("2006-01-02 15:04:05")))
	sb.WriteString(fmt.Sprintf("  Model:    %s\n", conv.Model))
	sb.WriteString(fmt.Sprintf("  Messages: %d\n", len(conv.Messages)))
	sb.WriteString(fmt.Sprintf("  Tokens:   %d\n", conv.TokensUsed))
	sb.WriteString("\n" + strings.Repeat("=", 72) + "\n\n")

	// Messages
	for i, msg := range conv.Messages {
		role := strings.ToUpper(roleLabel(msg.Role))
		timestamp := msg.Timestamp.Format("2006-01-02 15:04:05")

		sb.WriteString(fmt.Sprintf("[%s] %s\n", role, timestamp))
		sb.WriteString(strings.Repeat("-", 72) + "\n")

		// Format content with word wrapping for non-code sections
		content := strings.TrimSpace(msg.Content)
		if content != "" {
			sb.WriteString(content)
			sb.WriteString("\n")
		}

		if i < len(conv.Messages)-1 {
			sb.WriteString("\n" + strings.Repeat("-", 72) + "\n\n")
		}
	}

	sb.WriteString("\n" + strings.Repeat("=", 72) + "\n")
	sb.WriteString(centerText("End of Conversation", 72) + "\n")
	sb.WriteString(strings.Repeat("=", 72) + "\n")
	sb.WriteString(centerText(banner, 72) + "\n")

	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Content-Disposition",
		fmt.Sprintf(`attachment; filename="conversation-%s.txt"`, conv.ID))
	w.WriteHeader(http.StatusOK)
	w.Write([]byte(sb.String()))
}

// HELPERS

func roleLabel(role string) string {
	switch role {
	case "user":
		return "User"
	case "assistant":
		return "Assistant"
	case "system":
		return "System"
	case "tool":
		return "Tool"
	default:
		return role
	}
}

func centerText(text string, width int) string {
	if len(text) >= width {
		return text
	}
	padding := (width - len(text)) / 2
	return strings.Repeat(" ", padding) + text
}
