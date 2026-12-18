// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package ollama provides the HTTP client for communicating with Ollama API.
package llm

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// ERROR TYPES

// ClientError represents an error from the Ollama client.
type ClientError struct {
	Type    ErrorType
	Message string
	Cause   error
}

func (e *ClientError) Error() string {
	if e.Cause != nil {
		return e.Message + ": " + e.Cause.Error()
	}
	return e.Message
}

func (e *ClientError) Unwrap() error {
	return e.Cause
}

// Is makes the package sentinels match on CLASS rather than on pointer
// identity.
//
// FINISH.md P0-164. Every transport failure used to return the one shared
// `ErrNotRunning` pointer, so `errors.Is(err, ErrNotRunning)` and "this error
// says 'Ollama is not running'" were the same fact. Splitting the message per
// observation would have silently broken every errors.Is call site, because
// two distinct *ClientError values are never `==`. Matching on Type keeps the
// class question answerable while freeing the message to say what was seen.
func (e *ClientError) Is(target error) bool {
	t, ok := target.(*ClientError)
	if !ok {
		return false
	}
	return e.Type == t.Type
}

// ErrorType categorizes client errors for handling.
type ErrorType int

const (
	ErrTypeUnknown ErrorType = iota
	ErrTypeNotRunning
	ErrTypeTimeout
	ErrTypeModelNotFound
	ErrTypeContextExceeded
	ErrTypeConnection
	ErrTypeInvalidResponse
	// FINISH.md P0-164. Appended, never inserted: the values above are the
	// ones already written down in other packages' switch arms.
	//
	// ErrTypeNotInstalled is the ONLY state that means "there is no Ollama on
	// this machine". It is reached by finding no binary, not by inferring one
	// from a failed socket.
	ErrTypeNotInstalled
	// ErrTypeCanceled is the caller withdrawing the request. It used to be
	// reported as ErrTypeTimeout, which told the user their machine was slow
	// when in fact they had pressed stop.
	ErrTypeCanceled
)

// Sentinel errors for easy checking.
//
// FINISH.md P0-164. These are CLASS markers for errors.Is, not the strings a
// user reads. `errors.Is(err, ErrNotRunning)` matches on Type (see the Is
// method below), so a classified error carrying an observation-specific
// message still answers the same class question these sentinels were always
// asked. Their own Message fields are only what you get if one is returned
// bare, which no code path does any more.
var (
	ErrNotRunning      = &ClientError{Type: ErrTypeNotRunning, Message: "Ollama is not running"}
	ErrTimeout         = &ClientError{Type: ErrTypeTimeout, Message: "request timed out"}
	ErrModelNotFound   = &ClientError{Type: ErrTypeModelNotFound, Message: "model not found"}
	ErrContextExceeded = &ClientError{Type: ErrTypeContextExceeded, Message: "context window exceeded"}
	ErrNotInstalled    = &ClientError{Type: ErrTypeNotInstalled, Message: "Ollama is not installed"}
	ErrCanceled        = &ClientError{Type: ErrTypeCanceled, Message: "request cancelled by the caller"}
)

// CLIENT CONFIGURATION

// ClientConfig holds configuration options for the Ollama client.
type ClientConfig struct {
	// BaseURL is the Ollama API base URL (default: http://127.0.0.1:11434)
	// Note: Uses explicit IPv4 address instead of localhost to avoid IPv6 resolution issues on Windows
	BaseURL string

	// Timeout for non-streaming requests (default: 30s)
	Timeout time.Duration

	// StreamTimeout for establishing streaming connections (default: 5s)
	StreamTimeout time.Duration

	// DefaultModel to use if none specified (default: "gemma4:26b")
	DefaultModel string

	// MaxRetries for transient failures (default: 3)
	MaxRetries int

	// RetryDelay between retries (default: 1s)
	RetryDelay time.Duration
}

// DefaultConfig returns the default client configuration.
func DefaultConfig() *ClientConfig {
	return &ClientConfig{
		BaseURL:       "http://127.0.0.1:11434",
		Timeout:       30 * time.Second,
		StreamTimeout: 5 * time.Second,
		DefaultModel:  "gemma4:e4b",
		MaxRetries:    3,
		RetryDelay:    1 * time.Second,
	}
}

// CLIENT

// Client handles communication with the Ollama API.
// It provides methods for health checks, model management, and chat operations.
//
// The Client is thread-safe for concurrent use.
//
// Example:
//
//	client := ollama.NewClient()
//	if err := client.EnsureRunning(ctx); err != nil {
//	    log.Fatal("Ollama not available:", err)
//	}
//	resp, err := client.Chat(ctx, "gemma4:e4b", messages)
type Client struct {
	config     *ClientConfig
	httpClient *http.Client
}

// NewClient creates a new Ollama client with default configuration.
func NewClient() *Client {
	return NewClientWithConfig(DefaultConfig())
}

// NewClientWithConfig creates a new Ollama client with custom configuration.
func NewClientWithConfig(config *ClientConfig) *Client {
	if config == nil {
		config = DefaultConfig()
	}

	// Fill in defaults for any zero values
	if config.BaseURL == "" {
		config.BaseURL = "http://127.0.0.1:11434"
	}
	if config.Timeout == 0 {
		config.Timeout = 30 * time.Second
	}
	if config.StreamTimeout == 0 {
		config.StreamTimeout = 5 * time.Second
	}
	if config.DefaultModel == "" {
		config.DefaultModel = "gemma4:e4b"
	}
	if config.MaxRetries == 0 {
		config.MaxRetries = 3
	}
	if config.RetryDelay == 0 {
		config.RetryDelay = 1 * time.Second
	}

	return &Client{
		config: config,
		httpClient: &http.Client{
			Timeout: config.Timeout,
		},
	}
}

