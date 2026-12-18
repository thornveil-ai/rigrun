// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package httputil provides shared HTTP response helpers for RigRun services.
//
// These utilities were extracted from the monolithic server package so that
// independently deployed services can write consistent JSON, RFC 7807, and
// error responses without importing the server package.
package httputil

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
)

// PaginatedResponse wraps a list with pagination metadata.
type PaginatedResponse struct {
	Items      interface{} `json:"items"`
	Total      int         `json:"total"`
	Page       int         `json:"page"`
	PerPage    int         `json:"per_page"`
	TotalPages int         `json:"total_pages"`
}

// WriteJSON writes a JSON response. Pre-marshals to catch encoding errors
// before writing the HTTP status code.
func WriteJSON(w http.ResponseWriter, status int, v interface{}) {
	data, err := json.Marshal(v)
	if err != nil {
		log.Printf("JSON_ENCODE_ERROR | status=%d err=%v", status, err)
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		w.Write([]byte(`{"error":"internal encoding error"}`))
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	w.Write(data)
	w.Write([]byte("\n"))
}

// ClientMessage is a string somebody wrote for a person to read.
//
// FINISH.md P0-2050. It is a NAMED type over string for exactly one reason:
// Go will convert an untyped string CONSTANT to it implicitly and will refuse
// a typed string without an explicit conversion. That one rule separates the
// two things this repository could not previously tell apart at a boundary:
//
//	WriteError(w, 400, "the model name was empty")   // a literal. Compiles.
//	WriteError(w, 502, err.Error())                  // COMPILE ERROR.
//	WriteError(w, 502, "listing models: "+err.Error()) // COMPILE ERROR.
//
// The third is the shape that mattered. `"prefix: " + err.Error()` reads like
// a literal and is not one: the concatenation of an untyped constant with a
// typed string is a typed string, so it stops at this boundary with everything
// else that came out of an `error`.
//
// [[P0-1645]] fixed three handlers that wrote a raw transport error into a
// response body -- a correct diagnosis followed by a Winsock string. [[P0-1654]]
// then counted THIRTY more. Thirty edits is thirty things that rot; the type is
// one change the compiler re-checks on every build, including for handlers
// nobody has written yet.
//
// WHAT THIS CANNOT DO, said plainly rather than implied, because an instrument
// that overstates its reach is this ledger's most-filed defect: a named string
// type cannot prove a string was CURATED. `Curated(err.Error())` compiles, and
// it has to -- some errors genuinely are written for people. What the type buys
// is that the leak is now a NAMED, GREPPABLE ACT at a call site somebody chose,
// instead of the silent default at all 120 of them. The residue is covered by
// p0_2051_no_raw_error_through_the_curated_hatch_test.go, which is a scan; the
// scan is only credible because the type reduced what it has to cover from
// every call site to one function.
type ClientMessage string

// Curated marks a string composed elsewhere as fit for a person to read.
//
// This is the escape hatch, and it is deliberately ugly to type and trivial to
// grep. Use it when the message came from a value that is already a sentence
// for a user. Do NOT use it on an `error`: `writeErrorFrom` exists for that and
// drops the transport half.
func Curated(s string) ClientMessage { return ClientMessage(s) }

// Messagef composes a client message from a format string and its operands.
//
// The format string is an untyped constant at every call site, which is what
// makes this safe to offer: the sentence is written in the source, and only the
// operands vary. Formatting an `error` through it is the thing the gate test
// scans for.
func Messagef(format string, a ...interface{}) ClientMessage {
	return ClientMessage(fmt.Sprintf(format, a...))
}

// WriteError writes a JSON error response in OpenAI-compatible format.
func WriteError(w http.ResponseWriter, status int, message ClientMessage) {
	WriteJSON(w, status, map[string]interface{}{
		"error": map[string]interface{}{
			"message": string(message),
			"type":    "invalid_request_error",
			"code":    status,
		},
	})
}

// WriteProblem writes an RFC 7807 problem response with correct Content-Type.
func WriteProblem(w http.ResponseWriter, p *ProblemDetails) {
	if p.TraceID == "" {
		// P0-260: WriteProblem is itself the error path, so refusing to answer
		// when entropy fails would replace a useful 4xx/5xx with nothing. The
		// trace id here is a log label, so the fail-closed answer is to OMIT
		// it -- never to substitute a clock-derived string that looks like a
		// trace id and is not one.
		if id, err := GenerateRequestID(); err == nil {
			p.TraceID = id
		} else {
			log.Printf("RESPONSE_TRACE_ID_UNAVAILABLE | status=%d err=%v | problem sent without a trace id", p.Status, err)
		}
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(p.Status)
	if err := json.NewEncoder(w).Encode(p); err != nil {
		log.Printf("RESPONSE_ENCODE_ERROR | status=%d trace=%s err=%v", p.Status, p.TraceID, err)
	}
}

// ParseIntParam parses an integer query parameter with a default value.
// Values below 0 or above 10,000 are clamped for DoS protection.
func ParseIntParam(r *http.Request, name string, defaultVal int) int {
	str := r.URL.Query().Get(name)
	if str == "" {
		return defaultVal
	}

	val, err := strconv.Atoi(str)
	if err != nil {
		return defaultVal
	}

	if val < 0 {
		return defaultVal
	}
	const maxAllowed = 10000
	if val > maxAllowed {
		return maxAllowed
	}

	return val
}

// Clamp returns val clamped to [min, max].
func Clamp(val, min, max int) int {
	if val < min {
		return min
	}
	if val > max {
		return max
	}
	return val
}

// SanitizeLogValue strips newlines, carriage returns, and other control characters
// from a value before it is included in a log message, preventing log injection attacks.
func SanitizeLogValue(s string) string {
	return strings.Map(func(r rune) rune {
		if r == '\n' || r == '\r' || r < 32 {
			return '_'
		}
		return r
	}, s)
}

// GenerateRequestID generates a unique request ID for tracing.
// Format: req_{hex}
//
// P0-260: the old fallback returned
//
//	"req_" + hex.EncodeToString([]byte(strconv.FormatInt(time.Now().UnixNano(), 16)))
//
// -- the clock, hex-encoded twice. The tempting reading of this row is that a
// request id is "only for log correlation" and so does not need to fail closed.
// That reading is WRONG for this function specifically: authapi/service.go
// calls it to mint the JWT "sid" claim at login and at refresh, so its output
// is a session identity and not only a log label. A generator cannot be exempt
// on the strength of one of its three callers.
//
// The two callers for which a trace id really is only a label
// (WriteProblem and LoggingMiddleware) handle the error by OMITTING the id, not
// by fabricating one -- an absent trace id is honest, a clock-derived one is a
// label that silently stopped meaning what the format says it means.
func GenerateRequestID() (string, error) {
	bytes := make([]byte, 16)
	if _, err := randRead(bytes); err != nil {
		return "", fmt.Errorf("cannot mint a request id: the system entropy source failed: %w", err)
	}
	return "req_" + hex.EncodeToString(bytes), nil
}

// randRead is crypto/rand.Read behind a seam, so the entropy-failure branch
// above is REACHABLE from a test rather than only assertable by reading the
// source. Unexported and never reassigned outside _test.go.
var randRead = rand.Read
