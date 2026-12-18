// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

// Package tools provides the agentic tool system for rigrun TUI.
// bash.go implements shell command execution with security restrictions.
package tools

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"time"

	"golang.org/x/text/unicode/norm"

	"github.com/thornveil-ai/rigrun/internal/util"
)

// SECURITY: Unicode Normalization

// normalizeCommand normalizes unicode to NFKC form to prevent homoglyph attacks.
// NFKC (Compatibility Decomposition + Canonical Composition) converts lookalike
// characters to their canonical forms, preventing bypasses using unicode homoglyphs.
func normalizeCommand(cmd string) string {
	// Normalize to NFKC form (compatibility decomposition + canonical composition)
	normalized := norm.NFKC.String(cmd)
	return normalized
}

// SECURITY: Wrapped Shell Detection

// wrappedShellPatterns detect attempts to bypass security by wrapping commands
// in another shell invocation (e.g., sh -c "malicious command").
var wrappedShellPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)sh\s+-c`),
	regexp.MustCompile(`(?i)bash\s+-c`),
	regexp.MustCompile(`(?i)zsh\s+-c`),
	regexp.MustCompile(`(?i)ksh\s+-c`),
	regexp.MustCompile(`(?i)dash\s+-c`),
	regexp.MustCompile(`(?i)/bin/sh\s+-c`),
	regexp.MustCompile(`(?i)/bin/bash\s+-c`),
	regexp.MustCompile(`(?i)/bin/zsh\s+-c`),
	regexp.MustCompile(`(?i)/usr/bin/sh\s+-c`),
	regexp.MustCompile(`(?i)/usr/bin/bash\s+-c`),
	regexp.MustCompile(`(?i)/usr/bin/env\s+sh\s+-c`),
	regexp.MustCompile(`(?i)/usr/bin/env\s+bash\s+-c`),
}

// detectWrappedShell checks if a command attempts to bypass security by
// wrapping the payload in another shell invocation.
func detectWrappedShell(cmd string) bool {
	for _, pattern := range wrappedShellPatterns {
		if pattern.MatchString(cmd) {
			return true
		}
	}
	return false
}

// SECURITY: Backtick Detection (Quote-Aware)

// containsBacktickAnywhere checks if a command contains backticks ANYWHERE.
// Backticks are dangerous in ANY context in shell - even inside quotes they
// can execute commands. This is a critical security check.
func containsBacktickAnywhere(cmd string) bool {
	// Backticks are dangerous in ANY context in shell
	return strings.Contains(cmd, "`")
}

// SECURITY: Additional Eval Patterns

// evalBuiltins are shell builtins that execute a string as code. They are
// builtins ONLY in command position.
//
// P0-232, second instance of the same class, found by sweeping rather than by
// fixing one entry: these were four word-anywhere regexes, so `go doc os/exec
// Command`, `cat source.txt`, `npm run build-command` and `git log
// --grep=source` were all refused as eval-like. A word appearing as an
// argument is not an invocation. See blocklist_match.go.
//
// ref-absent: npm run build-command -- a BLOCKLIST FIXTURE, not an instruction.
// 66A: check-dangling-refs RULE 3 reads every `npm run <name>` as "the reader
// is being told to run it", and in a shell-blocklist comment that premise is
// false: the point of the string is that this command line must be ALLOWED
// THROUGH, and no package.json has to define it for that to be true. Exempted
// here rather than renamed, because renaming it would lose the record of what
// the four regexes actually refused.
var evalBuiltins = []string{"eval", "builtin", "command", "source"}

