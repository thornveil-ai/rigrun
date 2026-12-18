// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package server

import (
	"errors"
	"log"
	"net/http"
	"regexp"
	"strings"
	"unicode"

	"github.com/thornveil-ai/rigrun/internal/chat"
)

// FINISH.md P0-198 — THE TOKEN TAX, AND THE ONE THING A NARROWING MAY NOT COST
//
// The artifact protocol was injected on every turn carrying a conversation id
// against any model over 1B. Measured through Ollama's own prompt_eval_count
// on the owner's machine, that is ~1000 prompt tokens — 12% of gemma4:e4b's
// 8192-token window — paid before the user has typed anything, on the
// overwhelming majority of turns that will never produce an artifact.
//
// THE CONSTRAINT THAT SHAPES THIS FILE
// ------------------------------------
// P0-190 measured the hit rate against the owner's three local models and
// found the failure was UNDER-triggering, not over-triggering: 0/18 false
// positives before and after, and a 53% -> 75% hit rate bought by telling the
// model WHEN to use an artifact. A gate pushes the opposite way. A gate that
// misses does not cost 1000 tokens, it costs the artifact — the user asks for
// a file and gets a markdown fence, which is the exact defect P0-190 closed.
//
// So this gate is built for RECALL, and its precision is whatever is left over.
// It is cheaper to send 1000 tokens on a turn that did not need them than to
// withhold them from one that did, and the asymmetry is not close.
//
// TWO INPUTS, AND THE SECOND ONE IS NOT OPTIONAL
// ----------------------------------------------
// A REVISION turn carries no lexical signal whatsoever. "make it blue", "add
// error handling", "now do the same for Windows" — every one of those is an
// artifact turn and none of them mentions a file, a language or a verb this
// file could match. The only thing that separates them from small talk is that
// the conversation ALREADY HAS ARTIFACTS, which is why that is a parameter and
// why the caller must supply it rather than this function guessing.
//
// WHAT IT DELIBERATELY DOES NOT DO
// --------------------------------
// It does not try to predict whether the model WILL emit an artifact. It
// predicts whether one would be WELCOME. Those differ, and only the second is
// decidable from the request.

// artifactCreationVerbs are the imperatives that introduce something to keep.
//
// Matched as whole words against a lowercased, punctuation-stripped stream, so
// "written" does not match "write" and "screenshot" does not match "show".
var artifactCreationVerbs = []string{
	"write", "create", "make", "build", "generate", "implement", "draw",
	"design", "code", "produce", "add", "refactor", "rewrite", "port",
	"convert", "translate", "fix", "update", "extend", "wrap", "draft",
	"scaffold", "stub", "sketch", "compose", "render", "show", "give",
	"turn", "change", "modify", "improve", "optimize", "optimise", "rename",
	"split", "merge", "migrate", "replace", "finish", "complete", "continue",
}

// artifactNouns name a thing a person would keep, run, save or copy out whole.
var artifactNouns = []string{
	"function", "method", "class", "struct", "interface", "module", "package",
	"script", "program", "app", "application", "component", "page", "website",
	"server", "client", "cli", "api", "endpoint", "handler", "middleware",
	"test", "tests", "suite", "benchmark", "query", "schema", "migration",
	"diagram", "flowchart", "chart", "graph", "sequence", "wireframe", "mockup",
	"file", "files", "snippet", "example", "boilerplate", "template", "config",
	"configuration", "manifest", "dockerfile", "makefile", "readme", "document",
	"spec", "specification", "report", "letter", "memo", "outline", "resume",
	"regex", "algorithm", "parser", "wrapper", "hook", "plugin", "extension",
	"form", "table", "dashboard", "game", "animation", "icon", "logo", "layout",
}

// artifactLanguages are language, markup and framework names. A turn that
// names one is a turn about producing or changing text in it.
var artifactLanguages = []string{
	"python", "golang", "rust", "javascript", "typescript", "java",
	"kotlin", "swift", "ruby", "php", "perl", "lua", "haskell", "elixir",
	"scala", "clojure", "zig", "bash", "shell", "zsh",
	"powershell", "batch", "sql", "html", "css", "scss", "sass", "xml",
	"json", "yaml", "yml", "toml", "markdown", "latex", "mermaid", "svg",
	"react", "vue", "svelte", "angular", "nextjs", "django", "flask", "rails",
	"fastapi", "tailwind", "graphql", "protobuf",
	"terraform", "ansible", "kubernetes", "docker", "assembly", "matlab",
	"cpp", "csharp", "objective",
}

