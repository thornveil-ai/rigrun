// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// ---------------------------------------------------------------------------
// Memory & vector search types for Stage 13 (RAG / semantic search).
// ---------------------------------------------------------------------------

import { type ClassificationLevel } from '@rigrun/shared';

// -- Source types -----------------------------------------------------------

export type SourceType = 'message' | 'conversation_summary' | 'memory_fact' | 'conversation_chunk';

// -- Vector search ----------------------------------------------------------

/**
 * VAL-C01 FIX: Use canonical ClassificationLevel from @rigrun/shared
 * instead of an unvalidated string for classification fields.
 */
export interface VectorSearchRequest {
  query: string;
  topK: number;
  minSimilarity: number;
  sourceTypes?: SourceType[];
  excludeConversationId?: string;
  classification: ClassificationLevel;
}

export interface VectorSearchResult {
  id: string;
  sourceType: SourceType;
  sourceId: string;
  conversationId?: string;
  text: string;
  similarity: number;
  rank: number;
  metadata: Record<string, string>;
}

export interface VectorSearchResponse {
  results: VectorSearchResult[];
  searchLatencyMs: number;
  totalResults: number;
}

// -- Memory facts -----------------------------------------------------------

export type MemoryCategory = 'fact' | 'preference' | 'correction' | 'instruction' | 'context';

export interface MemoryFact {
  id: string;
  category: MemoryCategory;
  content: string;
  confidence: number;
  active: boolean;
  classification: ClassificationLevel;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
  useCount: number;
  tags: string[];
}

// -- Context budget ---------------------------------------------------------

export interface ContextBudget {
  modelContextWindow: number;
  systemPromptTokens: number;
  injectedMemoryTokens: number;
  injectedCrossConvTokens: number;
  injectedSummaryTokens: number;
  conversationHistoryTokens: number;
  reservedForResponse: number;
  availableForMessage: number;
  usagePercent: number;
  thresholdLevel: 'normal' | 'warning' | 'danger' | 'critical';
}

// -- Injected context -------------------------------------------------------

export interface CrossConvFragment {
  conversationId: string;
  conversationTitle: string;
  content: string;
  similarity: number;
  tokenCount: number;
}

export interface SummaryBlock {
  id: string;
  level: 0 | 1 | 2 | 3;
  content: string;
  tokenCount: number;
  keyFacts: string[];
  createdAt: string;
}

export interface InjectedContextInfo {
  systemPromptAddendum: string;
  memoryFacts: MemoryFact[];
  crossConvFragments: CrossConvFragment[];
  summary?: SummaryBlock;
  totalInjectedTokens: number;
  searchLatencyMs: number;
}