// evalPatterns detect the dot (source) command, which has no word form and so
// stays a set of positional regexes.
var evalPatterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)^\s*\.\s+`),  // . (dot command) at start
	regexp.MustCompile(`(?i);\s*\.\s+`),  // . (dot command) after semicolon
	regexp.MustCompile(`(?i)\|\s*\.\s+`), // . (dot command) after pipe
}

// detectEvalPattern checks if a command invokes an eval-like builtin.
func detectEvalPattern(cmd string) (bool, string) {
	invoked := invokedPrograms(cmd)
	for _, b := range evalBuiltins {
		if hasCommandWord(invoked, b, false) {
			return true, b
		}
	}
	for _, pattern := range evalPatterns {
		if pattern.MatchString(cmd) {
			return true, pattern.String()
		}
	}
	return false, ""
}

// SECURITY: Additional Data Exfiltration Patterns

// additionalExfilPatterns detect additional data exfiltration attempts
// beyond the basic curl/wget checks.
var additionalExfilPatterns = []*regexp.Regexp{
	// wget with body/post data
	regexp.MustCompile(`(?i)wget\s+.*--body-data`),
	regexp.MustCompile(`(?i)wget\s+.*--post-data`),
	regexp.MustCompile(`(?i)wget\s+.*--post-file`),
	// netcat/nc sending data
	regexp.MustCompile(`(?i)\bnc\s+.*<`),
	regexp.MustCompile(`(?i)\bnetcat\s+.*<`),
	regexp.MustCompile(`(?i)\bnc\s+-.*\|`),
	regexp.MustCompile(`(?i)\bnetcat\s+-.*\|`),
	// base64 encoding piped to network tools
	regexp.MustCompile(`(?i)base64\s+.*\|.*curl`),
	regexp.MustCompile(`(?i)base64\s+.*\|.*wget`),
	regexp.MustCompile(`(?i)base64\s+.*\|.*nc\b`),
	regexp.MustCompile(`(?i)base64\s+.*\|.*netcat`),
	// xxd encoding piped to network tools
	regexp.MustCompile(`(?i)xxd\s+.*\|.*curl`),
	regexp.MustCompile(`(?i)xxd\s+.*\|.*wget`),
	// openssl encoding piped to network tools
	regexp.MustCompile(`(?i)openssl\s+.*\|.*curl`),
	regexp.MustCompile(`(?i)openssl\s+.*\|.*wget`),
}

// detectAdditionalExfiltration checks for additional data exfiltration patterns.
func detectAdditionalExfiltration(cmd string) (bool, string) {
	for _, pattern := range additionalExfilPatterns {
		if pattern.MatchString(cmd) {
			return true, pattern.String()
		}
	}
	return false, ""
}

// CONSTANTS

// Security limits for command validation
const (
	// maxNewlines is the maximum allowed newlines in a command.
	// Reduced from 50 to 3 to prevent multi-command injection attacks.
	maxNewlines = 3

	// maxHexEscapes is the maximum allowed hex escape sequences (\x) in a command.
	// Reduced from 5 to 1 to prevent obfuscation attacks.
	maxHexEscapes = 1

	// maxOctalEscapes is the maximum allowed octal escape sequences (\0) in a command.
	// Set to 1 to prevent obfuscation attacks.
	maxOctalEscapes = 1
)

// DefaultBlockedCommands are commands that are always blocked for safety.
// SECURITY CRITICAL: This list protects military systems from destructive operations.
var DefaultBlockedCommands = []string{
	// ==========================================================================
	// DESTRUCTIVE FILE OPERATIONS
	// ==========================================================================
	// Root/home directory destruction
	"rm -rf /", "rm -rf /*", "rm -rf .", "rm -rf ..",
	"rm -rf ~", "rm -rf ~/*", "rm -rf ~/",
	"rm -rf $HOME", "rm -rf %USERPROFILE%",
	"rm -fr /", "rm -fr /*", // Alternative flag order
	"rmdir /s /q c:", "rmdir /s /q c:\\",
	// Dangerous rm variations
	"rm --no-preserve-root",

	// ==========================================================================
	// DISK AND PARTITION OPERATIONS
	// ==========================================================================
	"dd if=", "dd of=/dev",
	"mkfs", "mkfs.", "mke2fs", "mkswap",
	"fdisk", "gdisk", "parted", "cfdisk", "sfdisk",
	"wipefs", "shred", "badblocks",
	"hdparm", "smartctl --all /dev",

	// ==========================================================================
	// FORK BOMBS AND RESOURCE EXHAUSTION
	// ==========================================================================
	":(){:|:&};:", ":(){ :|:& };:",
	// P0-264. These were `"bomb()"` and `"fork()"`, matched as bare
	// substrings over the whole command line, so `grep -rn 'fork()' src/`
	// was refused -- and `fork()` in a C file is not a shell invocation at
	// all. A fork bomb is a shell FUNCTION DEFINITION that re-enters itself,
	// and the brace is what makes it one. Both spellings are listed because
	// the class-S match is literal and `bomb(){` and `bomb() {` are both
	// valid bash.
	"bomb(){", "bomb() {", "fork(){", "fork() {",
	// `while true; do` / `while :; do` moved to DefaultCommandShapeBlocks --
	// see P0-264 there. They are still refused as invocations.
	"yes |", "yes|",

	// ==========================================================================
	// DANGEROUS PERMISSIONS
	// ==========================================================================
	"chmod -R 777 /", "chmod 777 /",
	"chmod -R 000", "chmod 000 /",
	// `chown -R` moved to DefaultCommandShapeBlocks (P0-264). As a bare
	// substring it refused EVERY recursive chown, including on a directory
	// the agent owns, and refused `grep -rn 'chown -R' docs/` as well.
	"chattr +i /", "chattr -i /",

	// ==========================================================================
	// DEVICE AND KERNEL OPERATIONS
	// ==========================================================================
	"> /dev/sda", "> /dev/nvme", "> /dev/hd",
	"echo > /dev/sd", "cat > /dev/sd",
	"/dev/null >", // Redirecting to critical files
	"insmod", "rmmod", "modprobe -r",
	"sysctl -w", // Kernel parameter modification

	// ==========================================================================
	// REMOTE CODE EXECUTION (CRITICAL FOR MILITARY SECURITY)
	// ==========================================================================
	"curl | bash", "curl | sh", "curl | python",
	"wget | bash", "wget | sh", "wget | python",
	"curl|bash", "curl|sh", "curl|python",
	"wget|bash", "wget|sh", "wget|python",
	"curl -s | bash", "wget -q | bash",
	"curl -sSL | bash", "curl -fsSL | bash",
	"bash <(curl", "sh <(curl", "bash <(wget", "sh <(wget",
	"python -c \"import urllib", // Python remote execution
	"python3 -c \"import urllib",

	// ==========================================================================
	// WINDOWS DESTRUCTIVE COMMANDS
	// ==========================================================================
	"format c:", "format d:", "format e:",
	"del /f /s /q c:\\", "del /f /s /q c:/",
	"rd /s /q c:\\", "rd /s /q c:/",
	"rmdir /s /q c:", "rmdir /s /q c:\\",
	"cipher /w:", // Secure wipe
	"diskpart", "clean all",
	"bcdedit", "bootrec",

	// ==========================================================================
	// SYSTEM CONTROL
	// ==========================================================================
	"shutdown -h now", "shutdown /s", "shutdown -r now",
	"poweroff", "init 0", "init 6",
	"reboot", "halt",
	"systemctl poweroff", "systemctl reboot", "systemctl halt",

	// ==========================================================================
	// NETWORK SECURITY (CRITICAL FOR MILITARY)
	// ==========================================================================
	"iptables -F", "iptables --flush", // Flush firewall rules
	"ufw disable", "firewall-cmd --disable",
	"netsh advfirewall set", "netsh firewall",
	"nc -e", "nc -c", "ncat -e", // Reverse shells
	"bash -i >& /dev/tcp", // Bash reverse shell
	"/bin/bash -i >& /dev/tcp",
	"python -c 'import socket", // Python reverse shell
	"perl -e 'use Socket",      // Perl reverse shell
	"ruby -rsocket",            // Ruby reverse shell

	// ==========================================================================
	// CREDENTIAL AND SENSITIVE DATA ACCESS
	// ==========================================================================
	"cat /etc/shadow", "cat /etc/passwd",
	"cat /etc/sudoers", "visudo",
	"/etc/ssh/sshd_config",
	".ssh/id_rsa", ".ssh/id_ed25519", ".ssh/authorized_keys",
	".gnupg/", ".gpg/",
	".aws/credentials", ".azure/", ".kube/config",
	"type %USERPROFILE%\\.ssh",

	// ==========================================================================
	// HISTORY AND LOG TAMPERING
	// ==========================================================================
	"history -c", "history -w /dev/null",
	"rm ~/.bash_history", "rm ~/.zsh_history",
	"> ~/.bash_history", "> ~/.zsh_history",
	"shred ~/.bash_history",
	"rm /var/log", "truncate /var/log", "> /var/log",

	// ==========================================================================
	// PACKAGE MANAGER ABUSE -- moved to DefaultCommandShapeBlocks (P0-264)
	// ==========================================================================
	// `pip install --user -e`, `npm install -g` and `gem install` were bare
	// substrings here, so `echo "npm install -g is discouraged"` was refused.
	// They are still refused as invocations; see DefaultCommandShapeBlocks.
}

// DefaultCommandShapeBlocks are blocked operations whose refusal is scoped to a
// COMMAND SHAPE rather than to the text appearing anywhere on the line.
//
// FINISH.md P0-264, owner decision 2026-09-21. Every entry here used to live in
// DefaultBlockedCommands, where it classified as class S -- a bare substring
// matched against the full command line INCLUDING quoted spans. That is right
// for a structural payload (`rm -rf /` inside `xargs -I{} "rm -rf /"` is still
// a wipe) and wrong for these, because they name an ordinary developer action
// that a command may legitimately TALK ABOUT:
//
//	grep -rn 'chown -R' docs/DEPLOYMENT-PROFILES.md          refused
//	echo "npm install -g is discouraged"        refused
//	chown -R jesse ./myproject                  refused
//
// A developer-facing AI tool that refuses ordinary conversation trains its user
// to switch the gate off, which costs more than these entries buy.
//
// THE RULE, and it is two conditions, not one:
//
//  1. the entry's FIRST WORD must be a program (or shell keyword) in COMMAND
//     POSITION on this line -- `chown` must be the thing being run, not a word
//     inside an argument; and
//  2. the whole entry must appear in the UNQUOTED view of the line, so text
//     inside '...' or "..." is data rather than an invocation.
//
// Both conditions are required. Condition 1 alone would still refuse
// `chown -R x y && grep 'npm install -g' f`; condition 2 alone would still
// refuse `echo npm install -g is slow` (unquoted words that run nothing).
//
// WHAT THIS GIVES UP, stated rather than discovered later: a blocked program
// reached through a runner that is not in `commandDelegators` is no longer
// caught by these six -- `find . -exec chown -R {} \;` passes where it used to
// be refused. `sudo`, `env`, `xargs`, `nohup` and the rest of that list still
// carry command position through, and the wrapped-shell forms (`sh -c`,
// `bash -c`, backticks, `$( )`, `eval`) are each refused by their own check in
// this file -- verified, not assumed. The entries that encode a DESTRUCTIVE
// payload rather than a policy preference (`rm -rf /`, `> /dev/sd`,
// `/etc/shadow`, `mkfs`) were deliberately NOT moved here: for those, matching
// inside quotes is the point.
var DefaultCommandShapeBlocks = []CommandShapeBlock{
	// Infinite loops. `grep -rn 'while true; do' scripts/` is a reasonable
	// thing for an agent to run and was refused.
	{Phrase: "while true; do"},
	{Phrase: "while :; do"},
	// Recursive ownership change. This entry's own comment always said "on
	// system dirs" and the entry never checked one, so it refused
	// `chown -R jesse ./myproject` -- the case P0-264 names. SystemTargetOnly
	// makes the comment true: an absolute, home-relative, variable or
	// parent-escaping target is still refused; a path under the working
	// directory is not.
	{Phrase: "chown -R", SystemTargetOnly: true},
	// Package-manager abuse. Global and editable installs are still refused as
	// invocations; mentioning them is not an invocation.
	{Phrase: "pip install --user -e"},
	{Phrase: "npm install -g"},
	{Phrase: "gem install"},
}

// CommandShapeBlock is one entry of DefaultCommandShapeBlocks.
//
// It is a struct rather than a string because one of the six needs a SECOND
// scope and the others do not, and the honest way to express "this entry is
// scoped differently" is a field on the entry -- not a special case buried in
// the matcher where a reviewer auditing the list cannot see it.
type CommandShapeBlock struct {
	// Phrase is the text that must appear, unquoted, with its first word in
	// command position.
	Phrase string

	// SystemTargetOnly additionally requires the line to name a target OUTSIDE
	// the working directory: an absolute path, a `~` path, a `%VAR%` or `$VAR`
	// expansion whose value this process cannot know, or a relative path
	// containing `..`. It exists for `chown -R`, whose danger is the TARGET and
	// not the flag.
	//
	// It fails CLOSED on anything it cannot resolve -- an unexpanded variable
	// counts as a system target -- because the alternative is guessing, and a
	// guess here is a permission.
	SystemTargetOnly bool
}

// DefaultBlockedPatterns are patterns that are always blocked.
// SECURITY CRITICAL: Pattern matching catches obfuscation attempts.
var DefaultBlockedPatterns = []string{
	// ==========================================================================
	// DEVICE ACCESS PATTERNS
	// ==========================================================================
	"> /dev/sd",   // Writing to SATA/SAS disks
	"> /dev/nvme", // Writing to NVMe drives
	"> /dev/hd",   // Writing to IDE disks
	"> /dev/vd",   // Writing to virtual disks
	">/dev/sd",    // No space variant
	">/dev/nvme",
	"of=/dev/", // dd output to device

	// ==========================================================================
	// COMMAND CHAINING WITH DESTRUCTIVE OPERATIONS
	// ==========================================================================
	"| rm ",     // Piping to rm
	"|rm ",      // No space variant
	"; rm -rf",  // Chained destructive
	"&& rm -rf", // Chained destructive
	"|| rm -rf", // Conditional destructive
	"; rm -r",   // Less aggressive but still dangerous
	"&& rm -r",

	// ==========================================================================
	// SHELL EXECUTION PATTERNS
	// ==========================================================================
	"| bash", // Piping to bash
	"| sh",   // Piping to sh
	"|bash",  // No space variants
	"|sh",
	"| eval", // Piping to eval
	"|eval",
	"| python -c", // Piping to python exec
	"| python3 -c",
	"| perl -e", // Piping to perl exec
	"| ruby -e", // Piping to ruby exec
	"; exec ",   // Shell exec
	"&& exec ",
	"`",  // Backtick command substitution (often used for injection)
	"$(", // Command substitution

	// ==========================================================================
	// REVERSE SHELL PATTERNS
	// ==========================================================================
	"/dev/tcp/", // Bash TCP redirects
	"/dev/udp/", // Bash UDP redirects
	"mkfifo",    // Named pipe (often used for reverse shells)
	"mknod",     // Device node creation

	// ==========================================================================
	// ENCODING/OBFUSCATION DETECTION
	// ==========================================================================
	"base64 -d |", // Decode and execute
	"base64 --decode |",
	"| base64 -d",
	"xxd -r |",    // Hex decode and execute
	"printf '\\x", // Hex escape sequences

	// ==========================================================================
	// ENVIRONMENT MANIPULATION
	// ==========================================================================
	"export PATH=",           // PATH manipulation
	"PATH=",                  // Inline PATH override
	"LD_PRELOAD=",            // Library injection
	"LD_LIBRARY_PATH=",       // Library path manipulation
	"DYLD_INSERT_LIBRARIES=", // macOS library injection

	// ==========================================================================
	// SENSITIVE FILE ACCESS PATTERNS
	// ==========================================================================
	"/etc/shadow",
	"/etc/sudoers",
	"/etc/gshadow",
	"/.ssh/",
	"\\.ssh\\",
	"/id_rsa",
	"/id_ed25519",
	"/id_ecdsa",
	"/id_dsa",

	// ==========================================================================
	// WINDOWS-SPECIFIC PATTERNS
	// ==========================================================================
	"\\system32\\",
	"\\syswow64\\",
	"/system32/",
	"reg add", // Registry modification
	"reg delete",
	"reg import",
	"schtasks /create", // Scheduled task creation
	"at ",              // Legacy task scheduler
}

// InteractiveCommands are commands that require TTY and should be blocked.
var InteractiveCommands = []string{
	"vim", "vi", "nano", "emacs", "pico",
	"less", "more",
	"top", "htop", "btop",
	"ssh", "telnet", "ftp",
	"mysql", "psql", "sqlite3",
	"python -i", "python3 -i", "node -i",
	"irb", "ghci",
	"bash -i", "sh -i", "zsh -i",
}

// DangerousFlags are flags that trigger warnings.
var DangerousFlags = []string{
	"--force",
	"-f",
	"--no-preserve-root",
	"--recursive",
	"-r",
	"-rf",
}

// BASH EXECUTOR

// BashExecutor implements shell command execution with security restrictions.
type BashExecutor struct {
	// WorkDir is the working directory for commands
	WorkDir string

	// DefaultTimeout is the default command timeout (default: 30 seconds)
	DefaultTimeout time.Duration

	// MaxTimeout is the maximum allowed timeout (default: 10 minutes)
	MaxTimeout time.Duration

	// MaxOutputSize is the maximum output size (default: 100KB)
	MaxOutputSize int

	// AllowedCommands - if set, only these commands are allowed (whitelist mode)
	AllowedCommands []string

	// BlockedCommands are commands that are never allowed
	BlockedCommands []string

	// BlockedPatterns are patterns to block
	BlockedPatterns []string
}

// P0-80: DEFAULTS ARE RESOLVED, NOT WRITTEN BACK.
//
// Execute used to fill in the zero-valued fields by ASSIGNING to its receiver:
//
//	if len(e.BlockedCommands) == 0 { e.BlockedCommands = DefaultBlockedCommands }
//
// and validateCommand then ranged over e.BlockedCommands. The receiver is
// BashTool.Executor, a single package-level &BashExecutor{} shared by every
// call in the process — the agentic loop, Code Mode, the TUI and
// POST /v1/tools/Bash/execute all reach that one value. So two concurrent
// calls wrote and read an unsynchronised slice header, and that slice header
// is the security denylist. Under the race detector this is a data race; in
// practice it is a window in which a reader can see a nil or half-published
// header and range over nothing.
//
// The fix is not a mutex. There was never any state worth sharing: the
// "defaults" are constants, and the only reason they were being written was to
// avoid recomputing a branch. These accessors resolve the effective value and
// write nothing, so the shared executor becomes immutable after construction
// and there is no longer a race to synchronise.

// blockedCommands is the effective denylist. Never assigns.
func (e *BashExecutor) blockedCommands() []string {
	if len(e.BlockedCommands) == 0 {
		return DefaultBlockedCommands
	}
	return e.BlockedCommands
}

// blockedPatterns is the effective pattern denylist. Never assigns.
func (e *BashExecutor) blockedPatterns() []string {
	if len(e.BlockedPatterns) == 0 {
		return DefaultBlockedPatterns
	}
	return e.BlockedPatterns
}

// defaultTimeout is the effective per-command default. Never assigns.
func (e *BashExecutor) defaultTimeout() time.Duration {
	if e.DefaultTimeout == 0 {
		return 30 * time.Second
	}
	return e.DefaultTimeout
}

// maxTimeout is the effective ceiling. Never assigns.
func (e *BashExecutor) maxTimeout() time.Duration {
	if e.MaxTimeout == 0 {
		return 10 * time.Minute
	}
	return e.MaxTimeout
}

// maxOutputSize is the effective output cap in bytes. Never assigns.
func (e *BashExecutor) maxOutputSize() int {
	if e.MaxOutputSize == 0 {
		return 100000 // 100KB
	}
	return e.MaxOutputSize
}

// Execute runs a shell command with security restrictions.
func (e *BashExecutor) Execute(ctx context.Context, params map[string]interface{}) (Result, error) {
	start := time.Now()

	// Extract parameters
	command, _ := params["command"].(string)
	timeoutSec := getIntParam(params, "timeout", int(e.defaultTimeout().Seconds()))

	// Validate command
	if command == "" {
		return Result{
			Success:  false,
			Error:    "command is required",
			Duration: time.Since(start),
		}, nil
	}

	// Security validation
	if err := e.validateCommand(command); err != nil {
		return Result{
			Success:  false,
			Error:    err.Error(),
			Duration: time.Since(start),
		}, nil
	}

	// Calculate timeout
	timeout := time.Duration(timeoutSec) * time.Second
	if maxT := e.maxTimeout(); timeout > maxT {
		timeout = maxT
	}
	if timeout < time.Second {
		timeout = time.Second
	}

	// Create context with timeout
	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Create command based on platform
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.CommandContext(cmdCtx, "cmd", "/C", command)
	} else {
		cmd = exec.CommandContext(cmdCtx, "bash", "-c", command)
	}

	// Set working directory
	if e.WorkDir != "" {
		cmd.Dir = e.WorkDir
	}

	// SECURITY: Sanitize environment to prevent injection attacks
	cmd.Env = sanitizeEnvironment()

	// Capture output
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr

	// Run command
	err := cmd.Run()
	duration := time.Since(start)

	// Check for context cancellation (timeout)
	select {
	case <-cmdCtx.Done():
		if cmdCtx.Err() == context.DeadlineExceeded {
			return Result{
				Success:  false,
				Error:    "command timed out after " + formatDuration(timeout),
				Duration: duration,
			}, nil
		}
		if cmdCtx.Err() == context.Canceled {
			return Result{
				Success:  false,
				Error:    "command cancelled",
				Duration: duration,
			}, nil
		}
	default:
	}

	// Build output
	output, truncated := e.buildOutput(&stdout, &stderr)

	// Check for error
	if err != nil {
		errorMsg := "command failed"
		if exitErr, ok := err.(*exec.ExitError); ok {
			errorMsg = "command exited with code " + util.IntToStr(exitErr.ExitCode())
		}

		// Include output even on failure
		return Result{
			Success:   false,
			Error:     errorMsg,
			Output:    output,
			Duration:  duration,
			Truncated: truncated,
		}, nil
	}

	return Result{
		Success:   true,
		Output:    output,
		Duration:  duration,
		Truncated: truncated,
	}, nil
}

