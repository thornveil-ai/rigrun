// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cache

import (
	"container/list"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/thornveil-ai/rigrun/internal/envutil"
	"os"
	"path/filepath"
	"sync"
	"time"
)

// CurrentCacheFileVersion is the version number for the cache file format.
// Increment this when making breaking changes to the CacheFile structure.
const CurrentCacheFileVersion = 1

// DefaultAutoSaveInterval is the default interval for auto-saving the cache to disk.
const DefaultAutoSaveInterval = 5 * time.Minute

// CacheFile represents the JSON structure for persisting cache to disk.
type CacheFile struct {
	Version   int                    `json:"version"`
	CreatedAt time.Time              `json:"created_at"`
	Entries   map[string]*CacheEntry `json:"entries"`
}

// SaveToFile persists the cache to disk in JSON format.
// It uses atomic write (write to temp file, then rename) for safety.
// Parent directories are created if they don't exist.
func (c *ExactCache) SaveToFile(path string) error {
	c.mu.RLock()
	defer c.mu.RUnlock()

	// Create cache file structure
	cacheFile := CacheFile{
		Version:   CurrentCacheFileVersion,
		CreatedAt: time.Now(),
		Entries:   make(map[string]*CacheEntry, len(c.entries)),
	}

	// Copy entries (only non-expired ones)
	now := time.Now()
	for key, elem := range c.entries {
		ce := elem.Value.(*cacheElement)
		if now.Before(ce.entry.ExpiresAt) {
			entryCopy := *ce.entry
			cacheFile.Entries[key] = &entryCopy
		}
	}

	// Marshal to JSON with indentation for readability
	data, err := json.MarshalIndent(cacheFile, "", "  ")
	if err != nil {
		return err
	}

	// Ensure parent directory exists
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}

	// Write to temp file first for atomic operation
	tempPath := path + ".tmp"
	if err := os.WriteFile(tempPath, data, 0644); err != nil {
		return err
	}

	// Rename temp file to target path (atomic on most systems)
	if err := os.Rename(tempPath, path); err != nil {
		// Clean up temp file on failure
		os.Remove(tempPath)
		return err
	}

	return nil
}

// LoadFromFile loads the cache from disk.
// Expired entries are filtered out during load.
// Returns nil if the file doesn't exist (not an error).
func (c *ExactCache) LoadFromFile(path string) error {
	// Read file contents
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			// File doesn't exist is not an error
			return nil
		}
		return err
	}

	// Unmarshal JSON
	var cacheFile CacheFile
	if err := json.Unmarshal(data, &cacheFile); err != nil {
		return err
	}

	// Check version compatibility
	if cacheFile.Version > CurrentCacheFileVersion {
		return errors.New("cache file version is newer than supported")
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	// Clear current entries
	c.entries = make(map[string]*list.Element)
	c.order = list.New()

	// Load entries, filtering out expired ones
	now := time.Now()
	for key, entry := range cacheFile.Entries {
		if entry != nil && now.Before(entry.ExpiresAt) {
			// Enforce max size during load
			if len(c.entries) >= c.maxSize {
				break
			}
			ce := &cacheElement{key: key, entry: entry}
			elem := c.order.PushBack(ce) // Push to back to preserve order
			c.entries[key] = elem
		}
	}

	return nil
}

// DefaultCachePath returns the default path for the cache file
// (~/.rigrun/cache.json).
//
// P1-31. The fallback here used to be ./.rigrun/cache.json. The cache holds
// prompt and response text -- the same content the conversation store is
// encrypted to protect -- so a working-directory fallback drops that content
// into whatever directory the process was started from: a git checkout, a temp
// directory, a network share. Nothing later moves it or notices it is there.
//
// There is no second-choice location. Callers get an error and say so.
func DefaultCachePath() (string, error) {
	path, err := envutil.DataPath("cache.json")
	if err != nil {
		return "", fmt.Errorf("refusing to place the cache: %w", err)
	}
	return path, nil
}