// TRANSPORT ERROR CLASSIFICATION

// classifyTransportError turns an *http.Client transport failure into a
// ClientError that names WHAT WAS OBSERVED.
//
// FINISH.md P0-164 -- "Ollama is not running" while Ollama was running.
//
// THE DEFECT
// ----------
// Thirteen call sites in this file shared one shape:
//
//	resp, err := c.httpClient.Do(req)
//	if err != nil {
//	    if errors.Is(err, context.DeadlineExceeded) { return ErrTimeout }
//	    return ErrNotRunning
//	}
//
// so every transport failure that was not a context deadline became the single
// sentence "Ollama is not running". A stall, a refused connection, a DNS
// failure, a TLS handshake failure and a genuine absence were one answer.
//
// It is worse than merely coarse, because the guard does not catch the case it
// was written for. `http.Client.Timeout` -- 30s by default here -- does NOT
// produce an error satisfying `errors.Is(err, context.DeadlineExceeded)`.
// Measured on go1.24.12/windows:
//
//	client.Timeout fired : "context deadline exceeded (Client.Timeout exceeded
//	                        while awaiting headers)"
//	                        errors.Is(err, context.DeadlineExceeded) = FALSE
//	                        net.Error.Timeout()                      = true
//	ctx deadline fired   : "context deadline exceeded"
//	                        errors.Is(err, context.DeadlineExceeded) = TRUE
//	connection refused   : *net.OpError, Op="dial", Timeout() = false
//
// The middle column is the whole bug. The measured report --
//
//	REQUEST_ERROR | tier=Local model=gemma4:12b error=Ollama is not running
//	POST /v1/chat/completions | 502 | 30.027s
//
// is the 30s client timeout expiring on a busy but perfectly healthy Ollama,
// missing the errors.Is guard by one, and falling through to a sentence that
// sent the user off to start a service that was already listening. The 30.027s
// is the receipt: nothing that is not running takes thirty seconds to say so.
//
// THE RULE
// --------
// Only a REFUSED connection is evidence that nothing is listening, and only a
// missing binary is evidence that Ollama is absent. Everything else reports
// the observation and stops there. No branch below infers a cause from a
// symptom; each one names the symptom it saw.
func (c *Client) classifyTransportError(ctx context.Context, err error) *ClientError {
	if err == nil {
		return nil
	}
	endpoint := c.config.BaseURL

	// The caller withdrew. Reported as a timeout until now, which told people
	// their machine was slow when they had pressed stop.
	if errors.Is(err, context.Canceled) || (ctx != nil && ctx.Err() != nil && errors.Is(ctx.Err(), context.Canceled)) {
		return &ClientError{
			Type:    ErrTypeCanceled,
			Message: fmt.Sprintf("the request to Ollama at %s was cancelled before it finished", endpoint),
			Cause:   err,
		}
	}

	// A deadline the CALLER set ran out.
	if errors.Is(err, context.DeadlineExceeded) {
		return &ClientError{
			Type:    ErrTypeTimeout,
			Message: fmt.Sprintf("no response from Ollama at %s before the caller's deadline", endpoint),
			Cause:   err,
		}
	}

	// Reachable but too slow: this is the http.Client.Timeout case that the
	// errors.Is guard above misses. Timeout() is true and no dial error is
	// present, so the failure is a stall, not an absence.
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return &ClientError{
			Type: ErrTypeTimeout,
			Message: fmt.Sprintf(
				"no response from Ollama at %s within %s -- it did not refuse the connection, it did not answer in time",
				endpoint, c.config.Timeout),
			Cause: err,
		}
	}

	// Cannot even resolve the host in the configured URL.
	var dnsErr *net.DNSError
	if errors.As(err, &dnsErr) {
		return &ClientError{
			Type:    ErrTypeConnection,
			Message: fmt.Sprintf("cannot resolve the host in the Ollama URL %s: %s", endpoint, dnsErr.Err),
			Cause:   err,
		}
	}

	// Not reachable. A refused dial is the ONE observation that licenses
	// "nothing is listening", and it is also the only place worth asking the
	// separate question of whether Ollama exists on this machine at all.
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Op == "dial" {
		if path, findErr := findOllamaExecutable(); findErr != nil {
			return &ClientError{
				Type: ErrTypeNotInstalled,
				Message: fmt.Sprintf(
					"nothing is listening at %s, and no ollama binary was found on PATH or in the usual install locations -- Ollama does not appear to be installed",
					endpoint),
				Cause: err,
			}
		} else {
			// FINISH.md P0-445 / P0-194. This ended "start it with: ollama
			// serve", and it is not an obscure branch: agentic_handlers.go
			// streams `"Chat error: " + err.Error()` straight into the SSE a
			// user is watching, so this is one of the most-read sentences in
			// the product, and it was a shell command.
			//
			// RigRun STARTS OLLAMA ITSELF. `setup:start-ollama` is proven --
			// the packaged app already auto-starts the daemon -- and
			// chat.json's `error.offer.startOllama` is the button, wired by
			// chat-error-offers.tsx. So the machine-readable half (ErrType,
			// which the renderer keys the button off) was already doing the
			// work, and the English was competing with it by telling the user
			// to go and do the same job by hand.
			//
			// The path is kept because it states WHICH Ollama was found, which
			// matters on a machine with two.
			return &ClientError{
				Type: ErrTypeNotRunning,
				Message: fmt.Sprintf(
					"nothing is listening at %s (the connection was refused). Ollama is installed at %s but is not running.",
					endpoint, path),
				Cause: err,
			}
		}
	}

	// Reached the host and then something else went wrong -- TLS, a reset
	// mid-flight, a proxy. Whatever it was, it is not "not running", and the
	// only honest thing to print is what the transport said.
	return &ClientError{
		Type:    ErrTypeConnection,
		Message: fmt.Sprintf("the connection to Ollama at %s failed: %s", endpoint, transportDetail(err)),
		Cause:   err,
	}
}

