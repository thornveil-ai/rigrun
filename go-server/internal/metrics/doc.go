// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package metrics provides cost tracking, request metrics, and observability for rigrun.
//
// This package tracks token usage and costs across different LLM tiers,
// providing insights for budget management and cost optimization.
//
// # Key Types
//
//   - Tracker: Main cost tracking interface
//   - CostRecord: Single cost event with tokens, tier, and timestamp
//   - Summary: Aggregated cost statistics for a time period
//   - Storage: Persistent storage for cost records
//
// # Privacy
//
// Cost tracking is local-only and does not transmit any data.
// Query content is never stored - only token counts and costs.
package metrics
