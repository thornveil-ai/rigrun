// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"regexp"
	"strings"
)

// BLOCKLIST MATCHING (P0-232)
//
// DefaultBlockedCommands and DefaultBlockedPatterns were matched with a bare
// strings.Contains over the whole command line. That is a substring blocklist
// over free text, and it is wrong as a CLASS, not as an instance: measured on a
// corpus of 89 commands a coding agent legitimately runs, 24 of them (27%) were
// refused. The loudest was the entry "at " -- the legacy task scheduler --
// which refused "cat", "stat", "what time is it", "cat Makefile" and every
// other command whose token happens to end in "at". "cat" is the single most
// common command an agent runs.
//
// The fix is NOT to delete entries. It is to match each entry the way its own
// shape says it should be matched. Every entry falls into exactly one of three
// classes, and the class is DERIVED from the entry text -- there is no
// hand-maintained parallel list that can drift out of sync with the blocklist:
//
//	Class C (command)  -- the entry is a bare program name, e.g. "at ", "shred",
//	                      "parted", "mkfs", "reboot". Matched as a WORD in the
//	                      unquoted part of the command line, so it still fires
//	                      in argument position (find . -exec shred) but not
//	                      inside another word ("cat", "departed") and not inside
//	                      a quoted string (grep -rn 'shred' docs/).
//
//	Class P (pipe-to-program) -- the entry ends in a shell metacharacter
//	                      followed by a bare program name, e.g. "| sh",
//	                      "|bash", "curl | bash". Matched as a substring that
//	                      must END on a word boundary, so "| sh" no longer
//	                      refuses "ls | sha256sum" or "cat f | shuf".
//
//	Class S (string)   -- everything else. These encode structure, not a name:
//	                      "rm -rf /", "> /dev/sd", "/etc/shadow", "PATH=",
//	                      "of=/dev/". Matched as a substring exactly as before,
//	                      except that an entry which STARTS with a word
//	                      character must also start on a word boundary -- that
//	                      is what stops "PATH=" refusing "GOPATH=/tmp go build"
//	                      and "nc -e" matching inside "sync -e".
//
// Deliberate prefix entries keep working because only class P gets a trailing
// boundary: "> /dev/sd" (class S) still matches "> /dev/sda", and "&& rm -r"
// still matches "&& rm -rf /home".
//
// TestBlocklistClassificationTable prints the full classification of both
// shipped lists so a reviewer can audit every entry rather than trusting this
// comment.

// bareCommandEntry matches an entry that names a program and nothing else.
// A trailing "." is allowed so that "mkfs." keeps covering mkfs.ext4.
var bareCommandEntry = regexp.MustCompile(`^[a-z][a-z0-9_+-]*\.?$`)

// pipeToProgramEntry matches an entry that ends in a shell metacharacter
// followed by a single bare program name ("| sh", "|bash", "curl | bash").
// The final segment may not contain a space, which is what keeps deliberate
// prefix entries such as "&& rm -r" and "; rm -rf" out of this class.
var pipeToProgramEntry = regexp.MustCompile(`[|;&]\s*[a-z][a-z0-9_-]*$`)

// blocklistClass is the matching strategy for one blocklist entry.
type blocklistClass int

const (
	classCommand     blocklistClass = iota // bare program name -> word match
	classPipeProgram                       // metachar + program -> bounded-right substring
	classString                            // structural fragment -> substring
)

func (c blocklistClass) String() string {
	switch c {
	case classCommand:
		return "C"
	case classPipeProgram:
		return "P"
	default:
		return "S"
	}
}

// classifyBlocklistEntry derives the matching strategy from the entry itself.
func classifyBlocklistEntry(entry string) blocklistClass {
	trimmed := strings.ToLower(strings.TrimSpace(entry))
	switch {
	case trimmed == "":
		return classString
	case bareCommandEntry.MatchString(trimmed):
		return classCommand
	case pipeToProgramEntry.MatchString(trimmed):
		return classPipeProgram
	default:
		return classString
	}
}

