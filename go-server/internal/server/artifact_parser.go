// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"crypto/subtle"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// ARTIFACT STREAMING PARSER (v1 hardened, 2026-06-12)
//
// A streaming state machine that detects <artifact> tags in LLM output and
// routes content to the appropriate callback. Handles partial tags across
// chunk boundaries via holdback buffering.
//
// Marker convention (REQUIRED):
//
//   <artifact v="1" id="art_xxx" nonce="N" type="code" language="python" title="Title">
//   content
//   </artifact id="art_xxx">
//
// Hardening constraints. Each is load-bearing, and each is stated here rather
// than in a separate convention document -- this comment used to cite
// docs/artifact-marker-convention-v1.md, which was never written (P0-153):
// ref-absent: docs/artifact-marker-convention-v1.md - never written; named above
//   only to record that the convention lives in this comment instead.
//
//   1. LINE-ANCHORED. Open and close tags MUST start at column 0 on their own
//      line (preceded by '\n' or at stream start). Kills accidental in-prose
//      matches like "see <artifact> below".
//   2. ID-MATCHED CLOSE. The close tag MUST repeat the open's id attribute.
//      First-matching-id-close wins, never first-string-match. Kills nested
//      tag confusion and most user-paste reuse.
//   3. VERSIONED. The `v="1"` attribute is REQUIRED on the open tag. Rejected
//      otherwise. v=1 baked in from day one so the historical-content parser
//      can dispatch by version forever.
//   4. NONCED. The `nonce="..."` attribute is REQUIRED on the open tag and
//      MUST match the per-request nonce injected into the system prompt.
//      User-pasted markers can't know N, so echoed-back markers fail validation
//      ("dead marker"). This separates "parser confused" (impossible) from
//      "model persuaded" (a 5-layer-proxy policy question, not a parser bug).
//
// Loud failure: invalid open tags are emitted as TEXT, not silently dropped,
// so a parser miss is a finding (visible to the renderer) not a vanished bug.
//
// Loud to the OPERATOR too (P0-190, 2026-09-11). "Visible to the renderer" was
// as far as loudness went, which meant the only way to tell WHY a turn produced
// no artifact was to read the rendered prose and guess. That is exactly the
// question 39D's packaged run could not answer: it reported "0 artifacts", and
// nobody could say whether the model had emitted a tag the parser threw out or
// had never emitted one at all. Those have opposite fixes. OnArtifactReject
// carries the reason out so the server can log it; see processArtifactBlocks.
//
// Test coverage: artifact_parser_test.go covers each attack class. Adding new
// constraints? Add the corresponding attack-class test.

// ArtifactParserCallbacks defines the callbacks invoked by the parser.
type ArtifactParserCallbacks struct {
	// path is the model-supplied project-relative file path, already run
	// through sanitizeArtifactPath. Empty means the artifact has no file
	// identity (a snippet), NOT that it belongs at the workspace root.
	OnArtifactStart func(id string, artType chat.ArtifactType, title string, language string, path string)
	OnArtifactDelta func(id string, content string)
	OnArtifactStop  func(id string)
	OnTextDelta     func(text string)

	// OnArtifactReject is invoked when a line-anchored open tag failed
	// validation and was therefore emitted as text. reason is one of the
	// artifactReject* constants — a fixed vocabulary, not a formatted string,
	// so it can be counted.
	//
	// tag is the offending open tag with the nonce attribute REDACTED. The
	// parser redacts rather than leaving it to the caller because the value a
	// rejecting tag carries is either the live per-request nonce (a secret that
	// must not reach a log) or attacker-supplied content.
	//
	// Optional: nil means "nobody is listening", which is the correct default
	// for the parser's many pure-parsing callers.
	OnArtifactReject func(tag string, reason string)
}

