// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"log"
	"strings"
)

// airGappedChatWithheldNote tells the model, on the plain chat path, that the
// lookup or run the user just asked for did not happen.
//
// The chat path only told the WINDOW: it sent air_gapped_tools_withheld and
// the desktop drew its notice. The model was told nothing, so asked to "search
// the web for the latest Go release" with Air-gapped mode on it answered from
// memory as though it had looked, and named a release that was current when it
// was trained. The notice above the answer and the answer itself disagreed.
//
// The agentic path has its own notes (airGappedAgenticSystemNote and its
// sandbox twin) which tell the model to refuse and stop. This one deliberately
// lets the model go on and help from what it knows, because a plain question
// that happens to say "look up online" usually still has a useful answer; what
// it may not do is pass that answer off as fresh.
const airGappedChatWithheldNote = "AIR-GAPPED MODE IS ON. This computer is offline by choice, so nothing was searched, fetched, downloaded or run for this message. Start your reply with one short sentence, in your own words, telling the user that the search or lookup they asked for could not be done because the computer is offline. After that you may answer from what you already know, but say that it comes from your training, has not been checked, and may be out of date. Do not call anything the latest, newest or current, and do not present a version number, price, date or news item as up to date. Never pretend to have searched, opened a page or run anything."

// injectAirGappedChatWithheldNote appends airGappedChatWithheldNote to the last
// leading system message, or prepends a system message when there is none. It
// goes last so that recalled memory and other injected context sit above it
// and cannot talk the model out of it. Calling it twice adds it once.
func injectAirGappedChatWithheldNote(req *ChatCompletionRequest) {
	if req == nil || isInternalTitleGeneratorRequest(req.Messages) {
		return
	}
	lastSysIdx := -1
	for i := range req.Messages {
		if req.Messages[i].Role != "system" {
			break
		}
		if strings.Contains(req.Messages[i].Content, airGappedChatWithheldNote) {
			return
		}
		lastSysIdx = i
	}
	if lastSysIdx >= 0 {
		existing := strings.TrimRight(req.Messages[lastSysIdx].Content, "\n")
		if strings.TrimSpace(existing) == "" {
			req.Messages[lastSysIdx].Content = airGappedChatWithheldNote
		} else {
			req.Messages[lastSysIdx].Content = existing + "\n\n" + airGappedChatWithheldNote
		}
	} else {
		req.Messages = append([]ChatMessage{{
			Role:    "system",
			Content: airGappedChatWithheldNote,
		}}, req.Messages...)
	}
	log.Printf("AIR_GAPPED_CHAT_NOTE_INJECTED | model=%s conv=%s", req.Model, req.ConversationID)
}
