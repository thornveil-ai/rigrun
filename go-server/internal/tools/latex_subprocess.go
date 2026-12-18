// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package tools

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
	"unicode"
)

// P1-29: A LATEX DOCUMENT MUST NOT BE ABLE TO SPAWN A SHELL
//
// code_interpreter blocks os.system, os.popen, os.exec*, eval, exec, pickle and
// every network-capable import, and then permits subprocess so that document
// generation can compile a .tex file. The permission was granted on the command
// NAME alone: whatever string literal appeared first inside the call had to be
// in whitelistedSubprocessCommands, and nothing else about the call was looked
// at. Three separate escapes fell out of that, all confirmed by execution on
// this machine against MiKTeX 25.12:
//
//  1. `pdflatex -shell-escape doc.tex` passed, and \write18 inside doc.tex then
//     ran an arbitrary command. Without the flag the same document is inert
//     ("restricted \write18 enabled"); with it, "\write18 enabled" and the
//     command runs. The whitelist never saw the flag.
//
//  2. latexmk was on the list. It is a Perl program: `latexmk -e "<perl>"` runs
//     that Perl, and -pdflatex="<anything>" replaces the engine command line.
//     Whitelisting its name whitelists an interpreter, so it is off the list.
//
//  3. Only the FIRST recognisable call was checked. `subprocess.run(evil_list)`
//     does not match the "literal command" shape at all, so it contributed no
//     entry to the match list and was never rejected — a script that made one
//     literal pdflatex call could then run anything it liked. That is also why
//     banning a flag by its text is not sufficient on its own: an argument list
//     assembled at runtime never contains the banned text in the source.
//
// The rules below are therefore three layers, and all three are needed:
//
//   - the command must be whitelisted (unchanged);
//   - EVERY argument of EVERY subprocess call must be a string literal, and the
//     only keyword arguments permitted are a short list of inert ones. Anything
//     computed is refused, because an argument this validator cannot read is an
//     argument it cannot vouch for;
//   - the source may not contain the constructs that turn a TeX run into a
//     shell, whether they appear in argv or inside the document body.
//
// Everything here refuses loudly. There is no "strip the flag and carry on"
// path: silently rewriting a caller's command line would mean the caller's next
// document compiles differently for reasons nothing reported.

// latexEngines are the whitelisted commands whose ARGUMENTS can turn a document
// into a shell. Kept separate from the whitelist so that adding an engine and
// forgetting its flag rules is not possible: the flag rules apply to every
// whitelisted command, and this list only exists to name them in errors.
var latexEngines = []string{"pdflatex", "xelatex", "lualatex"}

// shellEscapeFlagPatterns are the argv flags that enable shell escape.
//
// Matched against the whole source rather than only against parsed argv,
// because a flag can also reach the engine through a .latexmkrc, a texmf.cnf
// line, or a string the script writes to a file. The preceding-character class
// keeps "--shell-escape" from matching inside a longer word while still
// matching at a quote, bracket, comma or line start.
var shellEscapeFlagPatterns = []*regexp.Regexp{
	// -shell-escape / --shell-escape
	regexp.MustCompile(`(?i)(?:^|[\s"'` + "`" + `\[(,=])--?shell-escape\b`),
	// -enable-write18 / --enable-write18 (the MiKTeX spelling)
	regexp.MustCompile(`(?i)(?:^|[\s"'` + "`" + `\[(,=])--?enable-write18\b`),
	// -cnf-line="shell_escape=t" sets the same thing through kpathsea.
	regexp.MustCompile(`(?i)(?:^|[\s"'` + "`" + `\[(,=])--?cnf-line\b`),
	// shell_escape=t / shell_escape = 1 anywhere: texmf.cnf, .latexmkrc, env.
	regexp.MustCompile(`(?i)\bshell_escape\s*=\s*[t1y]`),
}