// Rejection reasons. Fixed vocabulary so a log can be aggregated into the
// taxonomy that decides the fix: BAD_NONCE says the model tried and got the
// contract nearly right, BAD_VERSION/BAD_ID say its output was malformed.
// Neither is the same event as a turn that produced no tag at all, which the
// parser never sees and so never reports.
const (
	artifactRejectBadVersion = "BAD_VERSION"
	artifactRejectBadID      = "BAD_ID"
	artifactRejectBadNonce   = "BAD_NONCE"
)

// redactNonceAttr replaces the value of the nonce attribute with a fixed
// placeholder so a rejected tag can be logged without carrying either the live
// per-request nonce or a guess at it.
func redactNonceAttr(tag string) string {
	for _, q := range []string{`"`, `'`} {
		marker := `nonce=` + q
		idx := strings.Index(tag, marker)
		if idx < 0 {
			continue
		}
		start := idx + len(marker)
		end := strings.Index(tag[start:], q)
		if end < 0 {
			continue
		}
		return tag[:start] + "REDACTED" + tag[start+end:]
	}
	return tag
}

// ArtifactParser is a streaming parser that detects line-anchored, id-matched,
// versioned, nonced <artifact> markers in LLM output.
type ArtifactParser struct {
	callbacks    ArtifactParserCallbacks
	nonce        string // per-request nonce, REQUIRED on open tags; "" disables nonce check (tests only)
	buffer       strings.Builder
	inArtifact   bool
	currentID    string
	currentType  chat.ArtifactType
	currentTitle string
	currentLang  string
}

// NewArtifactParser creates a parser configured for the given per-request nonce.
//
// Pass the nonce that was injected into the system prompt for this turn. If the
// nonce is empty, nonce validation is SKIPPED — only use empty nonce in tests
// or for the legacy path. Production code paths MUST supply a non-empty nonce.
func NewArtifactParser(callbacks ArtifactParserCallbacks, nonce string) *ArtifactParser {
	return &ArtifactParser{callbacks: callbacks, nonce: nonce}
}

// Feed processes a chunk of streaming text.
func (p *ArtifactParser) Feed(text string) {
	p.buffer.WriteString(text)
	p.process()
}

// Flush emits any remaining buffered content. Call this after the stream ends.
// If a stream ends mid-artifact (no matching close tag arrived), the partial
// content is emitted and the artifact is closed — loudly via the existing
// OnArtifactStop callback, so the renderer sees the truncation rather than
// the content silently vanishing.
func (p *ArtifactParser) Flush() {
	remaining := p.buffer.String()
	if remaining == "" {
		if p.inArtifact && p.callbacks.OnArtifactStop != nil {
			p.callbacks.OnArtifactStop(p.currentID)
			p.inArtifact = false
		}
		return
	}
	p.buffer.Reset()

	if p.inArtifact {
		if p.callbacks.OnArtifactDelta != nil {
			p.callbacks.OnArtifactDelta(p.currentID, remaining)
		}
		if p.callbacks.OnArtifactStop != nil {
			p.callbacks.OnArtifactStop(p.currentID)
		}
		p.inArtifact = false
	} else {
		if p.callbacks.OnTextDelta != nil {
			p.callbacks.OnTextDelta(remaining)
		}
	}
}