// isWordByte reports whether b can appear inside a shell word for boundary
// purposes. Deliberately NOT including "." or "/" so that "/etc/shadow" and
// "mkfs.ext4" still match at their natural boundaries.
func isWordByte(b byte) bool {
	return b == '_' ||
		(b >= 'a' && b <= 'z') ||
		(b >= 'A' && b <= 'Z') ||
		(b >= '0' && b <= '9')
}

// blankQuoted replaces the contents of single- and double-quoted spans with
// spaces, so that a blocklisted program name appearing as DATA inside a quoted
// argument is not mistaken for an invocation.
//
// It returns ok=false when the quoting is unbalanced. The caller must then use
// the full, unmodified command text: an unterminated quote is exactly the shape
// an evasion attempt takes, and the conservative answer is to match against
// everything. This is a fail-CLOSED branch, not a silent default.
func blankQuoted(s string) (string, bool) {
	out := make([]byte, len(s))
	var quote byte
	escaped := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		out[i] = c
		if escaped {
			escaped = false
			continue
		}
		switch {
		case c == '\\' && quote != '\'':
			escaped = true
		case quote == 0 && (c == '\'' || c == '"'):
			quote = c
		case quote != 0 && c == quote:
			quote = 0
		case quote != 0:
			out[i] = ' '
		}
	}
	if quote != 0 {
		return s, false
	}
	return string(out), true
}

// splitShellWords splits text into candidate program names. ".", "-", "_" and
// "+" stay inside a word so that "mkfs.ext4" and "go.mod" survive intact; "/"
// is a separator so that "/usr/sbin/mkfs.vfat" yields "mkfs.vfat".
func splitShellWords(text string) []string {
	return strings.FieldsFunc(text, func(r rune) bool {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
			return false
		case r == '.' || r == '-' || r == '_' || r == '+':
			return false
		default:
			return true
		}
	})
}

// hasCommandWord reports whether name appears as a standalone program name in
// words.
//
// allowSuffix enables the dotted-variant rule, so "mkfs" also matches
// "mkfs.ext4" and "reboot" also matches "reboot.exe". It is enabled ONLY for
// the command-position view: applied to every word on the line it would refuse
// "cat at.txt", which is the same defect this file exists to remove.
func hasCommandWord(words []string, name string, allowSuffix bool) bool {
	name = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(name)), ".")
	if name == "" {
		return false
	}
	prefix := name + "."
	for _, w := range words {
		lw := strings.ToLower(w)
		if lw == name || (allowSuffix && strings.HasPrefix(lw, prefix)) {
			return true
		}
	}
	return false
}

// containsBounded reports whether needle occurs in haystack, requiring a word
// boundary on the left when needle starts with a word character, and on the
// right when requireRight is set and needle ends with a word character.
func containsBounded(haystack, needle string, requireRight bool) bool {
	if needle == "" {
		return false
	}
	boundLeft := isWordByte(needle[0])
	boundRight := requireRight && isWordByte(needle[len(needle)-1])
	if !boundLeft && !boundRight {
		return strings.Contains(haystack, needle)
	}
	for off := 0; ; {
		i := strings.Index(haystack[off:], needle)
		if i < 0 {
			return false
		}
		i += off
		end := i + len(needle)
		okLeft := !boundLeft || i == 0 || !isWordByte(haystack[i-1])
		okRight := !boundRight || end == len(haystack) || !isWordByte(haystack[end])
		if okLeft && okRight {
			return true
		}
		off = i + 1
	}
}

// commandDelegators are tokens after which the NEXT token is still a program
// name, so the program in "sudo shred x" is not "sudo".
var commandDelegators = map[string]bool{
	"sudo": true, "doas": true, "pkexec": true, "env": true, "nohup": true,
	"nice": true, "ionice": true, "stdbuf": true, "command": true,
	"exec": true, "busybox": true, "toybox": true, "setsid": true,
	"xargs": true,
}