// transportDetail strips the "Get \"http://...\":" prefix net/http wraps every
// transport error in. The URL is already in the message.
func transportDetail(err error) string {
	var urlErr *url.Error
	if errors.As(err, &urlErr) && urlErr.Err != nil {
		return urlErr.Err.Error()
	}
	return err.Error()
}

// HEALTH CHECK

// CheckRunning verifies that Ollama is reachable and running.
func (c *Client) GetBaseURL() string {
	return c.config.BaseURL
}

func (c *Client) CheckRunning(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.config.BaseURL, nil)
	if err != nil {
		return &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return &ClientError{
			Type:    ErrTypeConnection,
			Message: "unexpected status from Ollama: " + resp.Status,
		}
	}

	return nil
}

// StartOllama attempts to start the Ollama server if it's not running.
// Returns nil if Ollama is already running or was successfully started.
// The actual start logic is platform-specific (see start_windows.go and start_unix.go).
func (c *Client) StartOllama(ctx context.Context) error {
	// First check if already running
	if err := c.CheckRunning(ctx); err == nil {
		return nil // Already running
	}

	// Use platform-specific implementation to start Ollama
	// This handles finding the executable, setting proper process attributes,
	// and waiting for Ollama to become ready
	return c.startOllamaProcess(ctx)
}

// EnsureRunning checks if Ollama is running, and starts it if not.
// This is a convenience method that combines CheckRunning and StartOllama.
func (c *Client) EnsureRunning(ctx context.Context) error {
	if err := c.CheckRunning(ctx); err == nil {
		return nil
	}
	return c.StartOllama(ctx)
}

// MODEL OPERATIONS

// ListModels retrieves all available models from Ollama.
func (c *Client) ListModels(ctx context.Context) ([]ModelInfo, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.config.BaseURL+"/api/tags", nil)
	if err != nil {
		return nil, &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, &ClientError{
			Type:    ErrTypeInvalidResponse,
			Message: "failed to list models: " + resp.Status,
		}
	}

	var result ListModelsResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to decode response", Cause: err}
	}

	return result.Models, nil
}

// GetModel retrieves information about a specific model.
func (c *Client) GetModel(ctx context.Context, name string) (*ShowModelResponse, error) {
	reqBody := ShowModelRequest{Name: name}
	body, err := json.Marshal(reqBody)
	if err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/show", bytes.NewReader(body))
	if err != nil {
		return nil, &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrModelNotFound
	}

	if resp.StatusCode != http.StatusOK {
		return nil, &ClientError{
			Type:    ErrTypeInvalidResponse,
			Message: "failed to get model: " + resp.Status,
		}
	}

	var result ShowModelResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to decode response", Cause: err}
	}

	return &result, nil
}

// PullModel downloads a model from the Ollama registry.
// The callback is called for each progress update during the download.
// This uses Ollama's POST /api/pull endpoint with streaming.
func (c *Client) PullModel(ctx context.Context, name string, callback func(PullProgress)) error {
	reqBody := PullRequest{Name: name, Stream: true}
	body, err := json.Marshal(reqBody)
	if err != nil {
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	// Use a client without timeout for pull (downloads can take minutes)
	pullClient := &http.Client{}

	// P0-170, same defect as the streaming paths and found in the same sweep:
	// "downloads can take minutes" is a reason not to set a TOTAL timeout, and
	// it was taken as a reason to set no bound at all. A pull against a
	// registry that accepts the connection and then stops talking hung here
	// until the caller's deadline. Bounded by silence instead of by duration,
	// so a genuinely long download is never cut off.
	ctx, guard := NewPullStallGuard(ctx)
	defer guard.Stop()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/pull", bytes.NewReader(body))
	if err != nil {
		return &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := pullClient.Do(req)
	if err != nil {
		if stalled := guard.Err(c.config.BaseURL); stalled != nil {
			return stalled
		}
		return c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		var ollamaErr OllamaError
		if err := json.NewDecoder(resp.Body).Decode(&ollamaErr); err == nil && ollamaErr.Error != "" {
			return &ClientError{Type: ErrTypeInvalidResponse, Message: ollamaErr.Error}
		}
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "pull request failed: " + resp.Status}
	}

	// Stream progress updates
	// P0-2700: the success marker is a fact about the stream, not about
	// whether it ended.
	sawSuccess := false
	decoder := json.NewDecoder(guard.Wrap(resp.Body))
	for {
		select {
		case <-ctx.Done():
			if stalled := guard.Err(c.config.BaseURL); stalled != nil {
				return stalled
			}
			return ctx.Err()
		default:
		}

		var progress PullProgress
		if err := decoder.Decode(&progress); err != nil {
			if err == io.EOF {
				// FINISH.md P0-2700. A DOWNLOAD IS NOT COMPLETE BECAUSE THE
				// STREAM ENDED.
				//
				// This was a bare `return nil`. Driven at HEAD against a name
				// that does not exist, Ollama answers 200 and streams
				// "pulling manifest", then an EMPTY status, then EOF -- no
				// success marker anywhere -- and RigRun reported success while
				// `ollama list` still held four models, none of them that one.
				if !sawSuccess {
					return &ClientError{
						Type:    ErrTypeInvalidResponse,
						Message: "the engine closed the download stream for " + name + " without reporting success, and the model is not installed",
					}
				}
				return nil
			}
			if stalled := guard.Err(c.config.BaseURL); stalled != nil {
				return stalled
			}
			return &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to decode progress", Cause: err}
		}

		// P0-2700. The engine's own failure line, carried through rather than
		// dropped. It arrives on a 200 with no status, so nothing above this
		// point can see it.
		if progress.Error != "" {
			return &ClientError{Type: ErrTypeInvalidResponse, Message: progress.Error}
		}

		if callback != nil {
			callback(progress)
		}

		if progress.Status == "success" {
			sawSuccess = true
			return nil
		}
	}
}

// DeleteModel removes a model from the local Ollama storage.
// This uses Ollama's DELETE /api/delete endpoint.
func (c *Client) DeleteModel(ctx context.Context, name string) error {
	reqBody := DeleteRequest{Name: name}
	body, err := json.Marshal(reqBody)
	if err != nil {
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, c.config.BaseURL+"/api/delete", bytes.NewReader(body))
	if err != nil {
		return &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return ErrModelNotFound
	}

	if resp.StatusCode != http.StatusOK {
		var ollamaErr OllamaError
		if err := json.NewDecoder(resp.Body).Decode(&ollamaErr); err == nil && ollamaErr.Error != "" {
			return &ClientError{Type: ErrTypeInvalidResponse, Message: ollamaErr.Error}
		}
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "delete request failed: " + resp.Status}
	}

	return nil
}