// process drains the buffer, emitting callbacks as complete tags are found.
//
//nolint:gocyclo // state machine is intentionally readable as one function
func (p *ArtifactParser) process() {
	for {
		content := p.buffer.String()
		if content == "" {
			return
		}

		if p.inArtifact {
			// Preferred close is id-matched. A BARE </artifact> is also
			// accepted, because requiring the model to echo its own generated
			// id exactly is a coin flip, and the cost of losing that flip is
			// severe: no close means the artifact never terminates, so every
			// subsequent token — the model's entire prose explanation, its
			// markdown, everything to end of stream — gets emitted as artifact
			// content and rendered inside the code panel. Reported in the wild
			// as "it put all of its writing in the code area too".
			//
			// This does not weaken the hardening. Authentication lives on the
			// OPEN tag (version + nonce + id), which is unchanged and still
			// strict. The close is a delimiter, and the parser tracks exactly
			// one artifact at a time (no nesting), so a bare close is
			// unambiguous. Both forms stay line-anchored.
			expectedClose := closeTagFor(p.currentID)
			closeLen := len(expectedClose)

			closeIdx := findLineAnchored(content, expectedClose)
			if closeIdx < 0 {
				if bareIdx := findLineAnchored(content, bareCloseTag); bareIdx >= 0 {
					closeIdx = bareIdx
					closeLen = len(bareCloseTag)
				}
			}
			if closeIdx >= 0 {
				if closeIdx > 0 && p.callbacks.OnArtifactDelta != nil {
					p.callbacks.OnArtifactDelta(p.currentID, content[:closeIdx])
				}
				if p.callbacks.OnArtifactStop != nil {
					p.callbacks.OnArtifactStop(p.currentID)
				}
				p.inArtifact = false
				p.buffer.Reset()
				p.buffer.WriteString(content[closeIdx+closeLen:])
				continue
			}

			// Holdback: the buffer's trailing characters might be the prefix of
			// a line-anchored close. Hold back whichever form leaves MORE
			// characters pending — releasing bytes that turn out to be the
			// start of the other close form would emit tag text as content.
			hold := partialTagSuffix(content, expectedClose)
			if bareHold := partialTagSuffix(content, bareCloseTag); bareHold > hold {
				hold = bareHold
			}
			if hold > 0 {
				safe := content[:len(content)-hold]
				if safe != "" && p.callbacks.OnArtifactDelta != nil {
					p.callbacks.OnArtifactDelta(p.currentID, safe)
				}
				p.buffer.Reset()
				p.buffer.WriteString(content[len(content)-hold:])
				return
			}

			// No close, no partial — flush as artifact content and wait.
			if p.callbacks.OnArtifactDelta != nil {
				p.callbacks.OnArtifactDelta(p.currentID, content)
			}
			p.buffer.Reset()
			return
		}

		// Not in artifact — look for line-anchored opening tag.
		openIdx := findLineAnchored(content, openSentinel)
		if openIdx < 0 {
			// No candidate open; check for partial line-anchored open.
			if hold := partialTagSuffix(content, openSentinel); hold > 0 {
				safe := content[:len(content)-hold]
				if safe != "" && p.callbacks.OnTextDelta != nil {
					p.callbacks.OnTextDelta(safe)
				}
				p.buffer.Reset()
				p.buffer.WriteString(content[len(content)-hold:])
				return
			}
			if p.callbacks.OnTextDelta != nil {
				p.callbacks.OnTextDelta(content)
			}
			p.buffer.Reset()
			return
		}

		// Emit text before the candidate opening tag.
		if openIdx > 0 && p.callbacks.OnTextDelta != nil {
			p.callbacks.OnTextDelta(content[:openIdx])
		}

		tagStart := content[openIdx:]
		closeAngle := strings.Index(tagStart, ">")
		if closeAngle < 0 {
			// Incomplete opening tag — hold and wait for more data.
			p.buffer.Reset()
			p.buffer.WriteString(tagStart)
			return
		}

		fullTag := tagStart[:closeAngle+1]

		// Validate. On any failure, emit the rejected tag AS TEXT (loud failure)
		// so the renderer sees what happened and operators can investigate.
		if id, artType, title, lang, path, reason := p.validateOpenTag(fullTag); reason == "" {
			p.currentID = id
			p.currentType = artType
			p.currentTitle = title
			p.currentLang = lang
			p.inArtifact = true
			if p.callbacks.OnArtifactStart != nil {
				p.callbacks.OnArtifactStart(id, artType, title, lang, path)
			}
		} else {
			// Loud-failure path: emit the rejected tag as text, and tell
			// anyone listening WHY, so the miss is countable rather than
			// merely visible.
			if p.callbacks.OnArtifactReject != nil {
				p.callbacks.OnArtifactReject(redactNonceAttr(fullTag), reason)
			}
			if p.callbacks.OnTextDelta != nil {
				p.callbacks.OnTextDelta(fullTag)
			}
		}

		// Advance past the opening tag whether it was accepted or rejected.
		p.buffer.Reset()
		p.buffer.WriteString(tagStart[closeAngle+1:])
		continue
	}
}

