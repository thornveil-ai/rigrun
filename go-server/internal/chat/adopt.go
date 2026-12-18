// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
)

// Turning authentication on gave every existing conversation the wrong owner.
//
// RigRun ran unauthenticated, so conversations were saved under whatever
// identity the request happened to carry: 1,461 under "anonymous" and 86 under
// "dev" on the machine this was written for. Conversations are listed by UserID,
// so the moment a real account exists, all of that history stops being visible.
// The security fix would have presented to the user as "the update deleted my
// chats", which is the kind of thing that gets a security fix reverted.
//
// So the identities that only ever meant "whoever was sitting here" are handed
// to the account that now represents that person.

// LegacyUnauthenticatedOwners are the user IDs that were written while nobody
// was authenticated. They are placeholders, not people: "anonymous" is what an
// unauthenticated request carried, and "dev" is what NoAuthDevMiddleware
// injected. Neither can ever be a real account, so claiming them is safe.
//
// Real UUIDs are deliberately absent. A conversation owned by an actual account
// belongs to that account, and a migration that swept those up would be taking
// data from one user and giving it to another.
var LegacyUnauthenticatedOwners = []string{"anonymous", "dev", ""}

// AdoptLegacyConversations reassigns pre-authentication conversations to userID.
//
// Returns the number adopted. Safe to run on every startup: once a conversation
// has a real owner it no longer matches, so a second pass finds nothing and
// rewrites nothing.
//
// Each file is rewritten through the normal save path, so a conversation that
// was plaintext on disk comes back encrypted -- the at-rest migration and the
// ownership migration are the same write, and neither needs a separate sweep.
func (s *ChatStore) AdoptLegacyConversations(userID string) (int, error) {
	if strings.TrimSpace(userID) == "" {
		return 0, fmt.Errorf("refusing to adopt conversations to an empty user id")
	}

	legacy := make(map[string]bool, len(LegacyUnauthenticatedOwners))
	for _, o := range LegacyUnauthenticatedOwners {
		legacy[o] = true
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	entries, err := os.ReadDir(s.baseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return 0, nil
		}
		return 0, err
	}

	adopted := 0
	var failed []string

	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}

		path := filepath.Join(s.baseDir, entry.Name())
		data, err := os.ReadFile(path)
		if err != nil {
			failed = append(failed, entry.Name())
			continue
		}

		var stored storedConversation
		if err := s.decodeStored(data, &stored); err != nil {
			// Unreadable files are left exactly as they are. This runs across a
			// user's entire history at startup, and a migration that deletes or
			// truncates what it cannot parse is worse than one that skips it.
			failed = append(failed, entry.Name())
			continue
		}
		if stored.Conversation == nil || !legacy[stored.Conversation.UserID] {
			continue
		}

		stored.Conversation.UserID = userID
		if err := s.saveConversationLocked(stored.Conversation, stored.Messages, stored.Artifacts); err != nil {
			failed = append(failed, entry.Name())
			continue
		}
		adopted++
	}

	if len(failed) > 0 {
		// Not an error: the readable ones were adopted and the user should get
		// them. But say how many were skipped, because silently leaving history
		// behind is the failure this whole function exists to prevent.
		log.Printf("CHAT_ADOPT | adopted=%d skipped=%d (unreadable, left untouched) first=%s",
			adopted, len(failed), failed[0])
	}
	return adopted, nil
}