// COMMAND VALIDATION

// validateCommand checks a command against security rules.
func (e *BashExecutor) validateCommand(command string) error {
	// ==========================================================================
	// STEP 1: Unicode Normalization (BASH-3 fix)
	// Normalize unicode to NFKC to prevent homoglyph bypass attacks.
	// This MUST happen first, before any other checks.
	// ==========================================================================
	command = normalizeCommand(command)

	// Use enhanced validation from security.go
	if err := ValidateCommandSecure(command); err != nil {
		return err
	}

	// ==========================================================================
	// STEP 2: Wrapped Shell Detection (BASH-1 fix)
	// Detect attempts to bypass security by wrapping commands in sh -c, bash -c, etc.
	// ==========================================================================
	if detectWrappedShell(command) {
		return &BashSecurityError{
			Command: command,
			Reason:  "wrapped shell execution (sh -c, bash -c, etc.) is blocked for security",
		}
	}

	// ==========================================================================
	// STEP 3: Backtick Detection Anywhere (BASH-2 fix)
	// Backticks are dangerous in ANY context - even inside quotes they execute commands.
	// ==========================================================================
	if containsBacktickAnywhere(command) {
		return &BashSecurityError{
			Command: command,
			Reason:  "backtick command substitution is blocked for security (use $() instead for legitimate needs)",
		}
	}

	normalizedCmd := strings.ToLower(strings.TrimSpace(command))
	normalizedCmd = strings.ReplaceAll(normalizedCmd, "\t", " ")

	// Whitelist mode: only allow specific commands
	if len(e.AllowedCommands) > 0 {
		// Parse command tokens for proper validation
		tokens, err := parseCommandTokens(command)
		if err != nil {
			return &BashSecurityError{
				Command: command,
				Reason:  "failed to parse command: " + err.Error(),
			}
		}

		allowed := false
		if len(tokens) > 0 {
			baseCmd := strings.ToLower(filepath.Base(tokens[0]))
			for _, allow := range e.AllowedCommands {
				if baseCmd == strings.ToLower(allow) {
					allowed = true
					break
				}
			}
		}

		if !allowed {
			return &BashSecurityError{
				Command: command,
				Reason:  "command not in allowed list",
			}
		}
	}

	// P0-232: entries are matched by CLASS, not by bare strings.Contains.
	// See blocklist_match.go.
	scan := newBlocklistScan(normalizedCmd)

	// Check blocked commands - use token-based matching instead of substring
	tokens, _ := parseCommandTokens(command)
	if len(tokens) > 0 {
		baseCmd := strings.ToLower(filepath.Base(tokens[0]))
		for _, blocked := range e.blockedCommands() {
			if baseCmd == strings.ToLower(blocked) || scan.matches(blocked) {
				return &BashSecurityError{
					Command: command,
					Reason:  "command contains blocked operation: " + blocked,
				}
			}
		}
	}

	// Check blocked patterns
	for _, pattern := range e.blockedPatterns() {
		if scan.matches(pattern) {
			return &BashSecurityError{
				Command: command,
				Reason:  "command contains dangerous pattern",
			}
		}
	}

	// P0-264: command-shape entries. Refused only when the named program is in
	// command position AND the phrase appears outside quotes.
	for _, shape := range DefaultCommandShapeBlocks {
		if scan.matchesCommandShape(shape) {
			return &BashSecurityError{
				Command: command,
				Reason:  "command contains blocked operation: " + shape.Phrase,
			}
		}
	}

	// Check for interactive commands
	for _, interactive := range InteractiveCommands {
		interactiveLower := strings.ToLower(interactive)
		if strings.HasPrefix(normalizedCmd, interactiveLower+" ") ||
			normalizedCmd == interactiveLower ||
			strings.Contains(normalizedCmd, "|"+interactiveLower) ||
			strings.Contains(normalizedCmd, "| "+interactiveLower) ||
			strings.Contains(normalizedCmd, ";"+interactiveLower) ||
			strings.Contains(normalizedCmd, "; "+interactiveLower) {
			return &BashSecurityError{
				Command: command,
				Reason:  "interactive command '" + interactive + "' cannot run in non-TTY environment",
			}
		}
	}

	// Check for backgrounding with & (but allow &&)
	if containsBackgroundOperator(command) {
		return &BashSecurityError{
			Command: command,
			Reason:  "backgrounding commands with '&' is not allowed",
		}
	}

	// Check for sudo/su
	if strings.HasPrefix(normalizedCmd, "sudo ") || strings.HasPrefix(normalizedCmd, "su ") {
		return &BashSecurityError{
			Command: command,
			Reason:  "privileged commands require explicit approval",
		}
	}

	// ==========================================================================
	// STEP 4: Enhanced Eval Pattern Detection (BASH-6 fix)
	// Check for eval-like commands including builtin, command, and dot (.) command.
	// These patterns are checked using regex for more robust detection.
	// ==========================================================================
	if matched, pattern := detectEvalPattern(command); matched {
		return &BashSecurityError{
			Command: command,
			Reason:  "eval-like command pattern is blocked for security: " + pattern,
		}
	}

	// ==========================================================================
	// ADDITIONAL SECURITY CHECKS FOR MILITARY-GRADE PROTECTION
	// ==========================================================================

	// Check command length (prevent DoS via extremely long commands)
	if len(command) > 10000 {
		return &BashSecurityError{
			Command: "[command too long to display]",
			Reason:  "command exceeds maximum length of 10000 characters",
		}
	}

	// Check for null bytes (command injection via null byte)
	if strings.Contains(command, "\x00") {
		return &BashSecurityError{
			Command: command,
			Reason:  "command contains null bytes (potential injection)",
		}
	}

	// ==========================================================================
	// STEP 5: Newline Injection Check (BASH-4 fix)
	// Reduced from 50 to 3 max newlines to prevent multi-command injection.
	// ==========================================================================
	newlineCount := strings.Count(command, "\n")
	if newlineCount > maxNewlines {
		return &BashSecurityError{
			Command: command,
			Reason:  "command contains too many newlines (max " + util.IntToStr(maxNewlines) + ") - potential multi-command injection",
		}
	}

	// ==========================================================================
	// STEP 6: Hex/Octal Escape Check (BASH-5 fix)
	// Reduced thresholds from 5/3 to 1/1 to prevent obfuscation attacks.
	// ==========================================================================
	hexCount := strings.Count(command, "\\x")
	octalCount := strings.Count(command, "\\0")
	if hexCount > maxHexEscapes {
		return &BashSecurityError{
			Command: command,
			Reason:  "command contains too many hex escape sequences (max " + util.IntToStr(maxHexEscapes) + ") - potential obfuscation",
		}
	}
	if octalCount > maxOctalEscapes {
		return &BashSecurityError{
			Command: command,
			Reason:  "command contains too many octal escape sequences (max " + util.IntToStr(maxOctalEscapes) + ") - potential obfuscation",
		}
	}

	// Check for runas on Windows (privilege escalation)
	if runtime.GOOS == "windows" {
		if strings.HasPrefix(normalizedCmd, "runas ") {
			return &BashSecurityError{
				Command: command,
				Reason:  "runas command requires explicit approval",
			}
		}
		// PowerShell execution policy bypass
		if strings.Contains(normalizedCmd, "-executionpolicy bypass") ||
			strings.Contains(normalizedCmd, "-ep bypass") ||
			strings.Contains(normalizedCmd, "-exec bypass") {
			return &BashSecurityError{
				Command: command,
				Reason:  "PowerShell execution policy bypass is blocked",
			}
		}
		// PowerShell encoded commands
		if strings.Contains(normalizedCmd, "-encodedcommand") ||
			strings.Contains(normalizedCmd, "-enc ") ||
			strings.Contains(normalizedCmd, "-e ") && strings.Contains(normalizedCmd, "powershell") {
			return &BashSecurityError{
				Command: command,
				Reason:  "PowerShell encoded commands are blocked for security",
			}
		}
	}

	// Check for doas (OpenBSD privilege escalation)
	if strings.HasPrefix(normalizedCmd, "doas ") {
		return &BashSecurityError{
			Command: command,
			Reason:  "doas command requires explicit approval",
		}
	}

	// Check for pkexec (Polkit privilege escalation)
	if strings.HasPrefix(normalizedCmd, "pkexec ") {
		return &BashSecurityError{
			Command: command,
			Reason:  "pkexec command requires explicit approval",
		}
	}

	// Check for network tools that could exfiltrate data
	if containsDataExfiltrationRisk(normalizedCmd) {
		return &BashSecurityError{
			Command: command,
			Reason:  "command may pose data exfiltration risk",
		}
	}

	// ==========================================================================
	// STEP 7: Additional Data Exfiltration Patterns (BASH-7 fix)
	// Check for additional exfiltration patterns including wget, nc, base64, etc.
	// ==========================================================================
	if matched, pattern := detectAdditionalExfiltration(command); matched {
		return &BashSecurityError{
			Command: command,
			Reason:  "command matches data exfiltration pattern: " + pattern,
		}
	}

	return nil
}

