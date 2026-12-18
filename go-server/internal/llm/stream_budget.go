// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package llm

import (
	"context"
	"fmt"
	"io"
	"os"
	"sync"
	"time"
)

// ---------------------------------------------------------------------------
// A STREAM THAT MAY NEVER END.
//
// FINISH.md P0-170. Every streaming call in this file built its transport the
// same way:
//
//	// Use a client without timeout for streaming (we handle timeout via context)
//	streamClient := &http.Client{}
//
// The comment is the bug. Nothing in this package handles a timeout via the
// context — the context is whatever the CALLER passed, and the caller is a chat
// handler whose deadline is RIGRUN_GENERATION_TIMEOUT, thirty minutes by
// default. So a hung Ollama produced a stream that sat there for half an hour
// with the spinner turning. P0-164 (38C) made the eventual report HONEST, which
// is a real improvement and does nothing about the wait: an honestly reported
// unbounded wait is still an unbounded wait.
//
// WHY ONE NUMBER IS THE WRONG SHAPE
// ---------------------------------
// The obvious repair is http.Client{Timeout: N}. It is wrong here, twice over.
//
// First, http.Client.Timeout covers the WHOLE exchange including the body, so
// any value small enough to catch a stall is small enough to cut a long, live,
// perfectly healthy answer off in the middle. A 122B model writing a long
// reply legitimately streams for many minutes.
//
// Second, the two kinds of silence are not the same event and do not deserve
// the same budget:
//
//	BEFORE the first byte   The model may be LOADING. 37.5C measured a
//	                        27-second cold warmup on this hardware, and a large
//	                        quant off a slow disk plus prompt evaluation over a
//	                        long context is minutes, not seconds. Being
//	                        impatient here breaks the case that most needs the
//	                        time.
//	AFTER the first byte    Tokens are arriving. Generation is incremental, so
//	                        silence means the far end stopped — a crashed
//	                        worker, a proxy that dropped the connection without
//	                        closing it, a GPU that hung. Nothing legitimate
//	                        pauses for a minute mid-sentence.
//
// So there are two budgets, both generous, both finite:
//
//	firstByte  180s   ~6.7x the measured 27s warmup.
//	idle        60s   ~60x slower than the slowest plausible token rate.
//
// and a third bound that already existed and is left alone: TOTAL duration
// belongs to the caller's context, because only the caller knows whether this
// is an interactive chat or a batch job.
//
// WHAT THE USER SEES AT EACH BOUNDARY
// -----------------------------------
//	firstByte expires   An ErrTypeTimeout naming the address and the budget:
//	                    the connection was accepted and nothing was ever sent.
//	                    No partial answer exists, so the message is the whole
//	                    result. This is the case that used to hang for 30
//	                    minutes.
//	idle expires        An ErrTypeTimeout naming the address, the budget, and
//	                    HOW MUCH ARRIVED before the silence. Everything already
//	                    streamed has been handed to the callback and stays on
//	                    screen; the user sees a partial answer plus a reason it
//	                    stopped, instead of a partial answer plus a spinner
//	                    that never resolves.
//	caller's ctx        Unchanged: ErrTypeCanceled or ErrTypeTimeout from
//	                    classifyTransportError, exactly as before.
//
// WHY A WATCHDOG AND NOT A TRANSPORT SETTING
// ------------------------------------------
// http.Transport.ResponseHeaderTimeout bounds headers only, and Ollama sends
// its headers before the model has produced anything — so the case this item
// exists for sails straight past it. There is no client-side idle-read deadline
// in net/http at all. The only mechanism that covers both is to watch the bytes
// and cancel the request when they stop, which is what this does.
//
// THE GO FACT THAT DECIDES HOW THIS IS READ BACK
// ----------------------------------------------
// Tripping the guard cancels a context, and a cancelled context classifies as
// ErrTypeCanceled — "the user pressed stop", which is exactly the wrong
// sentence. So every call site asks the guard FIRST and only falls through to
// classifyTransportError when the guard did not fire. classifyTransportError
// (P0-164) stays the one and only transport classifier; this adds a reason it
// could not otherwise know, it does not second-guess it.
// ---------------------------------------------------------------------------

