// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package auditrecord is the ONE definition of the audit record on disk: the
// field set, the escaping, the column order, and the signature suffix.
//
// # Why this is a package of its own (P0-31)
//
// It used to live in internal/security, next to the logger that writes it.
// That was fine while the only reader was the writer. It stopped being fine
// when the second reader turned out to be internal/security/audit -- the AU-6
// Reviewer -- which internal/security IMPORTS (for the owner-only file
// permission primitives) and therefore cannot be imported BY. Unable to reach
// the real parser, the Reviewer grew its own: strings.Split on a bare "|",
// against the eight-column layout the logger deleted in P0-29 used to write. On
// every record written since the user column was added it read the user as the
// tier and everything after it one column out, and on any record containing an
// escaped pipe it split a field in half.
//
// Putting the parser in internal/security/audit instead would have fixed the
// Reviewer and left the format defined in two packages -- parse here, render
// and sign there. That is the exact arrangement P0-29 deleted, and it had
// already drifted once (nine columns from one renderer, eight from the other).
// So the format moved DOWN, below both: internal/security renders and signs
// with it, internal/security/audit parses with it, and neither can drift from
// the other because there is only one of it.
//
// AU-3 (Content of Audit Records) is the control this file implements.
package auditrecord

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// EVENT

// Event is a single audit record.
type Event struct {
	Timestamp time.Time         `json:"timestamp"`
	EventType string            `json:"event_type"`
	SessionID string            `json:"session_id"`
	UserID    string            `json:"user_id,omitempty"` // AU-3: User identity for attribution
	Tier      string            `json:"tier,omitempty"`
	Query     string            `json:"query,omitempty"` // Truncated/redacted
	Tokens    int               `json:"tokens,omitempty"`
	Cost      float64           `json:"cost_cents,omitempty"`
	Success   bool              `json:"success"`
	Error     string            `json:"error,omitempty"`
	Metadata  map[string]string `json:"metadata,omitempty"`
}

// RECORD FORMAT (AU-3: Content of Audit Records)
//
// One event is exactly one physical line, pipe-delimited:
//
//	<ts> | <event_type> | <session> | <user> | <tier> | <query> | <tokens> | <cost> | <status>[ | <metadata>]
//
// WHY THIS SHAPE AND NOT JSON LINES. The ~25,000 records already in
// ~/.rigrun/audit.log and its twelve rotated archives are in the nine-column
// form above, they are covered by the HMAC chain, and the requirement is that
// they stay readable and stay valid. Reformatting the record to JSON would
// have orphaned every one of them, so the columns are unchanged and the fix is
// additive: a tenth column carrying Metadata, present only when there IS
// metadata. A record with no metadata renders byte-for-byte as it did before,
// which is the strongest backward-compatibility statement available.
//
// WHY METADATA IS JSON INSIDE THAT COLUMN. Metadata is a map, so it needs a
// deterministic order -- the same event must render the same bytes every time
// or its signature is not reproducible -- and it needs to survive values
// carrying '=', ',' or spaces. encoding/json gives both: Go sorts map keys when
// marshalling, and the result stays greppable. `grep classification audit.log`
// hits `"classification":"CUI"`, which is the AC-4 question a human actually
// asks of this file.
//
// DELIMITER SAFETY. Every rendered value goes through Escape, so a literal '|'
// inside a query, an error string or a metadata value becomes an escaped pipe
// and the three-byte separator " | " can only ever be a separator. CR and LF
// are escaped too, so one event cannot become two lines and no value can forge
// a record boundary or a trailing signature suffix of its own. That also makes
// the record round-trip: Parse reverses the escaping exactly for anything
// written in this format.
//
// Escaping is per field, before assembly, so the bytes that get signed are the
// bytes on disk.

// FieldSep separates columns in an audit record.
const FieldSep = " | "

// LegacySignatureSuffix is the LEGACY per-line signature suffix. Records
// written before the chain and the line were unified carry it. It is still
// verified -- those records must not be retroactively invalidated -- but a line
// marked this way makes no claim about the chain.
const LegacySignatureSuffix = " | SIG="

// ChainSuffix marks a record whose suffix is BOTH its per-line content
// signature AND the EventHash the chain stores for it.
const ChainSuffix = " | CHAIN="

