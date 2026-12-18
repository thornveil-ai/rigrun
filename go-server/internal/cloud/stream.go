// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package cloud

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/thornveil-ai/rigrun/internal/llm"
)

// ---------------------------------------------------------------------------
// STALL BUDGETS ON THE CLOUD PATH — FINISH.md P0-181.
//
// `sharedStreamingClient` has no Timeout, and that is right (client.go says
// why). What was missing is the bound that replaces it. Every request this file
// puts on that client now derives a context from llm.NewStreamStallGuard:
// 180 seconds before the first byte, 60 seconds of silence after it, total
// duration still the caller's.
//
// THE TRAP, AND WHY EVERY SITE BELOW CHECKS THE GUARD ON THE SUCCESS PATH.
//
// A tripped guard cancels the context, which closes the body. What the reader
// then sees is NOT reliably an error. `SSEReader.ReadEvent` maps io.EOF to a
// clean end of stream and `processStream` maps that to `return nil` -- so a
// stall could return success with a truncated answer, which is a worse outcome
// than the hang it replaced. 39C hit the identical shape with bufio.Scanner.
//
// So `guard.StallMessage` is consulted AFTER the stream ends, whatever the
// stream reported, and it wins. A non-empty message means a budget ran out;
// nothing else can produce one.
//
// It is also checked before classifying a transport error, for the Go reason
// spelled out on llm.StallGuard.Err: a cancelled context is indistinguishable
// from the user pressing stop by the time the error surfaces.
// ---------------------------------------------------------------------------

// stallGuarded derives a stall-watched context for one streaming request.
//
// The returned context MUST be the one the request is built with, and Stop MUST
// be deferred -- the watchdog goroutine and the derived context leak otherwise.
func stallGuarded(ctx context.Context) (context.Context, *llm.StallGuard) {
	return llm.NewStreamStallGuard(ctx)
}

// STREAMING: Robust SSE parsing with error handling

// STREAMING CONSTANTS

// MaxChunkSize is the maximum allowed size for a single SSE chunk (64KB)
const MaxChunkSize = 64 * 1024

// STREAMING TYPES