// artifactAmbiguousLanguages are language names that are also ordinary English
// words. They fire only ALONGSIDE another signal.
//
// Measured on the corpus: "go on" was a false fire, and "go" is the owner's
// primary language so it cannot simply be dropped. Demoting rather than
// removing costs nothing in recall -- every real request that names one of
// these also carries a verb or a noun ("write a go function", "port it to c",
// "an r script") -- and removes the class of turn where a two-letter word
// carries the whole decision.
var artifactAmbiguousLanguages = []string{"go", "c", "r", "sh", "dart", "spring", "express"}

// artifactExtensions are file extensions. Their presence in a turn is a direct
// statement that a FILE is the subject.
var artifactExtensions = []string{
	".py", ".go", ".rs", ".js", ".jsx", ".ts", ".tsx", ".java", ".kt", ".swift",
	".rb", ".php", ".pl", ".lua", ".hs", ".ex", ".scala", ".clj", ".dart",
	".zig", ".sh", ".bash", ".zsh", ".ps1", ".bat", ".sql", ".html", ".htm",
	".css", ".scss", ".xml", ".json", ".yaml", ".yml", ".toml", ".md", ".tex",
	".svg", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".vue", ".svelte",
	".ini", ".conf", ".env", ".mod", ".sum", ".lock", ".proto", ".tf",
}

// artifactProseOnlyNouns name short or conversational prose forms that should
// be written directly in chat rather than wrapped in a file artifact when no
// programming language, extension, or file/artifact noun was requested.
var artifactProseOnlyNouns = []string{
	"essay", "essays", "paragraph", "paragraphs", "sentence", "sentences",
	"poem", "poems", "haiku", "story", "stories", "joke", "jokes", "summary",
}

// artifactInlineCodeOnlyPhrases are explicit user directives asking for bare
// inline code in the chat bubble ("Code only.") rather than a file/page artifact.
var artifactInlineCodeOnlyPhrases = []string{
	"code only", "inline code",
}

var artifactWholeFileSignals = []string{
	"page", "file", "files", "app", "application", "project", "website",
	"html", "svg", "mermaid", "document", "component", "dockerfile", "makefile",
}

// artifactPhrases are multi-word tells that no single-word rule catches.
var artifactPhrases = []string{
	"step by step", "from scratch", "one file", "single file", "full code",
	"complete code", "working example", "minimal example", "hello world",
	"unit test", "pull request", "code review", "data structure",
	"design pattern", "state machine", "web page", "landing page",
	"single page", "command line", "source code",
}

// artifactWordStream lowercases a turn and reduces every run of characters
// that is neither a letter, a digit, a dot nor a slash to a single space,
// leaving a stream in which a whole-word match is a substring match on a
// space-padded needle.
//
// Dots and slashes SURVIVE on purpose: "src/app.py" has to stay one token or
// the extension rule cannot see it, and "app.py" reduced to "app py" would be
// matched by nothing.
func artifactWordStream(s string) string {
	var b strings.Builder
	b.Grow(len(s) + 2)
	b.WriteByte(' ')
	lastSpace := true
	for _, r := range strings.ToLower(s) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '.' || r == '/' || r == '_' || r == '-' {
			b.WriteRune(r)
			lastSpace = false
			continue
		}
		if !lastSpace {
			b.WriteByte(' ')
			lastSpace = true
		}
	}
	if !lastSpace {
		b.WriteByte(' ')
	}
	return b.String()
}

func containsWord(stream, word string) bool {
	return strings.Contains(stream, " "+word+" ")
}

func containsAnyWord(stream string, words []string) bool {
	for _, w := range words {
		if containsWord(stream, w) {
			return true
		}
	}
	return false
}

func containsAnySentenceEndWord(stream string, words []string) bool {
	for _, w := range words {
		if containsWord(stream, w+".") {
			return true
		}
	}
	return false
}

// artifactContinuePromptPrefix is the start of the fixed text the desktop
// sends for "Continue" on a cut-off answer (locales en chat.json,
// incomplete.continuePrompt). Keep the two in step.
const artifactContinuePromptPrefix = "Continue your previous answer from exactly where it stopped."

