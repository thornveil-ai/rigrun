// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package discovery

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

	"github.com/thornveil-ai/rigrun/internal/security"
)

// Probe parameters, fixed by the design. They are constants rather than options
// because every one of them was learned from a model that looked dead and was
// not.
const (
	// ProbePrompt is short, deterministic and cheap.
	ProbePrompt = "Reply with exactly one word: PONG"
	// ProbeMaxTokens is the floor, not a suggestion. Below roughly this a
	// thinking model spends the entire budget reasoning and returns an empty
	// content field. At 16 tokens two healthy 27B models on the reference box
	// looked broken.
	ProbeMaxTokens = 256
	// ProbeTimeout is per model. muse-glimmer answered in 0.9s warm; a cold
	// load is much slower, and a probe that gives up early invents a failure.
	ProbeTimeout = 45 * time.Second
	// modelsTimeout bounds GET /v1/models. Listing is cheap; if it cannot
	// answer in this long it is not a serving endpoint.
	modelsTimeout = 10 * time.Second
	// dialTimeout bounds the TCP connect used to measure reachability.
	dialTimeout = 3 * time.Second
	// reasonSnippetMax caps how much of an error body is quoted back.
	reasonSnippetMax = 200
)

// Prober performs round-trips. The zero value is usable and uses the defaults.
type Prober struct {
	// Client is used for both /v1/models and /v1/chat/completions. Its own
	// timeout is left alone; per-request deadlines come from the context.
	Client *http.Client
	// DialContext measures TCP reachability. Nil means a default dialer with
	// dialTimeout. It is a function rather than a *net.Dialer so a test can
	// answer for an address without a packet leaving the machine.
	DialContext func(ctx context.Context, network, address string) (net.Conn, error)
	// now is injectable for tests. Nil means time.Now.
	now func() time.Time
}

func (p *Prober) client() *http.Client {
	if p.Client != nil {
		return p.Client
	}
	return defaultClient
}

func (p *Prober) dial(ctx context.Context, network, address string) (net.Conn, error) {
	if p.DialContext != nil {
		return p.DialContext(ctx, network, address)
	}
	return (&net.Dialer{Timeout: dialTimeout}).DialContext(ctx, network, address)
}

func (p *Prober) clock() time.Time {
	if p.now != nil {
		return p.now()
	}
	return time.Now()
}

var defaultClient = &http.Client{
	// P0-229/P0-230: the boundary check is composed above this transport, with
	// the prober labelled as an UNBOUNDED caller. Probing answers "what is at
	// this address", so it cannot be restricted to addresses already on an
	// allow-list; only an explicit blocklist entry applies to it, and that
	// asymmetry is written down in internal/security/egress_caller.go rather
	// than being the accidental consequence of this client setting Transport.
	// Inert until enforcement is switched on.
	Transport: security.EgressTransport(security.EgressCallerDiscovery, &http.Transport{
		DialContext:         (&net.Dialer{Timeout: dialTimeout}).DialContext,
		TLSHandshakeTimeout: 10 * time.Second,
		MaxIdleConnsPerHost: 4,
	}),
}