// containsDataExfiltrationRisk checks for commands that could exfiltrate sensitive data.
func containsDataExfiltrationRisk(cmd string) bool {
	// Check for curl/wget posting data
	if (strings.Contains(cmd, "curl") || strings.Contains(cmd, "wget")) &&
		(strings.Contains(cmd, "-d ") || strings.Contains(cmd, "--data") ||
			strings.Contains(cmd, "-X POST") || strings.Contains(cmd, "-X PUT") ||
			strings.Contains(cmd, "--post-data") || strings.Contains(cmd, "--post-file")) {
		return true
	}

	// Check for netcat sending data
	if (strings.Contains(cmd, "nc ") || strings.Contains(cmd, "netcat ") ||
		strings.Contains(cmd, "ncat ")) &&
		(strings.Contains(cmd, ">") || strings.Contains(cmd, "|") ||
			strings.Contains(cmd, "-e") || strings.Contains(cmd, "-c")) {
		return true
	}

	// Check for scp/sftp/rsync to external hosts
	if (strings.Contains(cmd, "scp ") || strings.Contains(cmd, "sftp ") ||
		strings.Contains(cmd, "rsync ")) && strings.Contains(cmd, "@") {
		return true
	}

	// Check for ftp uploads
	if strings.Contains(cmd, "ftp ") &&
		(strings.Contains(cmd, "put ") || strings.Contains(cmd, "mput ")) {
		return true
	}

	return false
}