// artifactGateReason names WHY the gate decided as it did.
//
// A boolean alone would make a regression here invisible: "the gate did not
// fire" and "the gate fired for the wrong reason" need different fixes, and
// the log line and the tests both read this.
type artifactGateReason string

const (
	gateExistingArtifacts artifactGateReason = "existing_artifacts"
	gateCodeResult        artifactGateReason = "code_result"
	gatePastedCode        artifactGateReason = "pasted_code"
	gateExtension         artifactGateReason = "file_extension"
	gateLanguage          artifactGateReason = "language"
	gateNoun              artifactGateReason = "artifact_noun"
	gatePhrase            artifactGateReason = "phrase"
	gateCreationVerb      artifactGateReason = "creation_verb"
	gateNoSignal          artifactGateReason = "no_signal"
	gateNoUserTurn        artifactGateReason = "no_user_turn"
)

// stripAttachedFilePrefix removes synthetic "=== Attached file: <name> ==="
// sections prepended by injectAttachedFiles so the artifact gate inspects only
// the user's own typed question rather than the attachment header ("file") or
// arbitrary words inside an attached document (T5).
func stripAttachedFilePrefix(userText string) (string, bool) {
	if !strings.HasPrefix(userText, "=== Attached file:") {
		return userText, false
	}
	rest := userText
	for strings.HasPrefix(rest, "=== Attached file:") {
		sep := strings.Index(rest, "\n\n")
		if sep < 0 {
			return "", true
		}
		rest = strings.TrimLeft(rest[sep+2:], "\r\n")
	}
	return rest, true
}

// artifactTurnWantsProtocol reports whether this turn plausibly wants the
// artifact protocol, and why.
//
// `conversationHasArtifacts` is authoritative: a conversation that already has
// one can be revised by a turn that says nothing a lexical rule could catch,
// so it short-circuits every other consideration.
func artifactTurnWantsProtocol(msgs []ChatMessage, conversationHasArtifacts bool) (bool, artifactGateReason) {
	if conversationHasArtifacts {
		return true, gateExistingArtifacts
	}

	var userText string
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i].Role == "user" {
			userText = msgs[i].Content
			break
		}
	}
	return artifactTurnWantsProtocolForQuery(userText, false, false)
}

// artifactTurnWantsProtocolForQuery evaluates the lexical artifact gate against
// the user's own typed query text (before attached file content is prepended).
func artifactTurnWantsProtocolForQuery(userText string, conversationHasArtifacts bool, hasAttachedFiles bool) (bool, artifactGateReason) {
	if conversationHasArtifacts {
		return true, gateExistingArtifacts
	}
	// The desktop "Continue" button sends a fixed instruction. Its wording
	// ("write", "start over") is not a request for a new deliverable, so it must
	// not trip the creation-verb rule. The other locales carry no English verbs.
	if strings.HasPrefix(strings.TrimSpace(userText), artifactContinuePromptPrefix) {
		return false, gateNoSignal
	}
	stripped, hadAttachment := stripAttachedFilePrefix(userText)
	attached := hasAttachedFiles || hadAttachment
	if hadAttachment {
		userText = stripped
	}
	if strings.TrimSpace(userText) == "" {
		if attached {
			return false, gateNoSignal
		}
		// No user turn to read. Injecting is the conservative answer: this is
		// the shape a regenerate or a tool-driven turn can take, and withholding
		// the protocol from one would be a silent capability loss.
		return true, gateNoUserTurn
	}

	// A fenced block in the USER's message is code they pasted. The answer to
	// pasted code is nearly always more code, and it is the single strongest
	// signal available without reading the conversation.
	if strings.Contains(userText, "```") {
		return true, gatePastedCode
	}

	stream := artifactWordStream(userText)

	for _, ext := range artifactExtensions {
		// Extensions are matched inside the token, not as whole words:
		// " src/app.py " contains ".py" but is not the word ".py".
		if strings.Contains(stream, ext+" ") {
			return true, gateExtension
		}
	}

	for _, phrase := range artifactInlineCodeOnlyPhrases {
		if (strings.Contains(stream, " "+phrase+" ") || strings.Contains(stream, " "+phrase+". ")) &&
			!containsAnyWord(stream, artifactWholeFileSignals) &&
			!containsAnySentenceEndWord(stream, artifactWholeFileSignals) {
			return false, gateNoSignal
		}
	}
	// M4: A request asking the assistant to run/compute a result with code
	// (e.g. "Use Python to compute the SHA-256 of the text christmas and tell me
	// the digest") wants execution, not a saved artifact. Withholding the
	// artifact protocol when no deliverable verb/noun/phrase was requested stops
	// small models from duplicating the code as both a fence and an artifact.
	if turnWantsCodeExecution([]ChatMessage{{Role: "user", Content: userText}}) &&
		!containsAnyWord(stream, artifactCreationVerbs) &&
		!containsAnyWord(stream, artifactNouns) &&
		!containsAnyWord(stream, artifactWholeFileSignals) &&
		!containsAnySentenceEndWord(stream, artifactWholeFileSignals) {
		hasPhrase := false
		for _, p := range artifactPhrases {
			if strings.Contains(stream, " "+p+" ") {
				hasPhrase = true
				break
			}
		}
		if !hasPhrase {
			return false, gateNoSignal
		}
	}
	if containsAnyWord(stream, artifactLanguages) {
		return true, gateLanguage
	}
	if attached {
		// When the user attached a file and asked a question about it ("What is
		// in the attached file?"), the bare word "file"/"files" refers to the
		// attachment rather than requesting a new artifact deliverable (T5).
		for _, noun := range artifactNouns {
			if noun == "file" || noun == "files" {
				continue
			}
			if containsWord(stream, noun) {
				return true, gateNoun
			}
		}
	} else if containsAnyWord(stream, artifactNouns) {
		return true, gateNoun
	}
	if containsAnyWord(stream, artifactAmbiguousLanguages) &&
		containsAnyWord(stream, artifactCreationVerbs) {
		return true, gateLanguage
	}
	for _, p := range artifactPhrases {
		if strings.Contains(stream, " "+p+" ") {
			return true, gatePhrase
		}
	}
	if containsAnyWord(stream, artifactCreationVerbs) {
		if containsAnyWord(stream, artifactProseOnlyNouns) {
			return false, gateNoSignal
		}
		return true, gateCreationVerb
	}
	return false, gateNoSignal
}