// isEnvAssignment reports whether a field is a leading VAR=value prefix.
func isEnvAssignment(field string) bool {
	eq := strings.IndexByte(field, '=')
	if eq <= 0 {
		return false
	}
	for i := 0; i < eq; i++ {
		c := field[i]
		if !isWordByte(c) {
			return false
		}
	}
	return true
}

// commandPositionWords returns the program name invoked at the start of each
// pipeline segment, with quote characters REMOVED rather than blanked.
//
// This is the backstop that keeps quoting from becoming an evasion. Blanking
// quoted spans (see blankQuoted) is what stops `grep -rn 'shred' docs/` being
// refused, but on its own it would also let `"shred" /dev/sda` through, because
// the shell concatenates and executes it. A quoted program name in COMMAND
// position is an invocation; a quoted program name in argument position is
// data. This function sees the former.
func commandPositionWords(s string) []string {
	var out []string
	var fields []string
	var cur strings.Builder
	var quote byte
	escaped := false
	expectCommand := true

	flush := func() {
		if cur.Len() > 0 {
			fields = append(fields, cur.String())
			cur.Reset()
		}
	}
	endSegment := func() {
		flush()
		for _, f := range fields {
			if !expectCommand {
				break
			}
			if isEnvAssignment(f) || strings.HasPrefix(f, "-") {
				continue
			}
			base := f
			if i := strings.LastIndexAny(base, `/\`); i >= 0 {
				base = base[i+1:]
			}
			if base == "" {
				continue
			}
			out = append(out, base)
			if !commandDelegators[base] {
				expectCommand = false
			}
		}
		fields = nil
		expectCommand = true
	}

	for i := 0; i < len(s); i++ {
		c := s[i]
		if escaped {
			cur.WriteByte(c)
			escaped = false
			continue
		}
		switch {
		case c == '\\' && quote != '\'':
			// Keep the backslash in the word. On Windows it is the PATH
			// SEPARATOR, not an escape: dropping it turned
			// `"C:\tools\shred.exe"` into `C:toolsshred.exe`, whose base name
			// is not "shred", and the command-position backstop missed it.
			cur.WriteByte(c)
			escaped = true
		case quote == 0 && (c == '\'' || c == '"'):
			quote = c
		case quote != 0 && c == quote:
			quote = 0
		case quote != 0:
			cur.WriteByte(c)
		case c == '|' || c == ';' || c == '&' || c == '\n' ||
			c == '(' || c == ')' || c == '{' || c == '}':
			endSegment()
		case c == ' ' || c == '\t':
			flush()
		default:
			cur.WriteByte(c)
		}
	}
	endSegment()
	return out
}

// blocklistScan holds the three views of a command that entry matching needs.
// Build it once per validation, not once per entry.
type blocklistScan struct {
	full     string   // normalized, lowercased command line
	unquoted string   // same line with quoted spans blanked (P0-264)
	words    []string // program-name candidates from the UNQUOTED text
	invoked  []string // program names in command position, quotes removed
}

func newBlocklistScan(normalizedLower string) blocklistScan {
	unquoted, balanced := blankQuoted(normalizedLower)
	if !balanced {
		// Fail closed: unbalanced quoting is the shape an evasion takes, so
		// match against everything rather than guessing where the quote ends.
		unquoted = normalizedLower
	}
	return blocklistScan{
		full:     normalizedLower,
		unquoted: unquoted,
		words:    splitShellWords(unquoted),
		invoked:  commandPositionWords(normalizedLower),
	}
}

// invokedPrograms returns the program names in command position of cmd. It is
// the shared primitive behind both the class C blocklist match and the
// eval-builtin check in bash.go -- a builtin such as "source" or "command" is
// only a builtin when it is the thing being run.
func invokedPrograms(cmd string) []string {
	return commandPositionWords(strings.ToLower(cmd))
}

// matchesCommandShape reports whether a DefaultCommandShapeBlocks entry fires.
//
// P0-264. Two conditions, both required, and the reason each is there is in the
// DefaultCommandShapeBlocks comment in bash.go:
//
//  1. the entry's first word is a program or shell keyword in COMMAND POSITION
//     on this line -- so `grep -rn 'chown -R' docs/` runs grep, not chown;
//  2. the entry appears in the UNQUOTED view -- so `echo "npm install -g"` is
//     text rather than an invocation.
//
// Unlike blocklistScan.matches this takes no class: the entries here are a
// deliberate, hand-reviewed policy list rather than a derived class, because
// which entries should be scoped is a judgement about what the entry MEANS and
// cannot be read off its syntax. `rm -rf /` and `chown -R` have the same shape
// and opposite answers.
//
// It returns false for a malformed entry (empty, or no leading bare word)
// rather than falling back to a substring match: a fallback here would silently
// restore the exact behaviour this function exists to remove.
func (s blocklistScan) matchesCommandShape(entry CommandShapeBlock) bool {
	lower := strings.ToLower(strings.TrimSpace(entry.Phrase))
	if lower == "" {
		return false
	}
	head := lower
	if i := strings.IndexAny(head, " \t"); i > 0 {
		head = head[:i]
	}
	// The leading word must itself be a bare name; anything else means the
	// entry does not have the shape this matcher assumes.
	if !bareCommandEntry.MatchString(head) {
		return false
	}
	if !hasCommandWord(s.invoked, head, true) {
		return false
	}
	if !containsBounded(s.unquoted, lower, false) {
		return false
	}
	if entry.SystemTargetOnly && !s.namesSystemTarget() {
		return false
	}
	return true
}

// namesSystemTarget reports whether the line names a path outside the working
// directory.
//
// P0-264. `chown -R`'s own comment said "Recursive ownership change on system
// dirs" and the entry checked no directory at all, so it refused
// `chown -R jesse ./myproject`. This is the check the comment always described.
//
// FAIL CLOSED, and the three closed branches are the interesting part:
//
//   - an unexpanded `$VAR` or `%VAR%` counts as a system target, because this
//     process cannot know what the shell will expand it to and a guess would be
//     a permission;
//   - any `..` counts, because a relative path that climbs is not scoped to the
//     working directory in any useful sense;
//   - `~` counts, because the home directory is not the working directory.
//
// It reads the UNQUOTED view: a system path inside quotes is still passed to
// the program by the shell, but this predicate only ever NARROWS a match that
// the two primary conditions already made, so reading the unquoted view here
// cannot let a quoted invocation through that the phrase check did not already
// accept.
func (s blocklistScan) namesSystemTarget() bool {
	for _, f := range strings.Fields(s.unquoted) {
		if f == "" || strings.HasPrefix(f, "-") {
			continue
		}
		switch {
		case strings.Contains(f, ".."):
			return true
		case strings.HasPrefix(f, "/"), strings.HasPrefix(f, "\\"):
			return true
		case strings.HasPrefix(f, "~"):
			return true
		case strings.Contains(f, "$"), strings.Contains(f, "%"):
			return true
		case len(f) >= 3 && f[1] == ':' && (f[2] == '/' || f[2] == '\\') &&
			((f[0] >= 'a' && f[0] <= 'z') || (f[0] >= 'A' && f[0] <= 'Z')):
			return true
		}
	}
	return false
}

// matches reports whether one blocklist entry fires against the scanned command.
func (s blocklistScan) matches(entry string) bool {
	lower := strings.ToLower(entry)
	switch classifyBlocklistEntry(entry) {
	case classCommand:
		return hasCommandWord(s.words, lower, false) ||
			hasCommandWord(s.invoked, lower, true)
	case classPipeProgram:
		return containsBounded(s.full, lower, true)
	default:
		return containsBounded(s.full, lower, false)
	}
}
