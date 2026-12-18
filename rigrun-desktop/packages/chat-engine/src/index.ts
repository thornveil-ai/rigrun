// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Types
export type {
  Classification,
  Conversation,
  ConversationMeta,
  Message,
  MessageContent,
  MessageRole,
  MessageStatus,
  ToolInput,
  ToolInputValue,
  ToolInputObject,
  ToolInputNested,
  PagedResult,
  CreateConversationRequest,
  UpdateConversationRequest,
  AddMessageRequest,
} from './types';

// P3-20: the ingestion boundary. Every Message that arrives off the wire goes
// through these before it reaches the store. See the note above `Message`.
// P3-26 added `describeEnvelopeDefect` and `CLIENT_MINTED_ID_PREFIX`: the
// boundary guarded what a message SAID and not whether it was a message.
export {
  CLIENT_MINTED_ID_PREFIX,
  describeContentDefect,
  describeEnvelopeDefect,
  ingestMessage,
  ingestMessages,
} from './types';

// Cost utilities
// FINISH.md P3-1892 (owner decision, 2026-09-21) -- `./cost` IS DELETED.
//
// `calculateCost`, `formatCost` and `getModelPricing` lived here over an
// eight-model table that `go-server/internal/chat/cost.go` had already
// grown 21 entries past, and whose keys were bare names the product never
// sends -- so a cloud turn priced at zero and the footer showed nothing.
// One table answers "what did this cost", it is the Go one, and the figure
// reaches this side on `Message.cost`.
//
// `formatCost` went with it and had ZERO callers in the whole workspace,
// which also retires the argument in [[P0-351]] that rested on it.

// Memory / vector search types (Stage 13)
export type {
  SourceType,
  VectorSearchRequest,
  VectorSearchResult,
  VectorSearchResponse,
  MemoryCategory,
  MemoryFact,
  ContextBudget,
  CrossConvFragment,
  SummaryBlock,
  InjectedContextInfo,
} from './types/memory';

// Branch-tree utilities
export {
  buildMessageTree,
  getActivePath,
  getBranchCount,
  getSiblings,
  getSiblingIndex,
} from './branch';