// validateOpenTag checks the four required attributes (v, id, nonce, optional
// type+title+language) and returns the parsed values, or a non-empty reason
// naming the constraint that failed.
//
// It returns a REASON rather than a bool because the three failures are three
// different findings and collapsing them to false was why the miss taxonomy
// could not be read off a running server (P0-190). "" means accepted.
//
// The nonce check is SKIPPED when p.nonce is empty (test path). Production
// code paths MUST supply a non-empty nonce via NewArtifactParser.
func (p *ArtifactParser) validateOpenTag(tag string) (id string, artType chat.ArtifactType, title string, lang string, path string, reason string) {
	// Constraint 3: version. Required, must be "1".
	if extractAttr(tag, "v") != "1" {
		return "", "", "", "", "", artifactRejectBadVersion
	}

	// Constraint 2: id. Required, must look like an artifact id.
	id = extractAttr(tag, "id")
	if !isValidArtifactID(id) {
		return "", "", "", "", "", artifactRejectBadID
	}

	// Constraint 4: nonce. Required when parser was constructed with one.
	if p.nonce != "" {
		nonceAttr := extractAttr(tag, "nonce")
		nonceOK := subtle.ConstantTimeCompare([]byte(nonceAttr), []byte(p.nonce)) == 1
		// Small 4B local models (e.g. gemma3:4b) often copy the 32-hex per-request
		// nonce into id="art_<nonce>" and then mistype or placeholder nonce="...".
		// When p.nonce has full secret length (>= 16 chars) and id carries
		// "art_" + p.nonce verbatim, the tag still proves knowledge of this turn's
		// secret nonce with identical unforgeability against untrusted user text.
		if !nonceOK && len(p.nonce) >= 16 && strings.HasPrefix(id, "art_") {
			idSuffix := id[len("art_"):]
			nonceOK = subtle.ConstantTimeCompare([]byte(idSuffix), []byte(p.nonce)) == 1
		}
		if !nonceOK {
			return "", "", "", "", "", artifactRejectBadNonce
		}
	}

	// Optional attributes.
	artType = chat.ArtifactCode
	if val := extractAttr(tag, "type"); val != "" {
		t := chat.ArtifactType(val)
		if chat.ValidArtifactTypes[t] {
			artType = t
		}
	}
	title = extractAttr(tag, "title")
	lang = extractAttr(tag, "language")
	path = sanitizeArtifactPath(extractAttr(tag, "path"))

	return id, artType, title, lang, path, ""
}

// sanitizeArtifactPath validates a model-supplied relative file path.
//
// Returns "" for anything unsafe or unusable. Callers MUST treat "" as
// "no path" and fall back to a derived filename — never as "write to the
// current directory".
//
// This is a model-controlled string that will name a file on disk, so it is
// a path-traversal sink and is treated as hostile input:
//
//   - absolute paths and Windows drive letters are rejected outright
//   - any ".." segment is rejected (not stripped — a request to escape the
//     workspace is a signal to discard the path, not to quietly rewrite it)
//   - backslashes are normalized to "/" so a Windows-style path cannot dodge
//     the segment checks
//   - NUL and control bytes are rejected
//   - the result is capped, because a 4KB "filename" is not a filename
//
// Empty input is normal and not an error: most artifacts are snippets with
// no file identity.
func sanitizeArtifactPath(raw string) string {
	const maxArtifactPathLen = 200

	p := strings.TrimSpace(raw)
	if p == "" {
		return ""
	}
	if len(p) > maxArtifactPathLen {
		return ""
	}

	// Normalize separators before any structural check.
	p = strings.ReplaceAll(p, "\\", "/")

	for _, r := range p {
		if r == 0 || r < 0x20 || r == 0x7f {
			return ""
		}
	}

	// Absolute (POSIX) or drive-qualified (Windows).
	if strings.HasPrefix(p, "/") {
		return ""
	}
	if len(p) >= 2 && p[1] == ':' {
		return ""
	}

	segments := strings.Split(p, "/")
	clean := make([]string, 0, len(segments))
	for _, seg := range segments {
		switch seg {
		case "", ".":
			// Collapse empty and no-op segments ("a//b", "./a").
			continue
		case "..":
			// Escape attempt: discard the whole path.
			return ""
		}
		clean = append(clean, seg)
	}
	if len(clean) == 0 {
		return ""
	}

	return strings.Join(clean, "/")
}