// conversationHasArtifacts reports whether this conversation already holds an
// artifact, which is the one fact that makes a revision turn distinguishable
// from small talk.
//
// It is called ONLY when the lexical gate declined, so a turn that has already
// decided to inject never pays for the read. The read itself is a conversation
// load — the same one the artifacts endpoint performs — and it happens once per
// skipped turn, immediately before an inference call that costs orders of
// magnitude more.
//
// FAILURES FAIL OPEN. NON-FAILURES ANSWER.
//
// A conversation that does not exist yet genuinely has no artifacts, so
// `ErrConversationNotFound` is an ANSWER and returns false. So is a nil chat
// service: with no store, no artifact can be read AND none can be written, so
// the protocol on such a turn buys nothing — `processArtifactBlocks` needs the
// same service to persist what it parses. What fails open is the middle case,
// a service that exists and errored: a decryption failure, an ownership check
// this function is not entitled to second-guess. There, "I could not tell"
// must cost 1000 tokens and never an artifact.
func (s *Server) conversationHasArtifacts(r *http.Request, convID string) bool {
	if convID == "" {
		return false
	}
	s.mu.RLock()
	svc := s.chatService
	s.mu.RUnlock()
	if svc == nil {
		return false
	}
	arts, err := svc.GetConversationArtifacts(getUserID(r), convID)
	if err != nil {
		if errors.Is(err, chat.ErrConversationNotFound) {
			return false
		}
		log.Printf("ARTIFACT_GATE_LOOKUP_FAILED | conv=%s error=%v (injecting the protocol rather than risk withholding it)", convID, err)
		return true
	}
	return len(arts) > 0
}

// agenticToolExecutionSignals are whole-word verbs and nouns that indicate the
// user wants the assistant to execute code/commands, inspect or mutate local
// workspace files, or search/fetch external URLs during this turn — as opposed
// to composing a self-contained deliverable (e.g. "Create a single-file HTML
// page with a stopwatch") that belongs in an <artifact> block.
var agenticToolExecutionSignals = []string{
	"run", "running", "execute", "executing", "eval", "evaluate",
	"compute", "calculate", "verify", "benchmark",
	"read", "open", "inspect", "cat", "grep", "glob", "find", "locate", "list",
	"search", "fetch", "browse", "scrape", "curl", "download",
	"workspace", "repo", "repository", "codebase", "directory", "folder", "disk",
	"shell", "terminal", "command", "commands", "stdout", "stderr",
	"sha-256", "sha256",
}