// shellEscapeSourcePatterns are the document-side constructs that USE shell
// escape once it is enabled.
//
// These are refused even though the flags above are refused too. Belt and
// braces is the point: "restricted" shell escape is not "no execution" — it is
// execution limited to a list of programs the TeX distribution chooses, and
// that list is a property of the installation, not of this code. A document in
// a document-generation pipeline has no legitimate reason to invoke any
// program, so the constructs that invoke one are refused outright.
var shellEscapeSourcePatterns = []*regexp.Regexp{
	// \write18{...}, \immediate\write18{...}, \write 18{...}
	regexp.MustCompile(`\\write\s*18`),
	// \ShellEscape{...} and the shellesc package that provides it
	regexp.MustCompile(`\\ShellEscape\b`),
	regexp.MustCompile(`(?i)\\(?:usepackage|RequirePackage)\s*(?:\[[^\]]*\])?\s*\{[^}]*\bshellesc\b`),
	// lualatex's Lua hooks. \directlua reaches os.execute and io.popen.
	regexp.MustCompile(`\\(?:directlua|latelua|luaescapestring|luadirect)\b`),
	regexp.MustCompile(`(?i)\bio\.popen\s*\(`),
	// \input{|"cmd"} / \openin\file=|"cmd": TeX's pipe syntax, which is shell
	// escape by another spelling.
	regexp.MustCompile(`\\(?:input|include|openin|read)\s*[^\S\n]*[{=]?\s*\|`),
}

// subprocessCallStart finds the opening parenthesis of a subprocess call.
var subprocessCallStart = regexp.MustCompile(`\bsubprocess\.(run|call|check_call|check_output|Popen)\s*\(`)

// subprocessAllowedKwargs is the complete set of keyword arguments a script may
// pass. It is an allowlist for the same reason the ACL checks elsewhere are:
// anything omitted from a blocklist is permitted, and the interesting kwargs
// here are exactly the ones nobody would think to enumerate — shell, env,
// executable, preexec_fn, restore_signals.
var subprocessAllowedKwargs = map[string]bool{
	"check":              true,
	"capture_output":     true,
	"text":               true,
	"timeout":            true,
	"stdout":             true,
	"stderr":             true,
	"stdin":              true,
	"encoding":           true,
	"errors":             true,
	"universal_newlines": true,
}

// subprocessAllowedConstants are the only non-literal values a permitted
// keyword argument may take.
var subprocessAllowedConstants = map[string]bool{
	"True":               true,
	"False":              true,
	"None":               true,
	"subprocess.PIPE":    true,
	"subprocess.DEVNULL": true,
	"subprocess.STDOUT":  true,
}

// validateSubprocessCalls is the gate on every subprocess call in the script.
//
// It replaces a regex that scanned for calls it recognised and ignored the
// rest. The difference matters more than the flag rules do: a validator that
// only inspects the calls it can parse approves the calls it cannot.
func (e *CodeInterpreterExecutor) validateSubprocessCalls(code string) error {
	sites := subprocessCallStart.FindAllStringIndex(code, -1)
	if len(sites) == 0 {
		// subprocess imported but nothing this validator can read calls it —
		// an alias (sp = subprocess), a `from subprocess import run`, or a
		// getattr. Refuse rather than approve an invocation shape we cannot see.
		return fmt.Errorf("subprocess imported but no readable subprocess.run/call/Popen call found " +
			"(call it as subprocess.run([...]) with literal arguments)")
	}

	for _, site := range sites {
		openParen := site[1] - 1
		inner, err := callArguments(code, openParen)
		if err != nil {
			return fmt.Errorf("subprocess call could not be parsed, so it cannot be approved: %w", err)
		}
		if err := validateOneSubprocessCall(inner); err != nil {
			return err
		}
	}
	return nil
}

// validateOneSubprocessCall checks a single call's argument text.
func validateOneSubprocessCall(inner string) error {
	args := splitTopLevel(inner)
	if len(args) == 0 {
		return fmt.Errorf("subprocess called with no command")
	}

	command, rest, err := commandFromFirstArgument(args[0])
	if err != nil {
		return err
	}
	if err := requireWhitelistedCommand(command); err != nil {
		return err
	}
	// Every remaining element of the argv list is a literal by construction of
	// commandFromFirstArgument; check them for engine flags that this
	// validator refuses even in isolation.
	for _, a := range rest {
		if strings.HasPrefix(a, "-") {
			if err := requirePermittedEngineFlag(command, a); err != nil {
				return err
			}
		}
	}

	for _, arg := range args[1:] {
		name, value, ok := strings.Cut(arg, "=")
		name = strings.TrimSpace(name)
		value = strings.TrimSpace(value)
		if !ok || !isIdentifier(name) {
			return fmt.Errorf("subprocess accepts one positional argument (the command); " +
				"everything else must be a permitted keyword argument")
		}
		if !subprocessAllowedKwargs[name] {
			return fmt.Errorf("subprocess keyword argument not allowed: %s (allowed: %s)",
				name, sortedKeys(subprocessAllowedKwargs))
		}
		if _, isLiteral := stringLiteralValue(value); isLiteral {
			continue
		}
		if subprocessAllowedConstants[value] || isNumeric(value) {
			continue
		}
		return fmt.Errorf("subprocess keyword argument %s must be a literal, got %q", name, value)
	}
	return nil
}