// autoSaveState holds the state for the auto-save goroutine.
type autoSaveState struct {
	stopChan chan struct{}
	wg       sync.WaitGroup
}

// StartAutoSave starts a background goroutine that periodically saves the cache to disk.
// Returns a stop function that should be called to stop the auto-save goroutine.
// The stop function blocks until the goroutine has finished.
func (c *ExactCache) StartAutoSave(path string, interval time.Duration) func() {
	if interval <= 0 {
		interval = DefaultAutoSaveInterval
	}

	state := &autoSaveState{
		stopChan: make(chan struct{}),
	}

	state.wg.Add(1)
	go func() {
		defer state.wg.Done()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()

		for {
			select {
			case <-ticker.C:
				// Save to file, ignore errors in background save
				_ = c.SaveToFile(path)
			case <-state.stopChan:
				// Final save before stopping
				_ = c.SaveToFile(path)
				return
			}
		}
	}()

	// Return stop function
	return func() {
		close(state.stopChan)
		state.wg.Wait()
	}
}

// ExportEntries returns a slice of all valid (non-expired) cache entries.
// This is useful for backup or migration purposes.
func (c *ExactCache) ExportEntries() []*CacheEntry {
	c.mu.RLock()
	defer c.mu.RUnlock()

	now := time.Now()
	entries := make([]*CacheEntry, 0, len(c.entries))

	for _, elem := range c.entries {
		ce := elem.Value.(*cacheElement)
		if ce.entry != nil && now.Before(ce.entry.ExpiresAt) {
			// Create a copy to avoid race conditions
			entryCopy := *ce.entry
			entries = append(entries, &entryCopy)
		}
	}

	return entries
}

// ImportEntries performs a bulk import of cache entries.
// Entries are added to the cache, respecting the max size limit.
// Expired entries are skipped.
func (c *ExactCache) ImportEntries(entries []*CacheEntry) {
	if len(entries) == 0 {
		return
	}

	c.mu.Lock()
	defer c.mu.Unlock()

	now := time.Now()

	for _, entry := range entries {
		if entry == nil {
			continue
		}

		// Skip expired entries
		if now.After(entry.ExpiresAt) {
			continue
		}

		// Generate key from query
		key := c.hashQuery(entry.Query)

		// Check if already exists
		if elem, exists := c.entries[key]; exists {
			// Update existing entry and move to front
			ce := elem.Value.(*cacheElement)
			ce.entry = entry
			c.order.MoveToFront(elem)
			continue
		}

		// Evict oldest if at max capacity
		if len(c.entries) >= c.maxSize {
			c.evictOldestLocked()
		}

		// Add new entry at front
		ce := &cacheElement{key: key, entry: entry}
		elem := c.order.PushFront(ce)
		c.entries[key] = elem
	}
}

// EnsureCacheDir creates the default cache directory if it doesn't exist.
// Returns the path to the cache directory.
func EnsureCacheDir() (string, error) {
	cacheDir, err := envutil.DataDir()
	if err != nil {
		return "", err
	}

	if err := os.MkdirAll(cacheDir, 0755); err != nil {
		return "", err
	}

	return cacheDir, nil
}

// LoadOrCreate loads a cache from the default path, or creates a new one if the file doesn't exist.
// This is a convenience function for typical usage.
func LoadOrCreate(maxSize int, ttl time.Duration) (*ExactCache, error) {
	cache := NewExactCache(maxSize, ttl)

	// Try to load existing cache
	path, err := DefaultCachePath()
	if err != nil {
		return cache, err
	}

	if err := cache.LoadFromFile(path); err != nil {
		// Return the empty cache but report the error
		return cache, err
	}

	return cache, nil
}

// LoadOrCreateDefault is like LoadOrCreate but uses default maxSize and TTL.
func LoadOrCreateDefault() (*ExactCache, error) {
	return LoadOrCreate(DefaultMaxSize, DefaultTTL)
}