// ListRunningModels returns models currently loaded in Ollama memory.
// This uses Ollama's GET /api/ps endpoint.
func (c *Client) ListRunningModels(ctx context.Context) ([]RunningModel, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.config.BaseURL+"/api/ps", nil)
	if err != nil {
		return nil, &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to list running models: " + resp.Status}
	}

	var result RunningModelsResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to decode response", Cause: err}
	}

	return result.Models, nil
}

// IsModelLoaded checks if a specific model is currently loaded in VRAM.
// Used by speculative streaming to decide if a fast fallback model is needed.
func (c *Client) IsModelLoaded(ctx context.Context, modelName string) (bool, error) {
	models, err := c.ListRunningModels(ctx)
	if err != nil {
		return false, err
	}
	lower := strings.ToLower(modelName)
	for _, m := range models {
		if strings.ToLower(m.Name) == lower || strings.ToLower(m.Model) == lower {
			return true, nil
		}
		// Handle tag-less match: "gemma4:e4b" matches "gemma4:e4b" but also
		// "gemma4:e4b" matches request for just "gemma4" (partial match).
		if strings.HasPrefix(strings.ToLower(m.Name), lower) || strings.HasPrefix(strings.ToLower(m.Model), lower) {
			return true, nil
		}
	}
	return false, nil
}

// FindFastestLoadedModel returns the name of the smallest model currently
// loaded in VRAM. Used for auto-speculative streaming when no explicit
// speculative model is set. Returns empty string if nothing is loaded.
func (c *Client) FindFastestLoadedModel(ctx context.Context) string {
	models, err := c.ListRunningModels(ctx)
	if err != nil || len(models) == 0 {
		return ""
	}
	// Find model with smallest size (proxy for fastest inference)
	smallest := models[0]
	for _, m := range models[1:] {
		if m.Size < smallest.Size {
			smallest = m
		}
	}
	return smallest.Name
}

// UnloadModel forces a model out of VRAM by sending a generate request with keep_alive=0.
// This is used by the Elite model pool to free VRAM for other models.
func (c *Client) UnloadModel(ctx context.Context, model string) error {
	reqBody := GenerateRequest{
		Model:     model,
		Prompt:    "",
		Stream:    false,
		KeepAlive: "0",
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/generate", bytes.NewReader(body))
	if err != nil {
		return &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return &ClientError{Type: ErrTypeConnection, Message: "failed to unload model", Cause: err}
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "unload request failed: " + resp.Status}
	}

	return nil
}

// CreateModel registers a new model with Ollama using a Modelfile.
// Used by the Elite training pipeline to register fine-tuned models.
func (c *Client) CreateModel(ctx context.Context, name, modelfile string) error {
	reqBody := CreateModelRequest{
		Name:      name,
		Modelfile: modelfile,
		Stream:    false,
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/create", bytes.NewReader(body))
	if err != nil {
		return &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return &ClientError{Type: ErrTypeConnection, Message: "failed to create model", Cause: err}
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		var ollamaErr OllamaError
		if err := json.NewDecoder(resp.Body).Decode(&ollamaErr); err == nil && ollamaErr.Error != "" {
			return &ClientError{Type: ErrTypeInvalidResponse, Message: "create model failed: " + ollamaErr.Error}
		}
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "create model failed: " + resp.Status}
	}

	return nil
}

// GENERATE OPERATIONS

// Generate sends a single-prompt generate request and returns the complete response (non-streaming).
func (c *Client) Generate(ctx context.Context, req GenerateRequest) (*GenerateResponse, error) {
	if req.Model == "" {
		req.Model = c.config.DefaultModel
	}
	req.Stream = false

	body, err := json.Marshal(req)
	if err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/generate", bytes.NewReader(body))
	if err != nil {
		return nil, &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, &ClientError{Type: ErrTypeConnection, Message: "generate request failed", Cause: err}
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		var ollamaErr OllamaError
		if err := json.NewDecoder(resp.Body).Decode(&ollamaErr); err == nil && ollamaErr.Error != "" {
			return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "generate failed: " + ollamaErr.Error}
		}
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "generate failed: " + resp.Status}
	}

	var result GenerateResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to decode response", Cause: err}
	}

	return &result, nil
}

// CHAT OPERATIONS