// HELPER FUNCTIONS

// buildOutput combines stdout and stderr with truncation.
func (e *BashExecutor) buildOutput(stdout, stderr *bytes.Buffer) (string, bool) {
	maxOut := e.maxOutputSize()
	var output strings.Builder
	truncated := false

	// Add stdout
	if stdout.Len() > 0 {
		outStr := stdout.String()
		if len(outStr) > maxOut {
			outStr = outStr[:maxOut]
			truncated = true
		}
		output.WriteString(outStr)
	}

	// Add stderr
	if stderr.Len() > 0 {
		if output.Len() > 0 {
			output.WriteString("\n\nSTDERR:\n")
		}
		errStr := stderr.String()
		remaining := maxOut - output.Len()
		if remaining > 0 {
			if len(errStr) > remaining {
				errStr = errStr[:remaining]
				truncated = true
			}
			output.WriteString(errStr)
		}
	}

	result := output.String()
	if result == "" {
		result = "(no output)"
	}

	if truncated {
		result = result + "\n\n[Output truncated at " + util.IntToStr(maxOut) + " bytes]"
	}

	return result, truncated
}

// containsBackgroundOperator checks for standalone & (not &&).
func containsBackgroundOperator(command string) bool {
	chars := []rune(command)
	inSingleQuote := false
	inDoubleQuote := false

	for i := 0; i < len(chars); i++ {
		c := chars[i]

		// Track quote state
		if c == '\'' && !inDoubleQuote {
			inSingleQuote = !inSingleQuote
			continue
		}
		if c == '"' && !inSingleQuote {
			inDoubleQuote = !inDoubleQuote
			continue
		}

		// Skip if inside quotes
		if inSingleQuote || inDoubleQuote {
			continue
		}

		// Check for standalone &
		if c == '&' {
			var prev, next rune
			if i > 0 {
				prev = chars[i-1]
			}
			if i < len(chars)-1 {
				next = chars[i+1]
			}

			// Skip if part of && (command chaining)
			if prev == '&' || next == '&' {
				continue
			}

			// This is a standalone & (backgrounding)
			return true
		}
	}

	return false
}