var agenticToolExecutionPhrases = []string{
	"to disk", "on disk", "edit file", "modify file",
	"code tool", "python tool", "bash tool", "web search",
}

func turnWantsAgenticToolExecution(msgs []ChatMessage) bool {
	var userText string
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i].Role == "user" {
			userText = msgs[i].Content
			break
		}
	}
	trimmed := strings.TrimSpace(userText)
	if trimmed == "" {
		return true
	}
	lower := strings.ToLower(trimmed)
	if strings.Contains(lower, "http://") || strings.Contains(lower, "https://") {
		return true
	}
	stream := artifactWordStream(trimmed)
	if containsAnyWord(stream, agenticToolExecutionSignals) ||
		containsAnySentenceEndWord(stream, agenticToolExecutionSignals) {
		return true
	}
	if requestsCodeResult(trimmed) {
		return true
	}
	for _, phrase := range agenticToolExecutionPhrases {
		if strings.Contains(stream, " "+phrase+" ") || strings.Contains(stream, " "+phrase+". ") {
			return true
		}
	}
	return false
}

var (
	// "use/using <language|code|the code tool>" is an instruction to run code.
	codeInstructionPattern = regexp.MustCompile(
		`\b(?:use|using)\s+(?:the\s+)?(?:python|javascript|node(?:\.js)?|bash|shell|powershell|ruby|code|(?:code|python|bash) tool)\b`)
	// Phrases that ask for a computed result rather than something to keep.
	codeResultPattern = regexp.MustCompile(
		`\b(?:tell me the (?:result|answer|output)|report the|show me the (?:result|output)|what(?:'s| is) the output)\b`)
	// Result-seeking verbs; only meaningful when code is mentioned too.
	codeResultVerbPattern = regexp.MustCompile(
		`\b(?:simulate|count|estimate|measure|solve|work out)\b`)
	codeMentionPattern = regexp.MustCompile(
		`\b(?:python|javascript|node|bash|shell|powershell|ruby|code|script|program)\b`)
	// A deliverable verb means the code itself is what the user wants.
	codeDeliverableVerbPattern = regexp.MustCompile(
		`\b(?:write|create|build|generate|implement|develop|make|design|draft|scaffold)\b`)
)

// requestsCodeResult reports whether the text asks for a RESULT obtained by
// running code (as opposed to code or a page to keep). An explicit result
// phrase always counts; the "use <language> ..." instruction and the
// result-seeking verbs count unless the user also asks to write/create/build
// something.
func requestsCodeResult(text string) bool {
	lower := strings.ToLower(text)
	if codeResultPattern.MatchString(lower) {
		return true
	}
	if codeDeliverableVerbPattern.MatchString(lower) {
		return false
	}
	if codeInstructionPattern.MatchString(lower) {
		return true
	}
	return codeResultVerbPattern.MatchString(lower) && codeMentionPattern.MatchString(lower)
}

var codeExecutionVerbs = []string{
	"run", "running", "execute", "executing", "eval", "evaluate",
	"compute", "calculate", "verify", "benchmark",
}

var codeExecutionTargets = []string{
	"python", "bash", "shell", "powershell", "code", "script",
	"command", "terminal", "sha-256", "sha256",
}

// turnWantsCodeExecution reports whether the last user message asks the
// assistant to run/execute code to compute a result (M4/P1). Used to skip
// redundant artifact prompt injection, inject the Tools-off no-output system
// note, and emit tools_off_for_execution so the desktop renders its fixed
// app-side "This code was not run" notice row above the answer.
func turnWantsCodeExecution(msgs []ChatMessage) bool {
	var userText string
	for i := len(msgs) - 1; i >= 0; i-- {
		if msgs[i].Role == "user" {
			userText = msgs[i].Content
			break
		}
	}
	trimmed := strings.TrimSpace(userText)
	if trimmed == "" {
		return false
	}
	if requestsCodeResult(trimmed) {
		return true
	}
	stream := artifactWordStream(trimmed)
	hasExecVerb := containsAnyWord(stream, codeExecutionVerbs) ||
		containsAnySentenceEndWord(stream, codeExecutionVerbs)
	hasCodeTarget := containsAnyWord(stream, codeExecutionTargets) ||
		containsAnySentenceEndWord(stream, codeExecutionTargets)
	if hasExecVerb && hasCodeTarget {
		return true
	}
	for _, phrase := range []string{"use python", "with python", "in python", "code tool", "python tool", "bash tool"} {
		if strings.Contains(stream, " "+phrase+" ") && hasExecVerb {
			return true
		}
	}
	return false
}