// Chat sends a chat request and returns the complete response (non-streaming).
// Retries transient connection failures up to MaxRetries times with RetryDelay between attempts.
func (c *Client) Chat(ctx context.Context, model string, messages []Message) (*ChatResponse, error) {
	if model == "" {
		model = c.config.DefaultModel
	}

	reqBody := ChatRequest{
		Model:    model,
		Messages: messages,
		Stream:   false,
	}

	// P0-1580: this asked for thinking and then threw it away, and on a 12B
	// model that was the whole defect behind Code Mode's "backend returned an
	// empty completion".
	//
	// MEASURED 2026-09-19, owner's box (Radeon RX 9070 XT 16 GB / Ryzen 9
	// 9950X, Ollama 0.34), real planner prompt (437 prompt tokens) through the
	// real plan.Generator, three runs each:
	//
	//	gemma4:12b  think:true   3,659 generated tokens EVERY run, done_reason
	//	                         =length, ~12,500 chars of thinking, content
	//	                         EMPTY. 3/3 failed. 72.5 s / 73.2 s / 280.5 s.
	//	gemma4:12b  think:false    240-255 tokens, content parsed, 2/2 plans.
	//	gemma4:26b  think:true   2,506 tokens, 148.3 s, plan produced.
	//	gemma4:26b  think:false    227-232 tokens, 10.1 s / 11.3 s, 2/2 plans.
	//	gemma4:e4b  think:true     470-655 tokens, 5.0-9.6 s, 5/5 plans.
	//	gemma4:e4b  think:false    (hard task) 863-1,391 tokens vs 1,540-2,321.
	//
	// 3,659 is not a coincidence: Ollama's default context is 4,096 and the
	// prompt is 437, so the thinking consumed every token the model had and
	// the answer never started. That is a DETERMINISTIC failure, not a slow
	// machine, and no timeout value fixes it. Setting format:"json" does not
	// fix it either (2 of 3 runs still empty) -- the thinking is emitted
	// before the format constraint can apply.
	//
	// Leaving Think unset is NOT the same as off: Ollama 0.34 defaults
	// gemma4 to thinking ON, which is how the same 3,659-token wall reappears
	// on a request that never mentions thinking. So this is explicit.
	//
	// The guard stays on IsThinkingCapableModel because Ollama rejects `think`
	// outright for models that do not support it. Same guard, opposite value.
	//
	// Why here and not at one caller: NO production caller of this method
	// reads ChatResponse.Message.Thinking. Every reader of that field is on
	// the streaming path (stream.go:153, stream_optimized.go:151), which builds
	// its own request and is untouched. Adding a per-caller opt-out would build
	// a second front door one caller at a time; the primitive was making a
	// policy decision none of its callers wanted, so the policy is removed.
	//
	// AND THIS HOUSE ALREADY KNEW. ChatStream and ChatStreamWithOptions have
	// sent think:false all along, with a comment that reads "without this,
	// Gemma 4 spontaneously enters thinking mode and can spend 3+ minutes
	// reasoning on trivial queries" -- the same three minutes Code Mode's
	// users were spending. The fix existed on two of this client's four chat
	// doors and not on the other two. This is not a new policy; it is the
	// one already here, finished.
	//
	// The claim this replaces -- "with think:false, Gemma 4 dumps raw reasoning
	// into the content field" -- was tested rather than assumed: two free-form
	// prompts against gemma4:12b with think:false produced clean on-topic
	// answers and ZERO `<think>` tags in content (0/2). If it ever recurs,
	// stripThinkTags (stream.go) is this package's existing handler for it.
	if IsThinkingCapableModel(model) {
		thinkFalse := false
		reqBody.Think = &thinkFalse
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	var lastErr error
	maxAttempts := c.config.MaxRetries // MaxRetries = total attempts (default 3)
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-time.After(c.config.RetryDelay):
			}
		}

		result, err := c.doChatRequest(ctx, body)
		if err == nil {
			return result, nil
		}
		lastErr = err

		// Only retry on transient connection errors, not on model-not-found or context errors
		var clientErr *ClientError
		if errors.As(err, &clientErr) {
			// P0-164: ErrTypeNotInstalled and ErrTypeCanceled join the
			// non-retryable set. Retrying a missing binary twice more only
			// spends the user's time to reach the same conclusion, and
			// retrying after the caller withdrew is work nobody asked for.
			switch clientErr.Type {
			case ErrTypeModelNotFound, ErrTypeContextExceeded, ErrTypeInvalidResponse,
				ErrTypeNotInstalled, ErrTypeCanceled:
				return nil, err // Non-retryable
			}
		}
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			return nil, err // Non-retryable
		}
	}

	return nil, lastErr
}

// doChatRequest performs a single non-streaming chat request.
func (c *Client) doChatRequest(ctx context.Context, body []byte) (*ChatResponse, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/chat", bytes.NewReader(body))
	if err != nil {
		return nil, &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrModelNotFound
	}

	if resp.StatusCode != http.StatusOK {
		// Try to read error message
		var ollamaErr OllamaError
		if err := json.NewDecoder(resp.Body).Decode(&ollamaErr); err == nil && ollamaErr.Error != "" {
			return nil, &ClientError{
				Type:    ErrTypeInvalidResponse,
				Message: ollamaErr.Error,
			}
		}
		return nil, &ClientError{
			Type:    ErrTypeInvalidResponse,
			Message: "chat request failed: " + resp.Status,
		}
	}

	var result ChatResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to decode response", Cause: err}
	}

	return &result, nil
}