// isWordPresent was a zero-caller word matcher kept here as the intended fix
// for P0-232. It is DELETED rather than wired up, because driving it proved it
// was not sufficient: it splits on every non-alphanumeric character and matches
// anywhere in the raw command, so `git commit -m "fix at last"` and
// `grep -rn 'shred' docs/` would still have been refused, and `"shred"
// /dev/sda` would still have been allowed. blocklist_match.go replaces it with
// a quote-aware word view plus a command-position view, and hasCommandWord is
// its successor.

// BashSecurityError represents a command security violation.
type BashSecurityError struct {
	Command string
	Reason  string
}

func (e *BashSecurityError) Error() string {
	return "security check failed: " + e.Reason
}

// ENVIRONMENT SANITIZATION

// DangerousEnvVars are environment variables that can be used for injection attacks.
var DangerousEnvVars = []string{
	// Library injection
	"LD_PRELOAD",
	"LD_LIBRARY_PATH",
	"LD_AUDIT",
	"LD_DEBUG",
	"LD_DYNAMIC_WEAK",
	"DYLD_INSERT_LIBRARIES",
	"DYLD_LIBRARY_PATH",
	"DYLD_FRAMEWORK_PATH",

	// Shell behavior modification
	"BASH_ENV",
	"ENV",
	"SHELLOPTS",
	"BASHOPTS",
	"CDPATH",
	"GLOBIGNORE",
	"BASH_FUNC_",

	// Dangerous executables
	"EDITOR",
	"VISUAL",
	"PAGER",

	// IFS injection
	"IFS",

	// Proxy settings (could redirect traffic)
	"http_proxy",
	"https_proxy",
	"HTTP_PROXY",
	"HTTPS_PROXY",
	"ALL_PROXY",
	"all_proxy",
	"ftp_proxy",
	"FTP_PROXY",

	// SSH/GPG agent hijacking
	"SSH_AUTH_SOCK",
	"GPG_AGENT_INFO",

	// Python injection
	"PYTHONSTARTUP",
	"PYTHONPATH",
	"PYTHONHOME",

	// Ruby injection
	"RUBYOPT",
	"RUBYLIB",

	// Perl injection
	"PERL5OPT",
	"PERL5LIB",
	"PERLLIB",

	// Node.js injection
	"NODE_OPTIONS",
	"NODE_PATH",

	// Java injection
	"JAVA_TOOL_OPTIONS",
	"_JAVA_OPTIONS",
	"CLASSPATH",

	// Git hooks (could execute arbitrary code)
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"GIT_EXEC_PATH",

	// Prompt injection
	"PS1",
	"PS2",
	"PS4",
	"PROMPT_COMMAND",
}

