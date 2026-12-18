// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package storage

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/thornveil-ai/rigrun/internal/envutil"
	"github.com/thornveil-ai/rigrun/internal/util"
)

// ToolApprovalMode controls when Ask-level agentic tool calls prompt the user.
type ToolApprovalMode string

const (
	ToolApprovalModeAsk       ToolApprovalMode = "ask"
	ToolApprovalModeSandboxed ToolApprovalMode = "sandboxed"
	ToolApprovalModeAll       ToolApprovalMode = "all"
)

var ErrInvalidToolApprovalMode = errors.New("tool_approval_mode must be one of: ask, sandboxed, all")

// ParseToolApprovalMode validates a raw mode string.
func ParseToolApprovalMode(raw string) (ToolApprovalMode, error) {
	switch ToolApprovalMode(strings.TrimSpace(raw)) {
	case ToolApprovalModeAsk:
		return ToolApprovalModeAsk, nil
	case ToolApprovalModeSandboxed:
		return ToolApprovalModeSandboxed, nil
	case ToolApprovalModeAll:
		return ToolApprovalModeAll, nil
	default:
		return "", ErrInvalidToolApprovalMode
	}
}

type storedUserToolSettings struct {
	UserID           string           `json:"user_id"`
	ToolApprovalMode ToolApprovalMode `json:"tool_approval_mode"`
	UpdatedAt        time.Time        `json:"updated_at"`
}

// ToolSettingsStore persists per-user tool approval settings on the server.
type ToolSettingsStore struct {
	BaseDir string
	mu      sync.RWMutex
}

// NewToolSettingsStore creates a store under <RIGRUN_DATA_DIR>/tool_settings.
func NewToolSettingsStore() (*ToolSettingsStore, error) {
	baseDir, err := envutil.DataPath("tool_settings")
	if err != nil {
		return nil, err
	}
	return NewToolSettingsStoreWithDir(baseDir)
}

// NewToolSettingsStoreWithDir creates a store rooted at baseDir.
func NewToolSettingsStoreWithDir(baseDir string) (*ToolSettingsStore, error) {
	if err := os.MkdirAll(baseDir, 0700); err != nil {
		return nil, err
	}
	return &ToolSettingsStore{BaseDir: baseDir}, nil
}

// GetApprovalMode returns the stored mode for userID, defaulting to "ask".
func (s *ToolSettingsStore) GetApprovalMode(userID string) (ToolApprovalMode, error) {
	if s == nil {
		return ToolApprovalModeAsk, nil
	}
	s.mu.RLock()
	defer s.mu.RUnlock()

	data, err := os.ReadFile(s.filePath(userID))
	if err != nil {
		if os.IsNotExist(err) {
			return ToolApprovalModeAsk, nil
		}
		return ToolApprovalModeAsk, err
	}

	var rec storedUserToolSettings
	if err := json.Unmarshal(data, &rec); err != nil {
		return ToolApprovalModeAsk, err
	}
	mode, err := ParseToolApprovalMode(string(rec.ToolApprovalMode))
	if err != nil {
		return ToolApprovalModeAsk, nil
	}
	return mode, nil
}

// SetApprovalMode validates and atomically persists mode for userID.
func (s *ToolSettingsStore) SetApprovalMode(userID string, mode ToolApprovalMode) error {
	valid, err := ParseToolApprovalMode(string(mode))
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	rec := storedUserToolSettings{
		UserID:           normalizeSettingsUserKey(userID),
		ToolApprovalMode: valid,
		UpdatedAt:        time.Now().UTC(),
	}
	data, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	return util.AtomicWriteFile(s.filePath(userID), data, 0600)
}

func normalizeSettingsUserKey(userID string) string {
	trimmed := strings.TrimSpace(userID)
	if trimmed == "" {
		return "anonymous"
	}
	return trimmed
}

func (s *ToolSettingsStore) filePath(userID string) string {
	key := normalizeSettingsUserKey(userID)
	safe := true
	for _, r := range key {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_') {
			safe = false
			break
		}
	}
	if !safe || len(key) > 96 {
		sum := sha256.Sum256([]byte(key))
		key = "u_" + hex.EncodeToString(sum[:16])
	}
	return filepath.Join(s.BaseDir, key+".json")
}