// ChatWithOptions sends a chat request with custom options.
func (c *Client) ChatWithOptions(ctx context.Context, model string, messages []Message, opts *Options) (*ChatResponse, error) {
	if model == "" {
		model = c.config.DefaultModel
	}

	reqBody := ChatRequest{
		Model:    model,
		Messages: messages,
		Stream:   false,
		Options:  opts,
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/chat", bytes.NewReader(body))
	if err != nil {
		return nil, &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrModelNotFound
	}

	if resp.StatusCode != http.StatusOK {
		var ollamaErr OllamaError
		if err := json.NewDecoder(resp.Body).Decode(&ollamaErr); err == nil && ollamaErr.Error != "" {
			return nil, &ClientError{
				Type:    ErrTypeInvalidResponse,
				Message: ollamaErr.Error,
			}
		}
		return nil, &ClientError{
			Type:    ErrTypeInvalidResponse,
			Message: "chat request failed: " + resp.Status,
		}
	}

	var result ChatResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to decode response", Cause: err}
	}

	return &result, nil
}

// ChatWithFormat sends a chat request with custom options and a response format constraint.
// Used by the LLM classifier to force JSON output from the model.
func (c *Client) ChatWithFormat(ctx context.Context, model string, messages []Message, opts *Options, format string) (*ChatResponse, error) {
	if model == "" {
		model = c.config.DefaultModel
	}

	reqBody := ChatRequest{
		Model:    model,
		Messages: messages,
		Stream:   false,
		Options:  opts,
		Format:   format,
	}

	// P0-1580: same rule as Chat, and this method needs it more, not less.
	//
	// A format constraint is an explicit statement that the output is machine
	// -parsed, so thinking tokens here are pure cost with no reader. Measured
	// on gemma4:12b with format:"json" and Think left UNSET (exactly what this
	// method used to send): 2 of 3 runs returned 3,659 generated tokens,
	// done_reason=length and an EMPTY content field, because Ollama 0.34
	// defaults gemma4 to thinking and the format constraint does not apply
	// until the answer starts. Unset is not off.
	//
	// Callers are the router's per-request LLM classifier (llm_classify.go,
	// which runs under a short classification deadline) and the research
	// pipeline's structured sections -- the same failure P0-238 filed as
	// "the token budget is spent on thinking and the structured output never
	// lands".
	//
	// ChatWithOptions is deliberately NOT changed: it is the human-facing
	// non-streaming answer path (server.go executeLocalRequest, with
	// NumCtx=8192), so thinking there is an answer-quality decision rather
	// than a plumbing defect, and it is not this lane's to make.
	if IsThinkingCapableModel(model) {
		thinkFalse := false
		reqBody.Think = &thinkFalse
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/chat", bytes.NewReader(body))
	if err != nil {
		return nil, &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrModelNotFound
	}

	if resp.StatusCode != http.StatusOK {
		var ollamaErr OllamaError
		if err := json.NewDecoder(resp.Body).Decode(&ollamaErr); err == nil && ollamaErr.Error != "" {
			return nil, &ClientError{
				Type:    ErrTypeInvalidResponse,
				Message: ollamaErr.Error,
			}
		}
		return nil, &ClientError{
			Type:    ErrTypeInvalidResponse,
			Message: "chat request failed: " + resp.Status,
		}
	}

	var result ChatResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to decode response", Cause: err}
	}

	return &result, nil
}

// STREAMING CHAT

// StreamCallback is called for each chunk received during streaming.
type StreamCallback func(chunk StreamChunk)