// Probe proves what one endpoint can do.
//
// It does three things in order and reports whichever it got to:
//
//  1. Connect. A closed port is Refused with the dial error -- never an empty
//     success, and never a guess about what might be there.
//  2. GET /v1/models. A non-200, or a body that is not a model list, is
//     ReachableNotServing with what came back. Something is listening; it is
//     not an inference endpoint. The reference box's control web UI lands here.
//  3. For every distinct advertised id, POST /v1/chat/completions and demand
//     text. Ids that produce it go in Serving.Models. Ids that do not go in
//     Serving.AdvertisedButDead with the reason, and are never offered.
//
// endpoint may be a bare host:port or a full URL; a missing scheme is read as
// http, which is what every local serving stack speaks.
func (p *Prober) Probe(ctx context.Context, endpoint string, source Source, peer *string) ProbeResult {
	base, hostPort, err := normalizeEndpoint(endpoint)
	res := ProbeResult{
		Endpoint: base,
		Source:   source,
		Peer:     peer,
		ProbedAt: p.clock().UTC().Truncate(time.Second),
	}
	if err != nil {
		res.Endpoint = endpoint
		res.Refused = &Reason{Reason: err.Error()}
		return res
	}

	// 1. Reachability, timed. This is what LatencyMS means: the network, not
	// the model.
	dialStart := time.Now()
	conn, dialErr := p.dial(ctx, "tcp", hostPort)
	res.LatencyMS = time.Since(dialStart).Milliseconds()
	if dialErr != nil {
		res.LatencyMS = 0
		res.Refused = &Reason{Reason: dialFailureReason(dialErr)}
		return res
	}
	_ = conn.Close()

	// 2. The claim.
	ids, dupes, listErr := p.listModels(ctx, base)
	if listErr != nil {
		res.ReachableNotServing = &Reason{Reason: listErr.Error()}
		return res
	}
	if len(ids) == 0 {
		res.ReachableNotServing = &Reason{
			Reason: "GET /v1/models returned 200 with no model ids",
		}
		return res
	}

	// 3. The proof.
	serving := &Serving{
		Models:            []ModelProbe{},
		AdvertisedButDead: []DeadModel{},
		DuplicateIDs:      dupes,
	}
	for _, id := range ids {
		mp, probeErr := p.probeModel(ctx, base, id)
		if probeErr != nil {
			// A cancelled or timed-out probe measured NOTHING about this model.
			// errors.Is rather than a string match on "context canceled": the
			// transport wraps it differently depending on how far the request
			// got, and a substring test would classify some of them and not
			// others -- which is worse than classifying none, because the ones it
			// missed would look like real failures.
			unchecked := errors.Is(probeErr, context.Canceled) ||
				errors.Is(probeErr, context.DeadlineExceeded)
			serving.AdvertisedButDead = append(serving.AdvertisedButDead, DeadModel{
				ID:        id,
				Reason:    probeErr.Error(),
				Unchecked: unchecked,
			})
			continue
		}
		serving.Models = append(serving.Models, mp)
	}
	res.Serving = serving
	return res
}

// Probe is the package-level shorthand for a default Prober.
func Probe(ctx context.Context, endpoint string, source Source, peer *string) ProbeResult {
	var p Prober
	return p.Probe(ctx, endpoint, source, peer)
}

type modelsEnvelope struct {
	Data []struct {
		ID string `json:"id"`
	} `json:"data"`
}