// commandFromFirstArgument reads the command out of the first positional
// argument and returns it with the remaining argv elements.
//
// Both call shapes are accepted: a list of literals, and a bare string naming
// one executable. Anything else — a name, an f-string, a concatenation, a
// comprehension — is refused, because the validator cannot know what it will
// evaluate to and "probably fine" is not a security property.
func commandFromFirstArgument(arg string) (string, []string, error) {
	arg = strings.TrimSpace(arg)

	if strings.HasPrefix(arg, "[") && strings.HasSuffix(arg, "]") ||
		strings.HasPrefix(arg, "(") && strings.HasSuffix(arg, ")") {
		elements := splitTopLevel(arg[1 : len(arg)-1])
		values := make([]string, 0, len(elements))
		for _, el := range elements {
			el = strings.TrimSpace(el)
			if el == "" {
				continue // trailing comma
			}
			v, ok := stringLiteralValue(el)
			if !ok {
				return "", nil, fmt.Errorf("every subprocess argument must be a string literal; "+
					"%q is computed at runtime, so its value cannot be checked", el)
			}
			values = append(values, v)
		}
		if len(values) == 0 {
			return "", nil, fmt.Errorf("subprocess called with an empty command list")
		}
		return values[0], values[1:], nil
	}

	v, ok := stringLiteralValue(arg)
	if !ok {
		return "", nil, fmt.Errorf("the subprocess command must be a string literal or a list of "+
			"string literals; %q is computed at runtime, so its value cannot be checked", arg)
	}
	return v, nil, nil
}

// requireWhitelistedCommand is the original check, kept verbatim in intent: the
// basename, minus a .exe suffix, must be on the list.
func requireWhitelistedCommand(command string) error {
	base := strings.TrimSuffix(filepath.Base(command), ".exe")
	for _, wl := range whitelistedSubprocessCommands {
		if strings.EqualFold(base, wl) {
			return nil
		}
	}
	return fmt.Errorf("subprocess command not allowed: %s (allowed: %s)",
		command, strings.Join(whitelistedSubprocessCommands, ", "))
}

// requirePermittedEngineFlag refuses the flags that hand a TeX engine a shell.
//
// The flag patterns are also applied to the whole source by validateCode; this
// second pass exists so the error names the call that carried the flag rather
// than reporting a pattern match somewhere in the file.
func requirePermittedEngineFlag(command, flag string) error {
	for _, p := range shellEscapeFlagPatterns {
		if p.MatchString(" " + flag) {
			return fmt.Errorf("%s may not be run with %s: it enables \\write18, which is arbitrary "+
				"command execution from inside the document", filepath.Base(command), flag)
		}
	}
	return nil
}

// PYTHON SOURCE SCANNING
//
// Small hand-written scanners rather than a Python parser. They exist to answer
// one question — "is this token something whose value I can read from the
// source?" — and every answer they cannot give confidently is "no", which the
// callers turn into a refusal.

// callArguments returns the text between openParen and its matching close,
// respecting string literals so that a bracket inside a filename does not end
// the call early.
func callArguments(code string, openParen int) (string, error) {
	depth := 0
	i := openParen
	for i < len(code) {
		c := code[i]
		switch c {
		case '\'', '"':
			end, err := skipStringLiteral(code, i)
			if err != nil {
				return "", err
			}
			i = end
			continue
		case '#':
			// A comment runs to end of line and cannot contain code.
			for i < len(code) && code[i] != '\n' {
				i++
			}
			continue
		case '(', '[', '{':
			depth++
		case ')', ']', '}':
			depth--
			if depth == 0 {
				return code[openParen+1 : i], nil
			}
		}
		i++
	}
	return "", fmt.Errorf("unterminated call starting at offset %d", openParen)
}