// ChatStream sends a streaming chat request and calls the callback for each chunk.
// The callback is called synchronously in the order chunks are received.
// Returns when streaming is complete or an error occurs.
func (c *Client) ChatStream(ctx context.Context, model string, messages []Message, callback StreamCallback) error {
	if model == "" {
		model = c.config.DefaultModel
	}

	reqBody := ChatRequest{
		Model:    model,
		Messages: messages,
		Stream:   true,
	}

	// For thinking-capable models (Gemma 4, DeepSeek-R1), explicitly disable thinking
	// when using the non-thinking path. Without this, Gemma 4 spontaneously enters
	// thinking mode and can spend 3+ minutes reasoning on trivial queries.
	if IsThinkingCapableModel(model) {
		thinkFalse := false
		reqBody.Think = &thinkFalse
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	// Use a client without timeout for streaming (we handle timeout via context)
	// SECURITY: TLS not required - Ollama runs locally on localhost (127.0.0.1) over HTTP
	// TLS configuration would not apply to this local HTTP connection
	streamClient := &http.Client{}

	// P0-170. The line above used to be the whole of this stream's timeout
	// story, and `&http.Client{}` has none: a hung model server held the
	// request open until the CALLER's deadline, which is 30 minutes. The guard
	// gives it two finite budgets — one for "nothing has arrived yet", which
	// has to be generous because a model may be loading, and a tighter one for
	// "it was streaming and stopped". See stream_budget.go for the numbers and
	// the argument.
	ctx, guard := NewStreamStallGuard(ctx)
	defer guard.Stop()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/chat", bytes.NewReader(body))
	if err != nil {
		return &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := streamClient.Do(req)
	if err != nil {
		// The guard fires by CANCELLING ctx, and a cancelled context reads as
		// "the user pressed stop" to classifyTransportError. Ask the guard
		// first so a stall is reported as a stall.
		if stalled := guard.Err(c.config.BaseURL); stalled != nil {
			return stalled
		}
		return c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return ErrModelNotFound
	}

	if resp.StatusCode != http.StatusOK {
		var ollamaErr OllamaError
		if err := json.NewDecoder(resp.Body).Decode(&ollamaErr); err == nil && ollamaErr.Error != "" {
			return &ClientError{
				Type:    ErrTypeInvalidResponse,
				Message: ollamaErr.Error,
			}
		}
		return &ClientError{
			Type:    ErrTypeInvalidResponse,
			Message: "stream request failed: " + resp.Status,
		}
	}

	// Create stream reader and process
	reader := NewStreamReader(guard.Wrap(resp.Body))
	if err := reader.Process(ctx, callback); err != nil {
		if stalled := guard.Err(c.config.BaseURL); stalled != nil {
			return stalled
		}
		return err
	}
	return nil
}

// ChatStreamWithOptions sends a streaming chat request with custom options and calls the callback for each chunk.
// This is useful for setting parameters like NumPredict (max tokens) or Temperature.
func (c *Client) ChatStreamWithOptions(ctx context.Context, model string, messages []Message, opts *Options, callback StreamCallback) error {
	if model == "" {
		model = c.config.DefaultModel
	}

	reqBody := ChatRequest{
		Model:    model,
		Messages: messages,
		Stream:   true,
		Options:  opts,
	}

	// Explicitly disable thinking for thinking-capable models on non-thinking path
	if IsThinkingCapableModel(model) {
		thinkFalse := false
		reqBody.Think = &thinkFalse
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	// Use a client without timeout for streaming (we handle timeout via context)
	streamClient := &http.Client{}

	// P0-170. The line above used to be the whole of this stream's timeout
	// story, and `&http.Client{}` has none: a hung model server held the
	// request open until the CALLER's deadline, which is 30 minutes. The guard
	// gives it two finite budgets — one for "nothing has arrived yet", which
	// has to be generous because a model may be loading, and a tighter one for
	// "it was streaming and stopped". See stream_budget.go for the numbers and
	// the argument.
	ctx, guard := NewStreamStallGuard(ctx)
	defer guard.Stop()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/chat", bytes.NewReader(body))
	if err != nil {
		return &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := streamClient.Do(req)
	if err != nil {
		// The guard fires by CANCELLING ctx, and a cancelled context reads as
		// "the user pressed stop" to classifyTransportError. Ask the guard
		// first so a stall is reported as a stall.
		if stalled := guard.Err(c.config.BaseURL); stalled != nil {
			return stalled
		}
		return c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return ErrModelNotFound
	}

	if resp.StatusCode != http.StatusOK {
		var ollamaErr OllamaError
		if err := json.NewDecoder(resp.Body).Decode(&ollamaErr); err == nil && ollamaErr.Error != "" {
			return &ClientError{
				Type:    ErrTypeInvalidResponse,
				Message: ollamaErr.Error,
			}
		}
		return &ClientError{
			Type:    ErrTypeInvalidResponse,
			Message: "stream request failed: " + resp.Status,
		}
	}

	reader := NewStreamReader(guard.Wrap(resp.Body))
	if err := reader.Process(ctx, callback); err != nil {
		if stalled := guard.Err(c.config.BaseURL); stalled != nil {
			return stalled
		}
		return err
	}
	return nil
}

// ChatStreamWithThinking sends a streaming chat request with native thinking enabled.
// Models that support thinking (deepseek-r1, gemma4, qwq, etc.) will return separate
// thinking and content fields in each chunk. The callback receives chunks with
// Thinking set during the reasoning phase and Content set during the answer phase.
func (c *Client) ChatStreamWithThinking(ctx context.Context, model string, messages []Message, opts *Options, callback StreamCallback) error {
	if model == "" {
		model = c.config.DefaultModel
	}

	thinkTrue := true
	reqBody := ChatRequest{
		Model:    model,
		Messages: messages,
		Stream:   true,
		Options:  opts,
		Think:    &thinkTrue,
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	streamClient := &http.Client{}

	// P0-170. The line above used to be the whole of this stream's timeout
	// story, and `&http.Client{}` has none: a hung model server held the
	// request open until the CALLER's deadline, which is 30 minutes. The guard
	// gives it two finite budgets — one for "nothing has arrived yet", which
	// has to be generous because a model may be loading, and a tighter one for
	// "it was streaming and stopped". See stream_budget.go for the numbers and
	// the argument.
	ctx, guard := NewStreamStallGuard(ctx)
	defer guard.Stop()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/chat", bytes.NewReader(body))
	if err != nil {
		return &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := streamClient.Do(req)
	if err != nil {
		// The guard fires by CANCELLING ctx, and a cancelled context reads as
		// "the user pressed stop" to classifyTransportError. Ask the guard
		// first so a stall is reported as a stall.
		if stalled := guard.Err(c.config.BaseURL); stalled != nil {
			return stalled
		}
		return c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return ErrModelNotFound
	}

	if resp.StatusCode != http.StatusOK {
		var ollamaErr OllamaError
		if err := json.NewDecoder(resp.Body).Decode(&ollamaErr); err == nil && ollamaErr.Error != "" {
			return &ClientError{
				Type:    ErrTypeInvalidResponse,
				Message: ollamaErr.Error,
			}
		}
		return &ClientError{
			Type:    ErrTypeInvalidResponse,
			Message: "stream request failed: " + resp.Status,
		}
	}

	reader := NewStreamReader(guard.Wrap(resp.Body))
	if err := reader.Process(ctx, callback); err != nil {
		if stalled := guard.Err(c.config.BaseURL); stalled != nil {
			return stalled
		}
		return err
	}
	return nil
}

// ChatStreamChan sends a streaming chat request and returns a channel of chunks.
// The channel is closed when streaming is complete or an error occurs.
// Errors are delivered as chunks with the Error field set.
func (c *Client) ChatStreamChan(ctx context.Context, model string, messages []Message) <-chan StreamChunk {
	ch := make(chan StreamChunk)

	go func() {
		defer close(ch)

		err := c.ChatStream(ctx, model, messages, func(chunk StreamChunk) {
			select {
			case ch <- chunk:
			case <-ctx.Done():
				return
			}
		})

		if err != nil {
			select {
			case ch <- StreamChunk{Error: err, Done: true}:
			case <-ctx.Done():
			}
		}
	}()

	return ch
}

// ChatStreamWithTools sends a streaming chat request with tool definitions.
// The callback is called for each chunk received, including tool calls.
func (c *Client) ChatStreamWithTools(ctx context.Context, model string, messages []Message, tools []Tool, callback StreamCallback) error {
	if model == "" {
		model = c.config.DefaultModel
	}

	reqBody := ChatRequest{
		Model:    model,
		Messages: messages,
		Stream:   true,
		Tools:    tools,
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	// Use a client without timeout for streaming (we handle timeout via context)
	// SECURITY: TLS not required - Ollama runs locally on localhost (127.0.0.1) over HTTP
	// TLS configuration would not apply to this local HTTP connection
	streamClient := &http.Client{}

	// P0-170. The line above used to be the whole of this stream's timeout
	// story, and `&http.Client{}` has none: a hung model server held the
	// request open until the CALLER's deadline, which is 30 minutes. The guard
	// gives it two finite budgets — one for "nothing has arrived yet", which
	// has to be generous because a model may be loading, and a tighter one for
	// "it was streaming and stopped". See stream_budget.go for the numbers and
	// the argument.
	ctx, guard := NewStreamStallGuard(ctx)
	defer guard.Stop()

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/chat", bytes.NewReader(body))
	if err != nil {
		return &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := streamClient.Do(req)
	if err != nil {
		// The guard fires by CANCELLING ctx, and a cancelled context reads as
		// "the user pressed stop" to classifyTransportError. Ask the guard
		// first so a stall is reported as a stall.
		if stalled := guard.Err(c.config.BaseURL); stalled != nil {
			return stalled
		}
		return c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return ErrModelNotFound
	}

	if resp.StatusCode != http.StatusOK {
		var ollamaErr OllamaError
		if err := json.NewDecoder(resp.Body).Decode(&ollamaErr); err == nil && ollamaErr.Error != "" {
			return &ClientError{
				Type:    ErrTypeInvalidResponse,
				Message: ollamaErr.Error,
			}
		}
		return &ClientError{
			Type:    ErrTypeInvalidResponse,
			Message: "stream request failed: " + resp.Status,
		}
	}

	// Create stream reader and process
	reader := NewStreamReader(guard.Wrap(resp.Body))
	if err := reader.Process(ctx, callback); err != nil {
		if stalled := guard.Err(c.config.BaseURL); stalled != nil {
			return stalled
		}
		return err
	}
	return nil
}

// EMBEDDINGS

// GenerateEmbedding creates an embedding vector for the given text.
func (c *Client) GenerateEmbedding(ctx context.Context, model string, text string) ([]float64, error) {
	if model == "" {
		model = c.config.DefaultModel
	}

	reqBody := EmbeddingRequest{
		Model:  model,
		Prompt: text,
	}

	body, err := json.Marshal(reqBody)
	if err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to marshal request", Cause: err}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.config.BaseURL+"/api/embeddings", bytes.NewReader(body))
	if err != nil {
		return nil, &ClientError{Type: ErrTypeConnection, Message: "failed to create request", Cause: err}
	}
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, c.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrModelNotFound
	}

	if resp.StatusCode != http.StatusOK {
		return nil, &ClientError{
			Type:    ErrTypeInvalidResponse,
			Message: "embedding request failed: " + resp.Status,
		}
	}

	var result EmbeddingResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, &ClientError{Type: ErrTypeInvalidResponse, Message: "failed to decode response", Cause: err}
	}

	return result.Embedding, nil
}

// UTILITY METHODS

// GetConfig returns the client configuration.
func (c *Client) GetConfig() *ClientConfig {
	return c.config
}

// SetModel updates the default model.
func (c *Client) SetModel(model string) {
	c.config.DefaultModel = model
}

// GetModel returns the current default model.
func (c *Client) GetDefaultModel() string {
	return c.config.DefaultModel
}

// ModelExists checks if a model is available locally.
// Returns true if the model exists, false otherwise.
func (c *Client) ModelExists(ctx context.Context, model string) bool {
	_, err := c.GetModel(ctx, model)
	return err == nil
}

// IsModelNotFound checks if an error is a model not found error.
func IsModelNotFound(err error) bool {
	var clientErr *ClientError
	if errors.As(err, &clientErr) {
		return clientErr.Type == ErrTypeModelNotFound
	}
	return errors.Is(err, ErrModelNotFound)
}

// IsNotRunning checks if an error indicates Ollama is not running.
func IsNotRunning(err error) bool {
	var clientErr *ClientError
	if errors.As(err, &clientErr) {
		return clientErr.Type == ErrTypeNotRunning
	}
	return errors.Is(err, ErrNotRunning)
}

// IsNotInstalled reports whether the error means no ollama binary was found on
// this machine. P0-164: distinct from IsNotRunning, which means a binary exists
// and nothing is listening. Telling someone to run `ollama serve` when there is
// no ollama to run is the confident-wrong-answer this split exists to prevent.
func IsNotInstalled(err error) bool {
	var clientErr *ClientError
	if errors.As(err, &clientErr) {
		return clientErr.Type == ErrTypeNotInstalled
	}
	return errors.Is(err, ErrNotInstalled)
}

// IsCanceled reports whether the caller withdrew the request. P0-164: this used
// to be indistinguishable from a timeout.
func IsCanceled(err error) bool {
	var clientErr *ClientError
	if errors.As(err, &clientErr) {
		return clientErr.Type == ErrTypeCanceled
	}
	return errors.Is(err, ErrCanceled)
}

// IsTimeout checks if an error is a timeout error.
func IsTimeout(err error) bool {
	var clientErr *ClientError
	if errors.As(err, &clientErr) {
		return clientErr.Type == ErrTypeTimeout
	}
	return errors.Is(err, ErrTimeout)
}

// Helper to drain response body
func drainAndClose(r io.ReadCloser) {
	io.Copy(io.Discard, r)
	r.Close()
}
