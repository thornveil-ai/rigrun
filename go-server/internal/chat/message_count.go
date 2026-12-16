// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package chat

import "github.com/thornveil-ai/rigrun/internal/storage"

// CountUserMessages returns how many messages a conversation actually has,
// which excludes the root sentinel CreateConversation writes.
//
// P3-218. This is the ONE definition of message_count on the chat side, and it
// defers to storage.IsRootSentinel so that the /v1 read path -- which sees
// storage.StoredMessage, not this type -- applies the identical rule. Two counts
// of one conversation that disagree by one is the defect this replaces; two
// copies of the rule is how it would come back.
func CountUserMessages(msgs []*Message) int {
	n := 0
	for i, m := range msgs {
		if m == nil {
			continue
		}
		if storage.IsRootSentinel(i, string(m.Role)) {
			continue
		}
		n++
	}
	return n
}