// listModels returns distinct advertised ids in first-seen order, plus the ids
// that appeared more than once.
//
// Duplicates are returned, not dropped in silence. /v1/models on the reference
// proxy listed llama4-maverick twice; a list that quietly collapses it hides a
// defect in someone's stack and leaves them wondering why the count is wrong.
func (p *Prober) listModels(ctx context.Context, base string) (ids []string, duplicates []string, err error) {
	ctx, cancel := context.WithTimeout(ctx, modelsTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+"/v1/models", nil)
	if err != nil {
		return nil, nil, fmt.Errorf("GET /v1/models could not be built: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	resp, err := p.client().Do(req)
	if err != nil {
		return nil, nil, fmt.Errorf("GET /v1/models failed: %s", transportFailureReason(err))
	}
	defer func() { _ = resp.Body.Close() }()

	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return nil, nil, fmt.Errorf("GET /v1/models returned %s", describeHTTPFailure(resp.StatusCode, body))
	}
	if readErr != nil {
		return nil, nil, fmt.Errorf("GET /v1/models body could not be read: %v", readErr)
	}

	var env modelsEnvelope
	if jsonErr := json.Unmarshal(body, &env); jsonErr != nil {
		return nil, nil, fmt.Errorf("GET /v1/models returned 200 but the body is not a model list: %s", snippet(body))
	}

	seen := map[string]int{}
	dupSeen := map[string]bool{}
	duplicates = []string{}
	for _, m := range env.Data {
		id := strings.TrimSpace(m.ID)
		if id == "" {
			continue
		}
		seen[id]++
		if seen[id] == 1 {
			ids = append(ids, id)
			continue
		}
		if !dupSeen[id] {
			dupSeen[id] = true
			duplicates = append(duplicates, id)
		}
	}
	return ids, duplicates, nil
}

type completionEnvelope struct {
	Choices []struct {
		Message struct {
			Content   string `json:"content"`
			Reasoning string `json:"reasoning"`
			// ReasoningContent is the spelling some servers use. vLLM emits
			// "reasoning"; reading both costs nothing, and marking a working
			// model dead over a field name costs an hour.
			ReasoningContent string `json:"reasoning_content"`
		} `json:"message"`
	} `json:"choices"`
	Usage struct {
		CompletionTokens int `json:"completion_tokens"`
	} `json:"usage"`
}

// probeModel demands one completed round-trip from one advertised id.
//
// Returns an error describing the failure precisely enough to print. Every
// error here becomes a line in AdvertisedButDead; "it didn't work" is not one
// of the accepted answers.
func (p *Prober) probeModel(ctx context.Context, base, id string) (ModelProbe, error) {
	payload, err := json.Marshal(map[string]any{
		"model":      id,
		"messages":   []map[string]string{{"role": "user", "content": ProbePrompt}},
		"max_tokens": ProbeMaxTokens,
		"stream":     false,
	})
	if err != nil {
		return ModelProbe{}, fmt.Errorf("probe request could not be built: %v", err)
	}

	reqCtx, cancel := context.WithTimeout(ctx, ProbeTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, base+"/v1/chat/completions", bytes.NewReader(payload))
	if err != nil {
		return ModelProbe{}, fmt.Errorf("probe request could not be built: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	start := time.Now()
	resp, err := p.client().Do(req)
	if err != nil {
		if reqCtx.Err() == context.DeadlineExceeded && ctx.Err() == nil {
			return ModelProbe{}, fmt.Errorf("no answer within %s", ProbeTimeout)
		}
		// transportFailure, not errors.New: the caller asks errors.Is whether this
		// was a cancellation, and errors.New would answer no to everything.
		return ModelProbe{}, transportFailure(err)
	}
	defer func() { _ = resp.Body.Close() }()

	body, readErr := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	elapsed := time.Since(start)

	if resp.StatusCode != http.StatusOK {
		return ModelProbe{}, errors.New(describeHTTPFailure(resp.StatusCode, body))
	}
	if readErr != nil {
		return ModelProbe{}, fmt.Errorf("response body could not be read: %v", readErr)
	}

	var env completionEnvelope
	if jsonErr := json.Unmarshal(body, &env); jsonErr != nil {
		return ModelProbe{}, fmt.Errorf("200 but the body is not a chat completion: %s", snippet(body))
	}
	if len(env.Choices) == 0 {
		return ModelProbe{}, fmt.Errorf("200 with no choices after %d tokens", ProbeMaxTokens)
	}

	msg := env.Choices[0].Message
	content := strings.TrimSpace(msg.Content)
	reasoning := strings.TrimSpace(msg.Reasoning)
	if reasoning == "" {
		reasoning = strings.TrimSpace(msg.ReasoningContent)
	}

	field := FieldNone
	switch {
	case content != "":
		field = FieldContent
	case reasoning != "":
		field = FieldReasoning
	}
	if field == FieldNone {
		return ModelProbe{}, fmt.Errorf(
			"empty after the full %d-token budget: content and reasoning both blank",
			ProbeMaxTokens)
	}

	return ModelProbe{
		ID:             id,
		Answered:       true,
		CompletionMS:   elapsed.Milliseconds(),
		ContentField:   field,
		ReasoningModel: reasoning != "",
		ProbeTokens:    env.Usage.CompletionTokens,
	}, nil
}

// normalizeEndpoint turns whatever the caller had handy into a base URL and the
// host:port to dial.
func normalizeEndpoint(endpoint string) (base, hostPort string, err error) {
	raw := strings.TrimSpace(endpoint)
	if raw == "" {
		return "", "", errors.New("empty endpoint")
	}
	if !strings.Contains(raw, "://") {
		raw = "http://" + raw
	}
	u, parseErr := url.Parse(raw)
	if parseErr != nil {
		return "", "", fmt.Errorf("not a usable address: %v", parseErr)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", "", fmt.Errorf("unsupported scheme %q", u.Scheme)
	}
	if u.Hostname() == "" {
		return "", "", errors.New("no host in endpoint")
	}
	port := u.Port()
	if port == "" {
		if u.Scheme == "https" {
			port = "443"
		} else {
			port = "80"
		}
	}
	// Base keeps any path prefix (some deployments serve under /openai), minus
	// a trailing slash so the join is unambiguous.
	path := strings.TrimSuffix(u.Path, "/")
	base = u.Scheme + "://" + u.Host + path
	return base, net.JoinHostPort(u.Hostname(), port), nil
}

// describeHTTPFailure turns a status and a body into one printable line.
//
// The reference proxy answers 502 with an HTML error page whose only useful
// sentence is "Message: Backend unavailable." A reason of "502 Bad Gateway"
// throws that away; a reason of the whole HTML page is unreadable. So: pull the
// server's own message when there is one, and quote a bounded snippet when
// there is not.
func describeHTTPFailure(status int, body []byte) string {
	if msg := extractServerMessage(body); msg != "" {
		return fmt.Sprintf("%d %s", status, msg)
	}
	text := http.StatusText(status)
	if text == "" {
		text = "HTTP error"
	}
	if s := snippet(body); s != "" {
		return fmt.Sprintf("%d %s: %s", status, text, s)
	}
	return fmt.Sprintf("%d %s", status, text)
}

// extractServerMessage finds the human sentence inside an error body.
func extractServerMessage(body []byte) string {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return ""
	}
	// OpenAI-shaped: {"error": {"message": "..."}} or {"message": "..."}.
	var asObject struct {
		Error struct {
			Message string `json:"message"`
		} `json:"error"`
		Message string `json:"message"`
		Detail  string `json:"detail"`
	}
	if json.Unmarshal(trimmed, &asObject) == nil {
		for _, c := range []string{asObject.Error.Message, asObject.Message, asObject.Detail} {
			if c = strings.TrimSpace(c); c != "" {
				return truncate(collapseSpace(c), reasonSnippetMax)
			}
		}
	}
	// {"error": "plain string"} -- a different shape, so a separate decode.
	var asString struct {
		Error string `json:"error"`
	}
	if json.Unmarshal(trimmed, &asString) == nil && strings.TrimSpace(asString.Error) != "" {
		return truncate(collapseSpace(asString.Error), reasonSnippetMax)
	}
	// HTML error page: Python's http.server and most proxies write
	// "<p>Message: Backend unavailable.</p>".
	if flat := collapseSpace(stripTags(trimmed)); flat != "" {
		if i := strings.Index(flat, "Message: "); i >= 0 {
			rest := strings.TrimSpace(flat[i+len("Message: "):])
			// Stop at the next boilerplate heading these pages always carry.
			if j := strings.Index(rest, "Error code explanation"); j >= 0 {
				rest = strings.TrimSpace(rest[:j])
			}
			if rest != "" {
				return truncate(rest, reasonSnippetMax)
			}
		}
	}
	return ""
}

func stripTags(b []byte) string {
	var sb strings.Builder
	depth := 0
	for _, r := range string(b) {
		switch r {
		case '<':
			depth++
		case '>':
			if depth > 0 {
				depth--
			}
			sb.WriteByte(' ')
		default:
			if depth == 0 {
				sb.WriteRune(r)
			}
		}
	}
	return sb.String()
}

func collapseSpace(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func truncate(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}

func snippet(body []byte) string {
	return truncate(collapseSpace(string(body)), reasonSnippetMax)
}

// dialFailureReason renders a connect error the way a person would say it.
func dialFailureReason(err error) string {
	var opErr *net.OpError
	if errors.As(err, &opErr) && opErr.Err != nil {
		return "connect: " + collapseSpace(unwrapAll(opErr.Err).Error())
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return fmt.Sprintf("connect: no response within %s", dialTimeout)
	}
	if errors.Is(err, context.Canceled) {
		return "connect: cancelled"
	}
	return "connect: " + collapseSpace(err.Error())
}

func unwrapAll(err error) error {
	for {
		u, ok := err.(interface{ Unwrap() error })
		if !ok {
			return err
		}
		next := u.Unwrap()
		if next == nil {
			return err
		}
		err = next
	}
}

// renderedError carries a human sentence and the machine cause together.
//
// transportFailureReason produces a deliberately clean string -- the URL noise
// it strips is already in the Endpoint field -- and the call sites used to
// wrap it in errors.New, which threw the original away. Every errors.Is
// downstream was then asking about a value that no longer existed, which is
// how the first version of the unchecked split matched nothing at all.
//
// Error() is byte-identical to what it replaced. Unwrap() is the part that was
// missing.
type renderedError struct {
	msg   string
	cause error
}

func (e *renderedError) Error() string { return e.msg }
func (e *renderedError) Unwrap() error { return e.cause }

// transportFailure renders err for a person and keeps it for a program.
func transportFailure(err error) error {
	return &renderedError{msg: transportFailureReason(err), cause: err}
}

// transportFailureReason renders an http.Client error without the URL noise --
// the URL is already the Endpoint field.
func transportFailureReason(err error) string {
	var urlErr *url.Error
	if errors.As(err, &urlErr) && urlErr.Err != nil {
		if errors.Is(urlErr.Err, context.DeadlineExceeded) {
			return "no response before the deadline"
		}
		return collapseSpace(urlErr.Err.Error())
	}
	return collapseSpace(err.Error())
}