// SafeEnvVars are environment variables that are safe to pass through.
var SafeEnvVars = []string{
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"SHELL",
	"TERM",
	"LANG",
	"LC_ALL",
	"LC_CTYPE",
	"TZ",
	"TMPDIR",
	"TEMP",
	"TMP",
	// Windows essentials
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"SYSTEMROOT",
	"COMSPEC",
	"PATHEXT",
	"WINDIR",
	"APPDATA",
	"LOCALAPPDATA",
	"PROGRAMFILES",
	"PROGRAMFILES(X86)",
	"COMMONPROGRAMFILES",
	// Development tools (safe read-only vars)
	"GOPATH",
	"GOROOT",
	"GOPROXY",
	"GOMODCACHE",
	"CARGO_HOME",
	"RUSTUP_HOME",
	"NVM_DIR",
	"SDKMAN_DIR",
}

// sanitizeEnvironment creates a sanitized environment for command execution.
// It filters out dangerous environment variables that could be used for injection.
func sanitizeEnvironment() []string {
	// Build a set of safe vars for quick lookup
	safeSet := make(map[string]bool)
	for _, v := range SafeEnvVars {
		safeSet[strings.ToUpper(v)] = true
	}

	// Build a set of dangerous vars for quick lookup
	dangerousSet := make(map[string]bool)
	for _, v := range DangerousEnvVars {
		dangerousSet[strings.ToUpper(v)] = true
	}

	// Get current environment
	currentEnv := getEnviron()
	result := make([]string, 0, len(currentEnv))

	for _, env := range currentEnv {
		// Parse key=value
		idx := strings.Index(env, "=")
		if idx <= 0 {
			continue
		}
		key := env[:idx]
		keyUpper := strings.ToUpper(key)

		// Skip if explicitly dangerous
		if dangerousSet[keyUpper] {
			continue
		}

		// Skip if starts with dangerous prefix
		if strings.HasPrefix(keyUpper, "BASH_FUNC_") {
			continue
		}
		if strings.HasPrefix(keyUpper, "LD_") {
			continue
		}
		if strings.HasPrefix(keyUpper, "DYLD_") {
			continue
		}

		// Include if safe or not on the dangerous list
		if safeSet[keyUpper] || !dangerousSet[keyUpper] {
			result = append(result, env)
		}
	}

	return result
}

// getEnviron returns the current environment (abstracted for testing).
var getEnviron = func() []string {
	return os.Environ()
}

// formatDuration formats a duration as a string.
func formatDuration(d time.Duration) string {
	if d < time.Second {
		return util.IntToStr(int(d.Milliseconds())) + "ms"
	}
	if d < time.Minute {
		secs := int(d.Seconds())
		return util.IntToStr(secs) + "s"
	}
	mins := int(d.Minutes())
	secs := int(d.Seconds()) % 60
	if secs == 0 {
		return util.IntToStr(mins) + "m"
	}
	return util.IntToStr(mins) + "m" + util.IntToStr(secs) + "s"
}