// skipStringLiteral returns the index just past the literal starting at i,
// handling triple quotes and backslash escapes.
func skipStringLiteral(code string, i int) (int, error) {
	quote := code[i]
	triple := strings.HasPrefix(code[i:], strings.Repeat(string(quote), 3))
	if triple {
		closer := strings.Repeat(string(quote), 3)
		end := strings.Index(code[i+3:], closer)
		if end < 0 {
			return 0, fmt.Errorf("unterminated triple-quoted string at offset %d", i)
		}
		return i + 3 + end + 3, nil
	}
	j := i + 1
	for j < len(code) {
		switch code[j] {
		case '\\':
			j += 2
			continue
		case quote:
			return j + 1, nil
		case '\n':
			return 0, fmt.Errorf("unterminated string at offset %d", i)
		}
		j++
	}
	return 0, fmt.Errorf("unterminated string at offset %d", i)
}

// splitTopLevel splits an argument list on commas that are not inside a nested
// bracket or a string.
func splitTopLevel(s string) []string {
	var out []string
	depth := 0
	start := 0
	i := 0
	for i < len(s) {
		switch s[i] {
		case '\'', '"':
			end, err := skipStringLiteral(s, i)
			if err != nil {
				// Unreadable input: hand the whole thing back as one token so
				// the caller refuses it rather than splitting it into pieces
				// that happen to look benign.
				return []string{s}
			}
			i = end
			continue
		case '(', '[', '{':
			depth++
		case ')', ']', '}':
			depth--
		case ',':
			if depth == 0 {
				out = append(out, strings.TrimSpace(s[start:i]))
				start = i + 1
			}
		}
		i++
	}
	if tail := strings.TrimSpace(s[start:]); tail != "" {
		out = append(out, tail)
	}
	return out
}

// stringLiteralValue reports whether tok is exactly ONE string literal, and
// returns its contents.
//
// An r-prefix and a b-prefix are accepted because they change how the literal
// is read, not whether it can be read. An f-prefix is refused: an f-string is
// an expression. A concatenation of two literals is refused too — Python folds
// it, but accepting folded concatenation is the first step toward accepting
// "-shell" + "-escape".
func stringLiteralValue(tok string) (string, bool) {
	tok = strings.TrimSpace(tok)
	prefix := 0
	for prefix < len(tok) && tok[prefix] != '\'' && tok[prefix] != '"' {
		switch tok[prefix] {
		case 'r', 'R', 'b', 'B':
			prefix++
		default:
			return "", false
		}
	}
	if prefix >= len(tok) || prefix > 2 {
		return "", false
	}
	end, err := skipStringLiteral(tok, prefix)
	if err != nil || end != len(tok) {
		return "", false
	}
	quote := tok[prefix]
	if strings.HasPrefix(tok[prefix:], strings.Repeat(string(quote), 3)) {
		return tok[prefix+3 : end-3], true
	}
	return tok[prefix+1 : end-1], true
}

func isIdentifier(s string) bool {
	if s == "" {
		return false
	}
	for i, r := range s {
		if r == '_' || unicode.IsLetter(r) || (i > 0 && unicode.IsDigit(r)) {
			continue
		}
		return false
	}
	return true
}

func isNumeric(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if unicode.IsDigit(r) || r == '.' || r == '-' || r == '+' || r == 'e' || r == 'E' {
			continue
		}
		return false
	}
	return true
}

func sortedKeys(m map[string]bool) string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	// Small, fixed set; insertion order is not stable across runs so sort it
	// to keep error messages deterministic.
	for i := 1; i < len(keys); i++ {
		for j := i; j > 0 && keys[j] < keys[j-1]; j-- {
			keys[j], keys[j-1] = keys[j-1], keys[j]
		}
	}
	return strings.Join(keys, ", ")
}

// validateLatexShellEscape refuses any source that carries a shell-escape flag
// or a document-side construct that uses one.
//
// It runs over the WHOLE script, not just over parsed argv, because the .tex
// body is data as far as Python is concerned: the flag and the \write18 both
// live in string literals the subprocess validator never looks inside.
func validateLatexShellEscape(code string) error {
	for _, p := range shellEscapeFlagPatterns {
		if loc := p.FindString(code); loc != "" {
			return fmt.Errorf("shell escape is not permitted: %q enables \\write18, which is arbitrary "+
				"command execution from inside a document (%s must run with shell escape off)",
				strings.TrimSpace(loc), strings.Join(latexEngines, "/"))
		}
	}
	for _, p := range shellEscapeSourcePatterns {
		if loc := p.FindString(code); loc != "" {
			return fmt.Errorf("blocked LaTeX construct: %q runs an external program from inside the "+
				"document; document generation does not need one", strings.TrimSpace(loc))
		}
	}
	return nil
}