// Escape makes a value safe to sit between FieldSep columns and reversible by
// Unescape. Backslash is escaped first, which is what makes the mapping
// unambiguous.
func Escape(s string) string {
	if !strings.ContainsAny(s, "\\|\r\n") {
		return s
	}
	var b strings.Builder
	b.Grow(len(s) + 8)
	for _, r := range s {
		switch r {
		case '\\':
			b.WriteString(`\\`)
		case '|':
			b.WriteString(`\|`)
		case '\r':
			b.WriteString(`\r`)
		case '\n':
			b.WriteString(`\n`)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

// Unescape reverses Escape.
//
// Exact for records written in the current format. For a legacy record written
// before escaping existed it is best-effort: such a record can contain an
// unescaped backslash and there is no way to tell a Windows path written in
// 2026 from an escaped newline. Sequences this package never emits are
// therefore preserved verbatim rather than dropped, so nothing is silently
// lost.
func Unescape(s string) string {
	if !strings.Contains(s, `\`) {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		if s[i] != '\\' || i+1 >= len(s) {
			b.WriteByte(s[i])
			continue
		}
		switch s[i+1] {
		case '\\':
			b.WriteByte('\\')
		case '|':
			b.WriteByte('|')
		case 'r':
			b.WriteByte('\r')
		case 'n':
			b.WriteByte('\n')
		default:
			// Not a sequence we emit: keep both bytes as they were.
			b.WriteByte('\\')
			b.WriteByte(s[i+1])
			i++
			continue
		}
		i++
	}
	return b.String()
}

// renderMetadata renders Metadata as the tenth column, or "" when there is
// none. Go sorts map keys when marshalling, which is what makes the record
// reproducible and therefore signable.
func renderMetadata(m map[string]string) (string, error) {
	if len(m) == 0 {
		return "", nil
	}
	data, err := json.Marshal(m)
	if err != nil {
		return "", fmt.Errorf("audit metadata cannot be rendered: %w", err)
	}
	return string(data), nil
}

// Render returns the canonical single-line form of the event: exactly the bytes
// the logger writes to disk and exactly the bytes the HMAC chain covers.
//
// It returns an error rather than a partial record. An audit record that
// silently omits a field is the defect this replaces, so a record that cannot
// be rendered in full is not written at all -- Log turns this error into an
// AU-5 audit failure.
func (e *Event) Render() (string, error) {
	metadata, err := renderMetadata(e.Metadata)
	if err != nil {
		return "", err
	}

	query := ""
	if e.Query != "" {
		query = `"` + Escape(e.Query) + `"`
	}

	tokens := ""
	if e.Tokens > 0 {
		tokens = fmt.Sprintf("%d", e.Tokens)
	}

	cost := ""
	if e.Cost > 0 {
		cost = fmt.Sprintf("%.2f", e.Cost)
	}

	status := "SUCCESS"
	if !e.Success {
		if e.Error != "" {
			status = "ERROR: " + Escape(e.Error)
		} else {
			status = "FAILURE"
		}
	}

	// AU-3: attribution. "-" states that the caller supplied no identity,
	// which a blank column does not.
	userID := e.UserID
	if userID == "" {
		userID = "-"
	}

	fields := []string{
		e.Timestamp.Format("2006-01-02 15:04:05"),
		Escape(e.EventType),
		Escape(e.SessionID),
		Escape(userID),
		Escape(e.Tier),
		query,
		tokens,
		cost,
		status,
	}
	// The tenth column exists only when there is metadata, so records without
	// any are byte-identical to the pre-metadata format.
	if metadata != "" {
		fields = append(fields, Escape(metadata))
	}
	return strings.Join(fields, FieldSep), nil
}

// ToLogLine formats the event as a single log line.
//
// Retained for callers that cannot handle an error. The only way Render fails
// is a metadata value encoding/json refuses, which map[string]string cannot
// produce; if it somehow does, this returns a string that is deliberately not a
// valid record, so it fails parsing and verification loudly instead of looking
// like a well-formed event with fields missing.
func (e *Event) ToLogLine() string {
	line, err := e.Render()
	if err != nil {
		return "AUDIT_RECORD_RENDER_FAILURE " + err.Error()
	}
	return line
}

// ToJSON formats the event as JSON.
func (e *Event) ToJSON() (string, error) {
	data, err := json.Marshal(e)
	if err != nil {
		return "", err
	}
	return string(data), nil
}

// Split separates a written audit line into its canonical record content and
// its signature suffix. chainLinked reports whether that suffix is also the
// record's chain EventHash (CHAIN=) rather than a legacy per-line signature
// (SIG=). A line with neither is returned whole with an empty signature.
func Split(line string) (content, signature string, chainLinked bool) {
	if i := strings.LastIndex(line, ChainSuffix); i >= 0 {
		return line[:i], line[i+len(ChainSuffix):], true
	}
	if i := strings.LastIndex(line, LegacySignatureSuffix); i >= 0 {
		return line[:i], line[i+len(LegacySignatureSuffix):], false
	}
	return line, "", false
}

// Parse parses a rendered audit record back into an Event.
//
// This is the round-trip half of Render, and it is what lets a reviewer -- or
// VerifyChainAgainstLog -- work from audit.log alone instead of trusting a
// separate structure. Any per-line signature suffix is stripped first.
// Timestamps are second-resolution on the wire, so the parsed Timestamp is
// truncated to the second; every other field round-trips exactly for records
// written in the current format.
func Parse(line string) (*Event, error) {
	content, _, _ := Split(line)
	if strings.TrimSpace(content) == "" {
		return nil, fmt.Errorf("empty audit record")
	}

	fields := strings.Split(content, FieldSep)
	if len(fields) < 9 {
		return nil, fmt.Errorf("audit record has %d columns, want at least 9: %q", len(fields), content)
	}

	ts, err := parseTimestamp(fields[0])
	if err != nil {
		return nil, err
	}

	event := &Event{
		Timestamp: ts,
		EventType: Unescape(fields[1]),
		SessionID: Unescape(fields[2]),
		UserID:    Unescape(fields[3]),
		Tier:      Unescape(fields[4]),
	}
	if event.UserID == "-" {
		event.UserID = ""
	}

	if err := parseTail(event, fields[5:]); err != nil {
		return nil, err
	}
	return event, nil
}

// ParseLegacyEightColumn parses the EIGHT-column record the second audit logger
// deleted in P0-29 used to write:
//
//	<ts> | <event_type> | <session> | <tier> | <query> | <tokens> | <cost> | <status>
//
// There are 3,002 of these in the real ~/.rigrun/audit.log -- ten percent of
// the file -- and the AU-6 Reviewer has always been able to read them. Parse
// deliberately refuses them, because against the current layout an eight-column
// record would be read as if column four were a user; that refusal is pinned by
// TestLegacyRecordsRemainReadableAndValid and stays. This is the other half of
// that decision rather than a softening of it: the column COUNT tells the two
// layouts apart with no ambiguity, so a caller that has already counted eight
// can ask for the old meaning explicitly and get it. Nothing writes this shape
// any more; it exists to read what is already on disk.
//
// The known limit: the old renderer did not escape, so an eight-column record
// whose query contained a literal " | " is on disk as nine or more columns and
// is indistinguishable from a current record. That is a property of the bytes
// that were written, not of this function, and no reader can recover it.
func ParseLegacyEightColumn(line string) (*Event, error) {
	content, _, _ := Split(line)
	if strings.TrimSpace(content) == "" {
		return nil, fmt.Errorf("empty audit record")
	}

	fields := strings.Split(content, FieldSep)
	if len(fields) != 8 {
		return nil, fmt.Errorf("audit record has %d columns, want exactly 8 for the legacy layout: %q", len(fields), content)
	}

	ts, err := parseTimestamp(fields[0])
	if err != nil {
		return nil, err
	}

	// No user column existed, so UserID stays empty. Saying nothing about who
	// caused the event is the truth about a record written before the product
	// recorded it.
	event := &Event{
		Timestamp: ts,
		EventType: Unescape(fields[1]),
		SessionID: Unescape(fields[2]),
		Tier:      Unescape(fields[3]),
	}

	if err := parseTail(event, fields[4:]); err != nil {
		return nil, err
	}
	return event, nil
}

func parseTimestamp(field string) (time.Time, error) {
	ts, err := time.ParseInLocation("2006-01-02 15:04:05", field, time.Local)
	if err != nil {
		return time.Time{}, fmt.Errorf("audit record has an unparseable timestamp %q: %w", field, err)
	}
	return ts, nil
}

// parseTail reads the columns from <query> onward, which are identical in both
// layouts. tail[0] is the query; tail[4], when present, is the metadata.
func parseTail(event *Event, tail []string) error {
	if q := tail[0]; len(q) >= 2 && strings.HasPrefix(q, `"`) && strings.HasSuffix(q, `"`) {
		event.Query = Unescape(q[1 : len(q)-1])
	} else if q != "" {
		event.Query = Unescape(q)
	}

	if tail[1] != "" {
		if _, err := fmt.Sscanf(tail[1], "%d", &event.Tokens); err != nil {
			return fmt.Errorf("audit record has an unparseable token count %q: %w", tail[1], err)
		}
	}
	if tail[2] != "" {
		if _, err := fmt.Sscanf(tail[2], "%f", &event.Cost); err != nil {
			return fmt.Errorf("audit record has an unparseable cost %q: %w", tail[2], err)
		}
	}

	switch status := tail[3]; {
	case status == "SUCCESS":
		event.Success = true
	case status == "FAILURE":
		event.Success = false
	case strings.HasPrefix(status, "ERROR: "):
		event.Success = false
		event.Error = Unescape(strings.TrimPrefix(status, "ERROR: "))
	default:
		return fmt.Errorf("audit record has an unrecognised status %q", status)
	}

	if len(tail) > 4 && tail[4] != "" {
		metadata := map[string]string{}
		if err := json.Unmarshal([]byte(Unescape(tail[4])), &metadata); err != nil {
			return fmt.Errorf("audit record has unparseable metadata %q: %w", tail[4], err)
		}
		event.Metadata = metadata
	}
	return nil
}