// Default stream budgets. See the argument above for where the numbers come
// from. Overridable because the right answer on a 4090 and the right answer on
// a laptop CPU are not the same number.
const (
	// DefaultStreamFirstByteBudget is how long a stream may say nothing at all
	// before it is treated as hung. Generous on purpose: this window contains
	// model load and prompt evaluation.
	DefaultStreamFirstByteBudget = 180 * time.Second

	// DefaultStreamIdleBudget is how long a stream that HAS produced output may
	// go silent before it is treated as hung.
	DefaultStreamIdleBudget = 60 * time.Second

	// DefaultPullFirstByteBudget / DefaultPullIdleBudget bound a model
	// download. Ollama emits progress continuously once a pull is underway, so
	// silence is as diagnostic here as it is in a chat stream; the numbers are
	// larger because a registry can take a while to answer and a big layer can
	// take a while to flush.
	DefaultPullFirstByteBudget = 120 * time.Second
	DefaultPullIdleBudget      = 120 * time.Second
)

// streamFirstByteBudget / streamIdleBudget read the env overrides.
//
// A malformed or non-positive value is IGNORED rather than honoured. Zero is
// the value a misconfiguration produces most often, and honouring it would mean
// "no budget" — reintroducing the exact defect this file removes, by typo.
func streamFirstByteBudget() time.Duration {
	return durationFromEnv("RIGRUN_STREAM_FIRST_BYTE_TIMEOUT", DefaultStreamFirstByteBudget)
}

func streamIdleBudget() time.Duration {
	return durationFromEnv("RIGRUN_STREAM_IDLE_TIMEOUT", DefaultStreamIdleBudget)
}

func durationFromEnv(name string, fallback time.Duration) time.Duration {
	v := os.Getenv(name)
	if v == "" {
		return fallback
	}
	d, err := time.ParseDuration(v)
	if err != nil || d <= 0 {
		return fallback
	}
	return d
}

// stallReason names which budget ran out.
type stallReason int

const (
	stallNone stallReason = iota
	stallFirstByte
	stallIdle
)

// StallGuard bounds how long a stream may be silent.
//
// Exported because internal/backend's SSE path needs the same two budgets: a
// desktop whose chat was retargeted onto vLLM (P0-174) streams through
// LlamaCppClient.doSSE, not through this package, and a second implementation
// of this is how the two halves come to disagree.
//
// One guard per request. It owns a derived context: when a budget runs out it
// cancels that context, which closes the connection and unblocks whichever read
// is parked on it. Nothing else in the call site changes shape.
type StallGuard struct {
	firstByte time.Duration
	idle      time.Duration
	cancel    context.CancelFunc
	stop      chan struct{}
	stopOnce  sync.Once

	mu      sync.Mutex
	last    time.Time
	bytes   int64
	started bool
	reason  stallReason
}

// newStallGuard derives a context whose stream is watched, and starts watching.
//
// The returned context MUST be the one the request is built with, and Stop MUST
// be deferred: the watchdog goroutine and the derived context both leak
// otherwise.
func newStallGuard(parent context.Context, firstByte, idle time.Duration) (context.Context, *StallGuard) {
	ctx, cancel := context.WithCancel(parent)
	g := &StallGuard{
		firstByte: firstByte,
		idle:      idle,
		cancel:    cancel,
		stop:      make(chan struct{}),
		last:      time.Now(),
	}
	go g.watch(ctx)
	return ctx, g
}

// NewStreamStallGuard is newStallGuard with the chat-stream budgets.
func NewStreamStallGuard(parent context.Context) (context.Context, *StallGuard) {
	return newStallGuard(parent, streamFirstByteBudget(), streamIdleBudget())
}

