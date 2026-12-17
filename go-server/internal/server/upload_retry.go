// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: Apache-2.0

package server

// UploadRetryConfig defines the retry parameters exposed via the health/config endpoint.
type UploadRetryConfig struct {
	MaxRetries    int     `json:"max_retries"`
	BaseDelayMs   int     `json:"base_delay_ms"`
	MaxDelayMs    int     `json:"max_delay_ms"`
	BackoffFactor float64 `json:"backoff_factor"`
}

// DefaultUploadRetryConfig returns sensible defaults.
func DefaultUploadRetryConfig() UploadRetryConfig {
	return UploadRetryConfig{
		MaxRetries:    3,
		BaseDelayMs:   1000,
		MaxDelayMs:    10000,
		BackoffFactor: 2.0,
	}
}