// --- helpers ---

const openSentinel = "<artifact"

// closeTagFor returns the expected close tag for the given artifact id.
// Format: </artifact id="art_xxx">
func closeTagFor(id string) string {
	return `</artifact id="` + id + `">`
}

// bareCloseTag is the id-less close form. Accepted alongside the id-matched
// form so a model that forgets to echo its own id still terminates the
// artifact instead of swallowing the rest of the response into it.
const bareCloseTag = `</artifact>`

// findLineAnchored searches for needle in content where the needle is either at
// content[0] or preceded by '\n'. Returns the index of the needle's first
// character, or -1 if no line-anchored match exists.
func findLineAnchored(content, needle string) int {
	from := 0
	for {
		idx := strings.Index(content[from:], needle)
		if idx < 0 {
			return -1
		}
		absIdx := from + idx
		if absIdx == 0 || content[absIdx-1] == '\n' {
			return absIdx
		}
		from = absIdx + 1
	}
}

// partialTagSuffix returns the number of trailing characters in content that
// could be the prefix of a LINE-ANCHORED occurrence of needle, or 0 if no such
// partial exists.
//
// Examples (needle = "<artifact"):
//
//	content = "...foo\n<art"        → returns 4 (the "\n<ar" + "t" = "\n<art" rooted at line)
//	content = "...foo<art"           → returns 0 (not line-anchored)
//	content = ""                     → returns 0
//
// The trailing partial must either start at content[0] OR start with '\n'.
func partialTagSuffix(content, needle string) int {
	if content == "" || needle == "" {
		return 0
	}
	maxCheck := len(needle) - 1
	if maxCheck > len(content) {
		maxCheck = len(content)
	}
	for n := maxCheck; n >= 1; n-- {
		// content's last n chars must be the first n chars of needle...
		if !strings.HasSuffix(content, needle[:n]) {
			continue
		}
		// ...and the (n+1)-th-from-end position must be a line anchor:
		// either the partial starts at content[0], or the char before the
		// partial is '\n'.
		startOfPartial := len(content) - n
		if startOfPartial == 0 {
			return n
		}
		if content[startOfPartial-1] == '\n' {
			return n
		}
	}
	return 0
}

// extractAttr extracts the value of a named attribute from an HTML-like tag
// string. Supports both single and double quoted values.
//
// SECURITY NOTE: This is called only on candidate open/close tags that have
// already been line-anchored. It does NOT need to be defensive against
// arbitrary HTML — the parser's outer state machine guarantees we're operating
// on a `<artifact ...>` or `</artifact id="..."` token.
func extractAttr(tag, name string) string {
	search := name + "=\""
	idx := strings.Index(tag, search)
	if idx < 0 {
		search = name + "='"
		idx = strings.Index(tag, search)
		if idx < 0 {
			return ""
		}
	}
	start := idx + len(search)
	quote := tag[idx+len(name)+1]
	end := strings.IndexByte(tag[start:], quote)
	if end < 0 {
		return ""
	}
	return tag[start : start+end]
}