// StreamChunk represents a single chunk from the OpenRouter streaming response.
type StreamChunk struct {
	ID      string `json:"id"`
	Model   string `json:"model"`
	Choices []struct {
		Delta struct {
			Content string `json:"content"`
			Role    string `json:"role,omitempty"`
		} `json:"delta"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Error error `json:"-"` // Error field for channel-based streaming
}

// GetContent returns the content from the first choice's delta.
func (c *StreamChunk) GetContent() string {
	if len(c.Choices) > 0 {
		return c.Choices[0].Delta.Content
	}
	return ""
}

// GetRole returns the role from the first choice's delta.
func (c *StreamChunk) GetRole() string {
	if len(c.Choices) > 0 {
		return c.Choices[0].Delta.Role
	}
	return ""
}

// IsDone returns true if the stream has finished.
func (c *StreamChunk) IsDone() bool {
	if len(c.Choices) > 0 {
		return c.Choices[0].FinishReason != ""
	}
	return false
}

// GetFinishReason returns the finish reason if streaming is complete.
func (c *StreamChunk) GetFinishReason() string {
	if len(c.Choices) > 0 {
		return c.Choices[0].FinishReason
	}
	return ""
}

// HasError returns true if the chunk contains an error.
func (c *StreamChunk) HasError() bool {
	return c.Error != nil
}

// StreamCallback is the function type called for each received chunk.
type StreamCallback func(chunk StreamChunk)

// CompletionRequest represents a generic completion request for streaming.
type CompletionRequest struct {
	Model       string        `json:"model"`
	Messages    []ChatMessage `json:"messages"`
	Temperature float64       `json:"temperature,omitempty"`
	MaxTokens   int           `json:"max_tokens,omitempty"`
	Stream      bool          `json:"stream"`
}

// StreamStats holds statistics collected during streaming.
type StreamStats struct {
	FirstTokenTime time.Duration
	TotalTime      time.Duration
	TokenCount     int
	Model          string
}

// StreamError represents an error that occurred during streaming,
// preserving any partial content received before the error.
type StreamError struct {
	Partial string // Content received before error
	Err     error
}

// Error implements the error interface.
func (e *StreamError) Error() string {
	if e.Partial != "" {
		return fmt.Sprintf("stream error (partial content received: %d chars): %v", len(e.Partial), e.Err)
	}
	return fmt.Sprintf("stream error: %v", e.Err)
}

// Unwrap returns the underlying error.
func (e *StreamError) Unwrap() error {
	return e.Err
}

// SSE READER

// SSEReader parses Server-Sent Events from a stream.
type SSEReader struct {
	reader *bufio.Reader
}

// NewSSEReader creates a new SSE reader from an io.Reader.
func NewSSEReader(r io.Reader) *SSEReader {
	return &SSEReader{
		reader: bufio.NewReader(r),
	}
}

// ReadEvent reads the next SSE event from the stream.
// Returns the event type, data, and any error.
// The event type is typically empty for OpenRouter responses.
// Returns io.EOF when the stream ends.
func (s *SSEReader) ReadEvent() (string, []byte, error) {
	var eventType string
	var dataLines [][]byte

	for {
		line, err := s.reader.ReadBytes('\n')
		if err != nil {
			if err == io.EOF {
				// If we have data, return it before EOF
				if len(dataLines) > 0 {
					return eventType, bytes.Join(dataLines, []byte("\n")), nil
				}
				return "", nil, io.EOF
			}
			return "", nil, err
		}

		// Trim trailing newline and carriage return
		line = bytes.TrimRight(line, "\r\n")

		// Empty line signals end of event
		if len(line) == 0 {
			if len(dataLines) > 0 {
				return eventType, bytes.Join(dataLines, []byte("\n")), nil
			}
			continue
		}

		// Parse field
		if bytes.HasPrefix(line, []byte("event:")) {
			eventType = string(bytes.TrimSpace(line[6:]))
		} else if bytes.HasPrefix(line, []byte("data:")) {
			data := bytes.TrimSpace(line[5:])
			dataLines = append(dataLines, data)
		} else if bytes.HasPrefix(line, []byte("data: ")) {
			data := line[6:]
			dataLines = append(dataLines, data)
		}
		// Ignore other fields (id:, retry:, comments starting with :)
	}
}

// STREAMING CHAT

// ChatStream performs a streaming chat completion request.
// The callback is called for each chunk received.
// Supports context cancellation.
func (c *OpenRouterClient) ChatStream(ctx context.Context, messages []ChatMessage, callback StreamCallback) error {
	if !c.IsConfigured() {
		return ErrNotConfigured
	}

	url := c.baseURL + "/chat/completions"

	// SC-7 + SC-17. This is the path the desktop uses for every cloud turn.
	if err := c.preflightEgress(url); err != nil {
		return err
	}

	reqBody := ChatRequest{
		Model:    c.model,
		Messages: messages,
		Stream:   true,
	}

	bodyBytes, err := json.Marshal(reqBody)
	if err != nil {
		return fmt.Errorf("failed to marshal request: %w", err)
	}

	// P0-181. Derived BEFORE the request, because the guard bounds the request
	// by cancelling this context.
	ctx, guard := stallGuarded(ctx)
	defer guard.Stop()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(bodyBytes))
	if err != nil {
		return fmt.Errorf("failed to create request: %w", err)
	}

	c.setHeaders(req)
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")
	req.Header.Set("Connection", "keep-alive")

	// PERFORMANCE: Use shared streaming client with connection pooling
	// SECURITY: TLS 1.2+ enforced via shared client configuration
	resp, err := sharedStreamingClient.Do(req)
	if err != nil {
		// Ask the guard first: it cancelled this, and a cancelled context reads
		// as "the user pressed stop" by the time it reaches any classifier.
		if msg := guard.StallMessage(url); msg != "" {
			return errors.New(msg)
		}
		return fmt.Errorf("request failed: %w", err)
	}
	defer resp.Body.Close()

	// Handle error responses
	if resp.StatusCode != http.StatusOK {
		body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
		if err != nil {
			return fmt.Errorf("failed to read error response (status %d): %w", resp.StatusCode, err)
		}
		return c.handleErrorResponse(resp.StatusCode, body)
	}

	err = c.processStream(ctx, guard.Wrap(resp.Body), callback)
	// AFTER the stream, and it overrides a nil. See the header on stallGuarded:
	// a closed body reads as a clean end of stream, so without this line a
	// stalled request returns success with a truncated answer.
	if msg := guard.StallMessage(url); msg != "" {
		return errors.New(msg)
	}
	return err
}

// processStream reads and processes the SSE stream.
func (c *OpenRouterClient) processStream(ctx context.Context, body io.Reader, callback StreamCallback) error {
	reader := NewSSEReader(body)

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		_, data, err := reader.ReadEvent()
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}

		// Check for [DONE] signal
		if bytes.Equal(data, []byte("[DONE]")) {
			return nil
		}

		// Parse the chunk
		var chunk StreamChunk
		if err := json.Unmarshal(data, &chunk); err != nil {
			// Skip malformed chunks
			continue
		}

		callback(chunk)

		// Check if finished
		if chunk.IsDone() {
			return nil
		}
	}
}

// ChatStreamWithTools performs a streaming chat completion with tool definitions.
// OpenRouter Anthropic models emit content_block_start/delta/stop SSE events
// for tool_use. Text content is forwarded via textCallback; completed tool
// calls are forwarded via toolCallback.
func (c *OpenRouterClient) ChatStreamWithTools(
	ctx context.Context,
	model string,
	messages []ChatMessage,
	tools []OpenRouterTool,
	textCallback StreamCallback,
	toolCallback ToolStreamCallback,
) error {
	if !c.IsConfigured() {
		return ErrNotConfigured
	}

	url := c.baseURL + "/chat/completions"

	// SC-7 + SC-17. This path had NEITHER check: agentic tool runs against a
	// cloud model egressed with no certificate validation and no airgap gate.
	if err := c.preflightEgress(url); err != nil {
		return err
	}

	reqBody := ChatRequest{
		Model:    model,
		Messages: messages,
		Stream:   true,
		Tools:    tools,
	}

	bodyBytes, err := json.Marshal(reqBody)
	if err != nil {
		return fmt.Errorf("failed to marshal request: %w", err)
	}

	// P0-181. The agentic path, which runs many turns back to back: one
	// silent turn here used to stall the whole run.
	ctx, guard := stallGuarded(ctx)
	defer guard.Stop()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(bodyBytes))
	if err != nil {
		return fmt.Errorf("failed to create request: %w", err)
	}

	c.setHeaders(req)
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")
	req.Header.Set("Connection", "keep-alive")

	resp, err := sharedStreamingClient.Do(req)
	if err != nil {
		if msg := guard.StallMessage(url); msg != "" {
			return errors.New(msg)
		}
		return fmt.Errorf("request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
		if err != nil {
			return fmt.Errorf("failed to read error response (status %d): %w", resp.StatusCode, err)
		}
		return c.handleErrorResponse(resp.StatusCode, body)
	}

	err = c.processToolStream(ctx, guard.Wrap(resp.Body), textCallback, toolCallback)
	if msg := guard.StallMessage(url); msg != "" {
		return errors.New(msg)
	}
	return err
}

// processToolStream reads an SSE stream that may contain both text content
// and tool_use events (Anthropic content_block_start/delta/stop format).
func (c *OpenRouterClient) processToolStream(
	ctx context.Context,
	body io.Reader,
	textCallback StreamCallback,
	toolCallback ToolStreamCallback,
) error {
	reader := NewSSEReader(body)
	accumulators := make(map[int]*ToolUseAccumulator)

	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		eventType, data, err := reader.ReadEvent()
		if err != nil {
			if err == io.EOF {
				return nil
			}
			return err
		}

		if bytes.Equal(data, []byte("[DONE]")) {
			return nil
		}

		switch eventType {
		case "content_block_start", "content_block_delta", "content_block_stop":
			var toolEvent OpenRouterToolEvent
			if err := json.Unmarshal(data, &toolEvent); err != nil {
				continue
			}

			// Handle text_delta: forward text to callback
			if eventType == "content_block_delta" && toolEvent.Delta != nil &&
				toolEvent.Delta.Type == "text_delta" && toolEvent.Delta.Text != "" {
				textCallback(textChunk(toolEvent.Delta.Text))
				continue
			}

			// Handle tool_use events
			if result := NormalizeOpenRouterToolEvent(toolEvent, accumulators); result != nil {
				toolCallback(*result)
			}

		case "message_stop":
			return nil

		case "message_start", "message_delta", "ping":
			continue

		default:
			// Standard OpenAI-format chunk
			var chunk StreamChunk
			if err := json.Unmarshal(data, &chunk); err != nil {
				continue
			}
			textCallback(chunk)
			if chunk.IsDone() {
				return nil
			}
		}
	}
}

// textChunk creates a StreamChunk containing only text content.
func textChunk(content string) StreamChunk {
	return StreamChunk{
		Choices: []struct {
			Delta struct {
				Content string `json:"content"`
				Role    string `json:"role,omitempty"`
			} `json:"delta"`
			FinishReason string `json:"finish_reason"`
		}{
			{
				Delta: struct {
					Content string `json:"content"`
					Role    string `json:"role,omitempty"`
				}{
					Content: content,
				},
			},
		},
	}
}

// ChatStreamWithStats performs a streaming chat and collects statistics.
func (c *OpenRouterClient) ChatStreamWithStats(ctx context.Context, messages []ChatMessage, callback StreamCallback) (*StreamStats, error) {
	stats := &StreamStats{}
	startTime := time.Now()
	var firstTokenTime time.Time
	tokenCount := 0

	wrappedCallback := func(chunk StreamChunk) {
		content := chunk.GetContent()
		if content != "" {
			tokenCount++
			if firstTokenTime.IsZero() {
				firstTokenTime = time.Now()
				stats.FirstTokenTime = firstTokenTime.Sub(startTime)
			}
		}
		if chunk.Model != "" {
			stats.Model = chunk.Model
		}
		callback(chunk)
	}

	err := c.ChatStream(ctx, messages, wrappedCallback)

	stats.TotalTime = time.Since(startTime)
	stats.TokenCount = tokenCount

	return stats, err
}

// STREAMING WITH RETRY

// streamWithRetry performs a streaming request with retry logic.
// Retries on connection errors but not on 4xx errors.
func (c *OpenRouterClient) streamWithRetry(ctx context.Context, req *http.Request, callback StreamCallback) error {
	var lastErr error
	var accumulated strings.Builder

	for attempt := 0; attempt < c.maxRetries; attempt++ {
		// Apply backoff delay after first attempt
		if attempt > 0 {
			delay := c.calculateBackoff(attempt)
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(delay):
			}
		}

		// Clone the request body for retry
		var bodyBytes []byte
		if req.Body != nil {
			var readErr error
			bodyBytes, readErr = io.ReadAll(req.Body)
			if readErr != nil {
				lastErr = fmt.Errorf("failed to read request body for retry: %w", readErr)
				continue
			}
			req.Body = io.NopCloser(bytes.NewReader(bodyBytes))
		}

		// P0-181. One guard PER ATTEMPT, not one for the loop: the budgets
		// bound a single silent connection, and a retry that reconnects has
		// earned its own 180 seconds. Stopped explicitly at each exit below
		// rather than deferred, because a defer inside a loop body would hold
		// every attempt's watchdog open until the function returns.
		attemptCtx, guard := stallGuarded(ctx)

		// Create new request for retry
		newReq := req.Clone(attemptCtx)
		if bodyBytes != nil {
			newReq.Body = io.NopCloser(bytes.NewReader(bodyBytes))
		}

		// PERFORMANCE: Use shared streaming client with connection pooling
		// SECURITY: TLS 1.2+ enforced via shared client configuration
		resp, err := sharedStreamingClient.Do(newReq)
		if err != nil {
			if msg := guard.StallMessage(req.URL.String()); msg != "" {
				err = errors.New(msg)
			}
			guard.Stop()
			lastErr = err
			continue
		}

		// Don't retry on 4xx errors
		if resp.StatusCode >= 400 && resp.StatusCode < 500 {
			body, readErr := io.ReadAll(io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			guard.Stop()
			if readErr != nil {
				return fmt.Errorf("failed to read error response (status %d): %w", resp.StatusCode, readErr)
			}
			return c.handleErrorResponse(resp.StatusCode, body)
		}

		// Check for other error responses
		if resp.StatusCode != http.StatusOK {
			body, readErr := io.ReadAll(io.LimitReader(resp.Body, 4096))
			resp.Body.Close()
			guard.Stop()
			if readErr != nil {
				lastErr = fmt.Errorf("failed to read error response (status %d): %w", resp.StatusCode, readErr)
				continue
			}
			lastErr = c.handleErrorResponse(resp.StatusCode, body)
			continue
		}

		// Wrap callback to accumulate content
		wrappedCallback := func(chunk StreamChunk) {
			accumulated.WriteString(chunk.GetContent())
			callback(chunk)
		}

		err = c.processStream(attemptCtx, guard.Wrap(resp.Body), wrappedCallback)
		resp.Body.Close()
		// Overrides a nil for the reason on stallGuarded, and it must happen
		// before Stop() -- Stop cancels, and the reason is read off the guard.
		if msg := guard.StallMessage(req.URL.String()); msg != "" {
			err = errors.New(msg)
		}
		guard.Stop()

		if err != nil {
			// Connection error during streaming
			if !errors.Is(err, context.Canceled) && !errors.Is(err, context.DeadlineExceeded) {
				lastErr = &StreamError{
					Partial: accumulated.String(),
					Err:     err,
				}
				continue
			}
			return err
		}

		return nil
	}

	// All retries exhausted
	if lastErr != nil {
		if accumulated.Len() > 0 {
			return &StreamError{
				Partial: accumulated.String(),
				Err:     fmt.Errorf("max retries exceeded: %w", lastErr),
			}
		}
		return fmt.Errorf("max retries exceeded: %w", lastErr)
	}
	return errors.New("max retries exceeded")
}

// ChatStreamWithRetry performs a streaming chat with retry logic.
func (c *OpenRouterClient) ChatStreamWithRetry(ctx context.Context, messages []ChatMessage, callback StreamCallback) error {
	if !c.IsConfigured() {
		return ErrNotConfigured
	}

	url := c.baseURL + "/chat/completions"

	// SC-7 + SC-17.
	if err := c.preflightEgress(url); err != nil {
		return err
	}

	reqBody := ChatRequest{
		Model:    c.model,
		Messages: messages,
		Stream:   true,
	}

	bodyBytes, err := json.Marshal(reqBody)
	if err != nil {
		return fmt.Errorf("failed to marshal request: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(bodyBytes))
	if err != nil {
		return fmt.Errorf("failed to create request: %w", err)
	}

	c.setHeaders(req)
	req.Header.Set("Accept", "text/event-stream")
	req.Header.Set("Cache-Control", "no-cache")
	req.Header.Set("Connection", "keep-alive")

	return c.streamWithRetry(ctx, req, callback)
}

// RATE LIMIT HANDLING

// handleRateLimit handles rate limit responses by parsing Retry-After
// and waiting the appropriate time before returning.
func (c *OpenRouterClient) handleRateLimit(resp *http.Response) error {
	retryAfter := resp.Header.Get("Retry-After")
	if retryAfter == "" {
		return ErrRateLimited
	}

	// Try to parse as seconds
	seconds, err := strconv.Atoi(retryAfter)
	if err == nil {
		return &RateLimitError{
			RetryAfter: time.Duration(seconds) * time.Second,
		}
	}

	// Try to parse as HTTP date
	t, err := http.ParseTime(retryAfter)
	if err == nil {
		return &RateLimitError{
			RetryAfter: time.Until(t),
		}
	}

	return ErrRateLimited
}

// RateLimitError represents a rate limit error with retry information.
type RateLimitError struct {
	RetryAfter time.Duration
}

// Error implements the error interface.
func (e *RateLimitError) Error() string {
	if e.RetryAfter > 0 {
		return fmt.Sprintf("rate limited, retry after %v", e.RetryAfter)
	}
	return "rate limited"
}

// Is allows RateLimitError to be compared with ErrRateLimited.
func (e *RateLimitError) Is(target error) bool {
	return target == ErrRateLimited
}

// ACCUMULATED RESPONSE

// ChatStreamAccumulate performs a streaming chat but returns the full response
// at the end. This is useful for simple use cases where you want streaming
// for progress but need the complete response.
func (c *OpenRouterClient) ChatStreamAccumulate(ctx context.Context, messages []ChatMessage) (string, error) {
	var accumulated strings.Builder

	err := c.ChatStream(ctx, messages, func(chunk StreamChunk) {
		accumulated.WriteString(chunk.GetContent())
	})

	if err != nil {
		// Check if it's a stream error with partial content
		var streamErr *StreamError
		if errors.As(err, &streamErr) && streamErr.Partial != "" {
			return streamErr.Partial, err
		}
		return accumulated.String(), err
	}

	return accumulated.String(), nil
}

// TOKEN COUNTER WRAPPER

// WithTokenCounter wraps a callback to count tokens as they arrive.
// The counter is incremented for each chunk that contains content.
func WithTokenCounter(callback StreamCallback, counter *int) StreamCallback {
	return func(chunk StreamChunk) {
		if chunk.GetContent() != "" {
			*counter++
		}
		callback(chunk)
	}
}

// STREAM ACCUMULATOR

// StreamAccumulator collects streaming chunks and builds a complete response.
type StreamAccumulator struct {
	Content      strings.Builder
	TokenCount   int
	Model        string
	FinishReason string
	StartTime    time.Time
	FirstTokenAt time.Time
	Done         bool
	Error        error
}

// NewStreamAccumulator creates a new accumulator.
func NewStreamAccumulator() *StreamAccumulator {
	return &StreamAccumulator{
		StartTime: time.Now(),
	}
}

// Add processes a new chunk.
func (a *StreamAccumulator) Add(chunk StreamChunk) {
	content := chunk.GetContent()
	if content != "" {
		a.TokenCount++
		if a.FirstTokenAt.IsZero() {
			a.FirstTokenAt = time.Now()
		}
		a.Content.WriteString(content)
	}

	if chunk.Model != "" {
		a.Model = chunk.Model
	}

	if chunk.IsDone() {
		a.Done = true
		a.FinishReason = chunk.GetFinishReason()
	}
}

// GetContent returns the accumulated content.
func (a *StreamAccumulator) GetContent() string {
	return a.Content.String()
}

// GetStats returns the collected statistics.
func (a *StreamAccumulator) GetStats() *StreamStats {
	var ttft time.Duration
	if !a.FirstTokenAt.IsZero() {
		ttft = a.FirstTokenAt.Sub(a.StartTime)
	}

	return &StreamStats{
		FirstTokenTime: ttft,
		TotalTime:      time.Since(a.StartTime),
		TokenCount:     a.TokenCount,
		Model:          a.Model,
	}
}

// Callback returns a StreamCallback that accumulates to this accumulator.
func (a *StreamAccumulator) Callback() StreamCallback {
	return func(chunk StreamChunk) {
		a.Add(chunk)
	}
}

// CHANNEL-BASED STREAMING

// ChatStreamChan performs a streaming chat and returns a channel of chunks.
// The channel is closed when streaming is complete or an error occurs.
// Errors are available via the returned error channel.
func (c *OpenRouterClient) ChatStreamChan(ctx context.Context, messages []ChatMessage) (<-chan StreamChunk, <-chan error) {
	chunkChan := make(chan StreamChunk, 64)
	errChan := make(chan error, 1)

	go func() {
		defer close(chunkChan)
		defer close(errChan)

		err := c.ChatStream(ctx, messages, func(chunk StreamChunk) {
			select {
			case chunkChan <- chunk:
			case <-ctx.Done():
				return
			}
		})

		if err != nil {
			select {
			case errChan <- err:
			case <-ctx.Done():
			}
		}
	}()

	return chunkChan, errChan
}

// CHANNEL-BASED COMPLETION STREAMING

// StreamCompletion performs a streaming completion request and returns a channel of chunks.
// This function provides robust SSE parsing with proper error handling.
// Errors are delivered through the StreamChunk.Error field.
func (c *OpenRouterClient) StreamCompletion(ctx context.Context, req *CompletionRequest) (<-chan StreamChunk, error) {
	if !c.IsConfigured() {
		return nil, ErrNotConfigured
	}

	chunks := make(chan StreamChunk, 100)

	go func() {
		defer close(chunks)

		resp, guard, err := c.sendStreamRequest(ctx, req)
		// P0-181: the guard outlives sendStreamRequest deliberately, so it is
		// stopped here, in the goroutine that actually reads the body.
		defer guard.Stop()
		if err != nil {
			chunks <- StreamChunk{Error: err}
			return
		}
		defer resp.Body.Close()

		reader := bufio.NewReader(guard.Wrap(resp.Body))
		for {
			select {
			case <-ctx.Done():
				chunks <- StreamChunk{Error: ctx.Err()}
				return
			default:
			}

			line, err := reader.ReadString('\n')
			// P0-181. io.EOF FIRST, and the guard before it is believed. A
			// cancelled body reads as a clean end of stream, so returning here
			// unconditionally would end the channel with no error at all and
			// the consumer would treat a stalled answer as a finished one.
			if msg := guard.StallMessage(c.baseURL); msg != "" {
				chunks <- StreamChunk{Error: errors.New(msg)}
				return
			}
			if err == io.EOF {
				return
			}
			if err != nil {
				chunks <- StreamChunk{Error: fmt.Errorf("read error: %w", err)}
				return
			}

			// Parse SSE
			if strings.HasPrefix(line, "data: ") {
				data := strings.TrimPrefix(line, "data: ")
				data = strings.TrimSpace(data)

				if data == "[DONE]" {
					return
				}

				var chunk StreamChunk
				if err := json.Unmarshal([]byte(data), &chunk); err != nil {
					chunks <- StreamChunk{Error: fmt.Errorf("parse error: %w", err)}
					continue // Don't abort on single parse error
				}

				chunks <- chunk
			}
		}
	}()

	return chunks, nil
}

// sendStreamRequest sends the streaming HTTP request and returns the response.
//
// P0-181: it returns the StallGuard too, because the response body outlives
// this function -- both callers read it from a goroutine. A guard stopped here
// would bound the handshake and nothing else, which is the shape of a fix
// rather than a fix. The caller MUST `defer guard.Stop()`, wrap the body, and
// consult `guard.StallMessage` after the read loop ends. `guard` is non-nil on
// every return, including the error ones, so a caller's defer is always safe.
func (c *OpenRouterClient) sendStreamRequest(ctx context.Context, req *CompletionRequest) (*http.Response, *llm.StallGuard, error) {
	url := c.baseURL + "/chat/completions"

	ctx, guard := stallGuarded(ctx)

	// SC-7 + SC-17. Backs StreamCompletion and StreamWithReconnect.
	if err := c.preflightEgress(url); err != nil {
		return nil, guard, err
	}

	// Ensure stream is enabled
	req.Stream = true

	// Use client's model if not specified in request
	if req.Model == "" {
		req.Model = c.model
	}

	bodyBytes, err := json.Marshal(req)
	if err != nil {
		return nil, guard, fmt.Errorf("failed to marshal request: %w", err)
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(bodyBytes))
	if err != nil {
		return nil, guard, fmt.Errorf("failed to create request: %w", err)
	}

	c.setHeaders(httpReq)
	httpReq.Header.Set("Accept", "text/event-stream")
	httpReq.Header.Set("Cache-Control", "no-cache")
	httpReq.Header.Set("Connection", "keep-alive")

	// PERFORMANCE: Use shared streaming client with connection pooling
	// SECURITY: TLS 1.2+ enforced via shared client configuration
	resp, err := sharedStreamingClient.Do(httpReq)
	if err != nil {
		if msg := guard.StallMessage(url); msg != "" {
			return nil, guard, errors.New(msg)
		}
		return nil, guard, fmt.Errorf("request failed: %w", err)
	}

	// Handle error responses
	if resp.StatusCode != http.StatusOK {
		body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		if err != nil {
			return nil, guard, fmt.Errorf("failed to read error response (status %d): %w", resp.StatusCode, err)
		}
		return nil, guard, c.handleErrorResponse(resp.StatusCode, body)
	}

	return resp, guard, nil
}

// BUFFER MANAGEMENT

// readChunk reads a complete SSE event from the reader with buffer size limits.
// Returns the complete event data or an error if the chunk exceeds MaxChunkSize.
func (c *OpenRouterClient) readChunk(reader *bufio.Reader) (string, error) {
	var buf strings.Builder
	for {
		line, err := reader.ReadString('\n')
		if err != nil {
			return buf.String(), err
		}

		buf.WriteString(line)
		if buf.Len() > MaxChunkSize {
			return "", fmt.Errorf("chunk too large: %d bytes", buf.Len())
		}

		if line == "\n" { // End of SSE event
			return buf.String(), nil
		}
	}
}

// STREAMING WITH RECONNECTION

// ReconnectState tracks the state for reconnection logic.
type ReconnectState struct {
	LastEventID    string
	AccumulatedLen int
	RetryCount     int
	MaxRetries     int
}

// StreamWithReconnect performs a streaming completion with automatic reconnection
// for dropped connections. It tracks progress for resume capability if supported by the API.
func (c *OpenRouterClient) StreamWithReconnect(ctx context.Context, req *CompletionRequest) (<-chan StreamChunk, error) {
	if !c.IsConfigured() {
		return nil, ErrNotConfigured
	}

	chunks := make(chan StreamChunk, 100)

	go func() {
		defer close(chunks)

		state := &ReconnectState{
			MaxRetries: c.maxRetries,
		}

		for state.RetryCount <= state.MaxRetries {
			// Check context before attempting connection
			select {
			case <-ctx.Done():
				chunks <- StreamChunk{Error: ctx.Err()}
				return
			default:
			}

			err := c.streamWithState(ctx, req, chunks, state)
			if err == nil {
				// Completed successfully
				return
			}

			// Check if error is retryable
			if !isStreamRetryable(err) {
				chunks <- StreamChunk{Error: err}
				return
			}

			// Context errors are not retryable
			if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
				chunks <- StreamChunk{Error: err}
				return
			}

			// Apply backoff before retry
			state.RetryCount++
			if state.RetryCount > state.MaxRetries {
				chunks <- StreamChunk{Error: fmt.Errorf("max reconnection attempts exceeded: %w", err)}
				return
			}

			delay := c.calculateBackoff(state.RetryCount)
			select {
			case <-ctx.Done():
				chunks <- StreamChunk{Error: ctx.Err()}
				return
			case <-time.After(delay):
				// Continue to retry
			}
		}
	}()

	return chunks, nil
}

// streamWithState performs a single streaming attempt with state tracking.
func (c *OpenRouterClient) streamWithState(ctx context.Context, req *CompletionRequest, chunks chan<- StreamChunk, state *ReconnectState) error {
	// P0-181. One guard per attempt: StreamWithReconnect calls this in a retry
	// loop, and a reconnection has earned its own first-byte budget.
	resp, guard, err := c.sendStreamRequest(ctx, req)
	defer guard.Stop()
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	reader := bufio.NewReader(guard.Wrap(resp.Body))
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		// Use buffer-safe reading
		eventData, err := c.readChunk(reader)
		// P0-181, and here it decides a RETRY as well as a report: a stall
		// returned as `nil` would be read by StreamWithReconnect as "completed
		// successfully" and the reconnection would never happen.
		if msg := guard.StallMessage(c.baseURL); msg != "" {
			return errors.New(msg)
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return fmt.Errorf("read error: %w", err)
		}

		// Parse SSE lines from the event
		lines := strings.Split(eventData, "\n")
		for _, line := range lines {
			// Track event ID for reconnection
			if strings.HasPrefix(line, "id: ") {
				state.LastEventID = strings.TrimPrefix(line, "id: ")
				state.LastEventID = strings.TrimSpace(state.LastEventID)
			}

			if strings.HasPrefix(line, "data: ") {
				data := strings.TrimPrefix(line, "data: ")
				data = strings.TrimSpace(data)

				if data == "[DONE]" {
					return nil
				}

				var chunk StreamChunk
				if err := json.Unmarshal([]byte(data), &chunk); err != nil {
					chunks <- StreamChunk{Error: fmt.Errorf("parse error: %w", err)}
					continue // Don't abort on single parse error
				}

				// Track accumulated content length for progress
				state.AccumulatedLen += len(chunk.GetContent())

				chunks <- chunk
			}
		}
	}
}

// HELPER FUNCTIONS

// isStreamRetryable determines if a streaming error should trigger a retry.
func isStreamRetryable(err error) bool {
	// Don't retry on context cancellation
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return false
	}

	// Don't retry on client errors (4xx)
	var orErr *OpenRouterError
	if errors.As(err, &orErr) {
		if orErr.Status >= 400 && orErr.Status < 500 {
			return false
		}
		return orErr.Status >= 500
	}

	// Rate limiting can be retried
	if errors.Is(err, ErrRateLimited) {
		return true
	}

	// Network errors are retryable
	return true
}
