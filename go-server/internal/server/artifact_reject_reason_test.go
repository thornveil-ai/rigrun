// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"strings"
	"testing"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// REJECTED-TAG REASONS (P0-190)
//
// Before this, a rejected open tag was "loud" only in the sense that it was
// rendered as text. From the server there was no way to distinguish:
//
//	(a) the model emitted a tag and the parser refused it, and
//	(b) the model never emitted a tag at all,
//
// which is precisely the question 39D's packaged run left open when it reported
// "0 artifacts". The two have opposite fixes — (a) is a contract the model
// cannot satisfy, (b) is a prompt that never asked convincingly — so collapsing
// them cost a week.

// parseAndCollectRejects runs the real parser and returns the reasons reported.
func parseAndCollectRejects(t *testing.T, content, nonce string) (reasons []string, tags []string, accepted int) {
	t.Helper()
	p := NewArtifactParser(ArtifactParserCallbacks{
		OnArtifactStart:  func(_ string, _ chat.ArtifactType, _, _, _ string) { accepted++ },
		OnArtifactReject: func(tag, reason string) { reasons = append(reasons, reason); tags = append(tags, tag) },
	}, nonce)
	p.Feed(content)
	p.Flush()
	return reasons, tags, accepted
}

func TestRejectReasonDistinguishesTheThreeFailures(t *testing.T) {
	t.Parallel()

	const nonce = "0123456789abcdef0123456789abcdef"

	cases := []struct {
		name string
		tag  string
		want string
	}{
		{
			name: "wrong version",
			tag:  `<artifact v="2" id="art_abc12345" nonce="` + nonce + `" type="code">`,
			want: artifactRejectBadVersion,
		},
		{
			name: "id too short",
			tag:  `<artifact v="1" id="art_x" nonce="` + nonce + `" type="code">`,
			want: artifactRejectBadID,
		},
		{
			name: "nonce from another turn",
			tag:  `<artifact v="1" id="art_abc12345" nonce="ffffffffffffffffffffffffffffffff" type="code">`,
			want: artifactRejectBadNonce,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reasons, _, accepted := parseAndCollectRejects(t, tc.tag+"\nbody\n</artifact>\n", nonce)
			if accepted != 0 {
				t.Fatalf("parser ACCEPTED %q — the hardening constraint it violates is no longer enforced", tc.tag)
			}
			if len(reasons) != 1 {
				t.Fatalf("got %d reject reasons %v, want exactly 1 — a refused tag that reports nothing is the unreadable state this test exists to prevent", len(reasons), reasons)
			}
			if reasons[0] != tc.want {
				t.Errorf("reject reason = %q, want %q. The three failures must stay distinguishable: %q means the model nearly complied, the others mean its output was malformed, and they call for different fixes.",
					reasons[0], tc.want, artifactRejectBadNonce)
			}
		})
	}
}

// A good tag must not report a rejection, or the signal is noise.
func TestValidTagReportsNoRejection(t *testing.T) {
	t.Parallel()

	const nonce = "0123456789abcdef0123456789abcdef"
	good := artifactBlock("art_good0001", nonce, "go", "cmd/main.go", "Entrypoint", "package main")

	reasons, _, accepted := parseAndCollectRejects(t, good, nonce)
	if accepted != 1 {
		t.Fatalf("well-formed artifact was not accepted (accepted=%d)", accepted)
	}
	if len(reasons) != 0 {
		t.Errorf("accepted tag also reported rejections %v", reasons)
	}
}

// The reported tag must not carry a nonce value. It is either the live
// per-request secret or an attacker's guess at it, and this string is written
// to a log by processArtifactBlocks.
func TestRejectedTagRedactsTheNonce(t *testing.T) {
	t.Parallel()

	const nonce = "0123456789abcdef0123456789abcdef"
	const attackerNonce = "ffffffffffffffffffffffffffffffff"

	for _, tag := range []string{
		`<artifact v="1" id="art_abc12345" nonce="` + attackerNonce + `" type="code">`,
		`<artifact v='1' id='art_abc12345' nonce='` + attackerNonce + `' type='code'>`,
		// The version check fires first, so a tag rejected before the nonce is
		// even compared must still be redacted — redaction is unconditional.
		`<artifact v="9" id="art_abc12345" nonce="` + nonce + `" type="code">`,
	} {
		_, tags, _ := parseAndCollectRejects(t, tag+"\nbody\n</artifact>\n", nonce)
		if len(tags) != 1 {
			t.Fatalf("expected one rejected tag for %q, got %d", tag, len(tags))
		}
		got := tags[0]
		if strings.Contains(got, nonce) {
			t.Errorf("rejected tag reported to the caller still contains the LIVE per-request nonce: %s -- this string is logged", got)
		}
		if strings.Contains(got, attackerNonce) {
			t.Errorf("rejected tag reported to the caller still contains the submitted nonce value: %s -- this string is logged", got)
		}
		if !strings.Contains(got, "REDACTED") {
			t.Errorf("rejected tag %q carries no REDACTED marker, so it is unclear whether redaction ran or the attribute was simply absent", got)
		}
	}
}

// A tag with no nonce attribute at all must pass through intact rather than be
// silently mangled by the redactor.
func TestRedactNonceAttrLeavesOtherTagsAlone(t *testing.T) {
	t.Parallel()

	const tag = `<artifact v="1" id="art_abc12345" type="code" language="go">`
	if got := redactNonceAttr(tag); got != tag {
		t.Errorf("redactNonceAttr rewrote a tag with no nonce attribute:\n got %q\nwant %q", got, tag)
	}
}

// The callback is optional. Every pure-parsing caller leaves it nil, and a nil
// callback must not panic — this is the path the whole product runs on when
// nobody is collecting rejections.
func TestNilRejectCallbackIsSafe(t *testing.T) {
	t.Parallel()

	p := NewArtifactParser(ArtifactParserCallbacks{}, "0123456789abcdef0123456789abcdef")
	p.Feed("<artifact v=\"1\" id=\"art_abc12345\" nonce=\"wrong\">\nbody\n</artifact>\n")
	p.Flush()
}