// NewPullStallGuard is newStallGuard with the model-download budgets.
//
// Separate numbers, same argument. Ollama emits pull progress continuously once
// a download is underway, so silence is exactly as diagnostic here as it is
// mid-answer; what differs is that a registry can take a while to answer at all
// and a large layer can take a while to flush, so both budgets are larger.
func NewPullStallGuard(parent context.Context) (context.Context, *StallGuard) {
	return newStallGuard(parent,
		durationFromEnv("RIGRUN_PULL_FIRST_BYTE_TIMEOUT", DefaultPullFirstByteBudget),
		durationFromEnv("RIGRUN_PULL_IDLE_TIMEOUT", DefaultPullIdleBudget))
}

// watch cancels the request when a budget runs out.
//
// The tick is deliberately much shorter than either budget: it decides how
// LATE the guard can be, not how long the budget is. A quarter second of
// overshoot on a sixty-second budget is not worth a finer timer.
func (g *StallGuard) watch(ctx context.Context) {
	t := time.NewTicker(250 * time.Millisecond)
	defer t.Stop()
	for {
		select {
		case <-g.stop:
			return
		case <-ctx.Done():
			return
		case <-t.C:
			g.mu.Lock()
			limit := g.firstByte
			reason := stallFirstByte
			if g.started {
				limit = g.idle
				reason = stallIdle
			}
			if time.Since(g.last) <= limit {
				g.mu.Unlock()
				continue
			}
			g.reason = reason
			g.mu.Unlock()
			// Cancelling is what actually unblocks the parked read. Err() is
			// what turns the resulting "context canceled" back into the truth.
			g.cancel()
			return
		}
	}
}

// Stop releases the watchdog and the derived context.
func (g *StallGuard) Stop() {
	if g == nil {
		return
	}
	g.stopOnce.Do(func() { close(g.stop) })
	g.cancel()
}

// saw records that n bytes arrived.
func (g *StallGuard) saw(n int) {
	if g == nil || n <= 0 {
		return
	}
	g.mu.Lock()
	g.last = time.Now()
	g.started = true
	g.bytes += int64(n)
	g.mu.Unlock()
}

// Wrap returns a reader that feeds the guard as it is read.
func (g *StallGuard) Wrap(r io.Reader) io.Reader {
	if g == nil {
		return r
	}
	return &guardedReader{r: r, g: g}
}

type guardedReader struct {
	r io.Reader
	g *StallGuard
}

func (gr *guardedReader) Read(p []byte) (int, error) {
	n, err := gr.r.Read(p)
	gr.g.saw(n)
	return n, err
}

// StallMessage is the stall this guard observed as a plain string, empty if it
// did not fire. For callers outside this package that have their own error
// type to build.
func (g *StallGuard) StallMessage(endpoint string) string {
	if ce := g.Err(endpoint); ce != nil {
		return ce.Message
	}
	return ""
}

// Err is the stall this guard observed, or nil if it did not fire.
//
// Call it BEFORE classifyTransportError at every site. A tripped guard has
// already cancelled the context, and a cancelled context is indistinguishable
// from a user pressing stop by the time the error reaches the classifier.
func (g *StallGuard) Err(endpoint string) *ClientError {
	if g == nil {
		return nil
	}
	g.mu.Lock()
	reason, n, first, idle := g.reason, g.bytes, g.firstByte, g.idle
	g.mu.Unlock()

	switch reason {
	case stallFirstByte:
		return &ClientError{
			Type: ErrTypeTimeout,
			Message: fmt.Sprintf(
				"the model server at %s accepted the request and sent nothing for %s — "+
					"it did not refuse the connection and it did not answer. If a model is "+
					"loading, raise RIGRUN_STREAM_FIRST_BYTE_TIMEOUT",
				endpoint, first),
		}
	case stallIdle:
		return &ClientError{
			Type: ErrTypeTimeout,
			Message: fmt.Sprintf(
				"the stream from %s stopped mid-answer: %d bytes arrived and then nothing for %s. "+
					"What had already been received is kept",
				endpoint, n, idle),
		}
	default:
		return nil
	}
}