// toolsOffCodeExecutionSystemNote is injected as help (not the sole safeguard;
// the desktop renders a fixed app-side notice row above the answer on every
// tools_off_for_execution turn) whenever a user asks to run/compute code with
// Tools turned off (P1/U6).
const toolsOffCodeExecutionSystemNote = `STRICT RULE — TOOLS ARE OFF: Code execution is disabled for this turn, so you cannot run Python or any code. You MUST NOT calculate, estimate, guess, or state the result, answer, value, output, hash, or digest anywhere in your reply (not in prose, not in a code comment, not in an 'Output:' block, and even if previous conversations in memory showed a computed result). If you show code, close the code block first, then write ONLY this single sentence outside the code block and nothing else: "I cannot run code with Tools off, so I cannot compute the result."`

// isInternalTitleGeneratorRequest reports whether the request is the desktop's
// background conversation-title prompt, whose user message quotes the chat turn
// and must not be mistaken for a live code-execution request.
func isInternalTitleGeneratorRequest(msgs []ChatMessage) bool {
	for _, m := range msgs {
		if m.Role == "system" && strings.Contains(m.Content, "You are a title generator.") {
			return true
		}
	}
	return false
}

// injectToolsOffCodeExecNote places toolsOffCodeExecutionSystemNote at the end
// of the final leading system message (or prepends a system message when none
// exists) when Tools are off on a turn that asks to run/compute code (P1/S1/U6).
// Placing it after memory, RAG, artifact, and codegen system messages prevents
// recalled examples (such as an earlier multiplication answer) from overriding
// the no-result rule on local models.
func injectToolsOffCodeExecNote(req *ChatCompletionRequest) {
	if req == nil || req.ToolsEnabled || isInternalTitleGeneratorRequest(req.Messages) || !turnWantsCodeExecution(req.Messages) {
		return
	}
	// Drop whitespace-only system placeholders (such as an empty conversation
	// root system node) so no blank system turn sits between the Tools-off rule
	// and the user prompt on local model chat templates.
	filtered := req.Messages[:0]
	for _, m := range req.Messages {
		if m.Role == "system" && strings.TrimSpace(m.Content) == "" {
			continue
		}
		filtered = append(filtered, m)
	}
	req.Messages = filtered

	lastSysIdx := -1
	for i := range req.Messages {
		if req.Messages[i].Role != "system" {
			break
		}
		lastSysIdx = i
	}
	if lastSysIdx >= 0 {
		if strings.HasSuffix(strings.TrimSpace(req.Messages[lastSysIdx].Content), toolsOffCodeExecutionSystemNote) {
			return
		}
		alreadyPresent := false
		for i := 0; i <= lastSysIdx; i++ {
			if strings.Contains(req.Messages[i].Content, toolsOffCodeExecutionSystemNote) {
				alreadyPresent = true
				req.Messages[i].Content = strings.TrimSpace(strings.ReplaceAll(req.Messages[i].Content, toolsOffCodeExecutionSystemNote, ""))
			}
		}
		if req.Messages[lastSysIdx].Content == "" {
			req.Messages[lastSysIdx].Content = toolsOffCodeExecutionSystemNote
		} else {
			req.Messages[lastSysIdx].Content = strings.TrimRight(req.Messages[lastSysIdx].Content, "\n") + "\n\n" + toolsOffCodeExecutionSystemNote
		}
		if !alreadyPresent {
			log.Printf("TOOLS_OFF_CODE_NOTE_INJECTED | model=%s conv=%s mode=merged extended_thinking=%v thinking_depth=%s",
				req.Model, req.ConversationID, req.ExtendedThinking, req.ThinkingDepth)
		}
		return
	}
	req.Messages = append([]ChatMessage{{
		Role:    "system",
		Content: toolsOffCodeExecutionSystemNote,
	}}, req.Messages...)
	log.Printf("TOOLS_OFF_CODE_NOTE_INJECTED | model=%s conv=%s mode=prepended extended_thinking=%v thinking_depth=%s",
		req.Model, req.ConversationID, req.ExtendedThinking, req.ThinkingDepth)
}
