package server

import (
	"context"
	"fmt"
	"log"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/llm"
)

// P0-210: the reply reserve, actually reserved.
//
// THE BUG, AS MEASURED
//
// The native-thinking path caps generation with
//
//	NumPredict: nativeR1Max + NativeReplyReserveTokens   (then 1024)
//
// which reads as "the thinking budget, plus a generous buffer for the reply".
// Ollama's num_predict is ONE pool covering thinking AND content, and nothing
// reserved the buffer. A model that keeps reasoning simply spends it.
//
// Four runs against the real local Ollama (temperature 0, num_ctx 8192,
// think:true, num_predict exactly as the server sets it). "content tokens" is
// the model's own tokenizer, obtained as a prompt_eval_count differential --
// never chars/4:
//
//	model        prompt   num_predict   eval_count   thinking tok   CONTENT tok   done
//	gemma4:12b   logic      1824          1824          1821             0         length
//	gemma4:12b   rust       1824          1824          1820             0         length
//	gemma4:e4b   logic      1324          1324          1321             0         length
//	gemma4:e4b   rust       1324          1324           268          1051         length
//
// eval_count == num_predict every time. On three of the four the model spent
// 100% of the budget thinking and the user got a stream that opened, ran for
// minutes, and closed with nothing in it. The fourth spent 79% on an answer
// that was itself cut off mid-sentence. The "generous response buffer" was
// never a buffer; it was just a larger thinking budget.
//
// WHY THE FIX IS HERE AND NOT IN THE CAP
//
// Three mechanisms were available:
//
//  1. Add more headroom to num_predict (what llm.EmitsReasoningTokens' doc
//     advises for its own callers). Rejected: it is the same single pool, so
//     headroom is thinking budget wearing a different name. It moves the
//     cliff, it does not remove it -- exactly the mistake P0-202 called out
//     about widening the 90s deadline.
//
//     Consulting llm.EmitsReasoningTokens at this cap site was the specific
//     form suggested, and on this path it is a tautology: the branch is
//     entered only when llm.IsThinkingCapableModel is true, and every prefix
//     in thinkingModelPrefixes (deepseek-r1, gemma4, qwq, phi4-reasoning,
//     phi4-mini-reasoning, magistral) is also a substring in
//     reasoningTokenModels. EmitsReasoningTokens cannot return false here.
//     It would have added a branch that never takes and changed no budget.
//
//  2. A separate backend cap for reasoning vs content. Rejected: Ollama's
//     /api/chat has no such parameter. There is one num_predict.
//
//  3. A hard floor below which generation stops thinking and starts
//     answering. CHOSEN, because the server is the only party that can see
//     the thinking/content split as it happens, and because it is the only
//     one of the three that GUARANTEES anything.
//
// The floor cannot be enforced by counting tokens client-side: Ollama's
// stream chunks are not one-per-token. Measured on gemma4:e4b, a run with
// eval_count 1324 delivered 1159 thinking chunks. Counting chunks would
// under-count by 12% and the floor would be a guess.
//
// So the floor is enforced with the only exact signal available -- Ollama's
// own done_reason -- and with a second call. Phase 1 is UNCHANGED: same
// messages, same think:true, same num_predict. The happy path costs nothing
// extra and behaves exactly as before. Only when phase 1 ends having emitted
// zero content because the budget ran out does the reserve pass run: the same
// conversation, the model's own reasoning handed back, and think:false, which
// makes every one of the reserved tokens an answer token by construction.
//
// Measured with the same harness, same prompts, same budgets:
//
//	model        prompt   phase-2 num_predict   CONTENT tok   done
//	gemma4:12b   logic          1024               1024        length  -> partial
//	gemma4:12b   rust           1024               1023        length  -> partial
//	gemma4:e4b   logic          1024                112        stop    -> complete
//
// Zero became 1024, 1023 and 112. That is the whole point of the ticket.
//
// AND END-TO-END, THROUGH THIS SERVER
//
// The table above drives Ollama directly with a bare user turn. Driven through
// the real handler against real Ollama -- same question, same model, same
// budgets, the only difference being the binary -- the reverted build and this
// one give:
//
//	build      model        completion_tokens   content chars   finish_reason
//	reverted   gemma4:12b        1824                 0            length
//	this       gemma4:12b        1961 (1824+137)    391            stop
//	this       gemma4:e4b        1476 (1324+152)    491            stop
//	this       gemma4:26b        1929 (1824+105)    273            stop
//
// All three models, all three context sizes, all three reasoning appetites:
// an answer where there was none. The reserve is additive and phase 1 is
// untouched, which is why one budget cannot starve another -- an easy question
// on gemma4:12b still finishes in 33 tokens with no reserve pass at all.
//
// One measured surprise worth keeping: through this server the reserve pass
// FINISHES (137 / 152 / 105 tokens, "stop") where the bare-prompt probe ran
// out at 1024. The difference is the system prompt -- effortGuidance's "lead
// with the answer, never pad" is what keeps a reserved reply inside its
// reserve. The prompt a sibling measured as load-bearing for artifacts is
// load-bearing here too, in the opposite direction: it is what makes 1024
// enough. Shortening prompts to reclaim reply budget would cost twice.
//
// WHEN THE RESERVE IS STILL NOT ENOUGH
//
// Two of the three bare-prompt reserve passes hit the reserve cap: the reply
// is real but unfinished. That is a genuine outcome, not a failure to handle
// however well the system prompt usually keeps a reply inside 1024, and it gets
// the two honest treatments the brief asks for and today's code gives neither
// of:
//
//   - partial: the answer streams, a marker is appended saying it was cut
//     short and why, and finish_reason is "length" so the client's existing
//     P0-211 unfinished-answer plumbing sees it.
//   - refusal: if even the reserve produces nothing, an explicit message says
//     the question exceeded this model's budget at this depth.
//
// The partial branch is not theoretical; it was driven live. Asking
// gemma4:12b for the puzzle answer AND a full annotated Rust solver produced
//
//	REPLY_RESERVE | model=gemma4:12b depth=standard outcome=partial
//	                reserve=1024 completion_tokens=1024 done_reason="length"
//	STREAM_INCOMPLETE | tokens=2848 finish_reason=length
//
// and the user saw 3409 characters of real answer ending in the marker,
// rather than an unfinished code block presented as a finished one.
//
// LATER CHANGE: THE POOL WAS RAISED, THINKING IS BOUNDED INSTEAD
//
// The tables above are history, measured at a 1024-token reply budget. That
// budget turned out to be too small for an ordinary rich answer, so the answer
// budget is now NativeAnswerBudgetTokens (4096) for both phase 1 and this
// pass. Mechanism 1 above (more headroom) was rejected because headroom is
// spent on thinking; what changed is that thinking is now cut by the server:
// phase 1 stops as soon as more than nativeThinkingByteBound bytes of thinking
// have arrived with no content, and goes to the reserve pass as if it had
// ended on "length". Once the first content byte arrives the bound stops
// applying.
//
// What never ships again is a clean empty stream that claims it stopped
// because the model had finished speaking.

// NativeAnswerBudgetTokens is the answer budget on the native-thinking path.
//
// Phase 1's num_predict is nativeR1Max + this, and the reserve pass is given
// exactly this many tokens. Ollama's num_predict is ONE pool for thinking and
// answer, so the pool has to be big enough for a real answer (explanation, a
// table and a code block) after the thinking budget has been spent. The old
// value, 1024, left a 1,824-token pool on gemma4:12b and cut an ordinary rich
// answer off mid-code (finish_reason length at 1824 tokens).
//
// The extra headroom would normally be spent on thinking, which is why it was
// not simply raised in P0-210. That is now prevented separately: while no
// content has arrived, thinking is bounded in bytes (nativeThinkingByteBound)
// and an over-long trace is handed to the reserve pass. So the headroom is
// answer budget in practice, not thinking budget.
//
// 4096 fits DefaultChatNumCtx (8192): a first-turn prompt measures about 1,900
// tokens and the reserve pass's prompt about 2,060, so prompt + 4096 stays
// inside the window. A long conversation can still overflow it; that is the
// existing num_ctx limit, not something this value changes.
const NativeAnswerBudgetTokens = 4096

// NativeReplyReserveTokens is the reply budget the reserve pass spends. It is
// the same budget phase 1 reserves for the answer, so a rescued turn gets no
// less room than one that thought briefly. Kept as its own name because the
// partial marker, the refusal text and the desktop tests refer to it.
const NativeReplyReserveTokens = NativeAnswerBudgetTokens

// nativeThinkingBytesPerTokenTenths converts a token budget into a byte bound for
// thinking text. It is a measured ratio for gemma4:12b (about 2,160 bytes for
// roughly 500 tokens, and about 7,800 bytes for the old 1,824-token
// all-thinking run), written as tenths so it stays integer arithmetic. There
// is no tokenizer on this path and chars/4 is not a token count; this is only
// used to size a BYTE bound, never to report tokens.
const nativeThinkingBytesPerTokenTenths = 43

// nativeLegacyReplyTokens is the reply allowance of the pool that used to cap
// generation (nativeR1Max + 1024). It now only sizes the thinking byte bound.
const nativeLegacyReplyTokens = 1024

// nativeThinkingByteBound is how many bytes of thinking phase 1 may receive
// while it has emitted no content at all. Past it the stream is stopped and the
// reserve pass runs, as if phase 1 had ended on done_reason "length".
//
// It is derived from the thinking budget plus the original 1024-token reply
// allowance, so it cuts thinking about where the old 1,824-token pool did:
// (800+1024) * 4.3 = 7,843 bytes at standard depth on a 14B+ model, 5,547 at
// quick (266) and 14,707 at deep (2,400). Depth still changes the bound.
func nativeThinkingByteBound(nativeR1Max int) int {
	return (nativeR1Max + nativeLegacyReplyTokens) * nativeThinkingBytesPerTokenTenths / 10
}

// replyReserveRecapBytes bounds how much of the model's own reasoning is
// handed back in the reserve pass.
//
// Deliberately a BYTE bound, not a token estimate -- there is no tokenizer on
// this path and chars/4 is not a token count. It is chosen conservatively:
// the largest measured phase-1 reasoning trace was 6860 bytes at
// ThinkingDepth "deep", and its reserve-pass prompt measured 2058 prompt
// tokens against DefaultChatNumCtx of 8192, leaving room for a real
// conversation ahead of it. The TAIL is kept, because the conclusions a model
// reaches last are the ones an answer is built from.
const replyReserveRecapBytes = 6000

// replyReserveClient is the single capability the reserve pass needs: a
// stream with thinking OFF. llm.Client.ChatStreamWithOptions sets
// think:false explicitly for thinking-capable models, which is what makes the
// reserved budget spend on content rather than more reasoning.
type replyReserveClient interface {
	ChatStreamWithOptions(ctx context.Context, model string, messages []llm.Message,
		opts *llm.Options, callback llm.StreamCallback) error
}

// ReplyReserveOutcome is what the reserve pass managed to produce.
type ReplyReserveOutcome string

const (
	// ReplyReserveComplete: the reserved budget produced an answer that ended
	// on its own terms.
	ReplyReserveComplete ReplyReserveOutcome = "complete"
	// ReplyReservePartial: the reserved budget produced an answer and then ran
	// out. Marked in-band and reported as finish_reason "length".
	ReplyReservePartial ReplyReserveOutcome = "partial"
	// ReplyReserveRefused: the reserved budget produced nothing at all. An
	// explicit refusal is emitted; the stream is never left silently empty.
	ReplyReserveRefused ReplyReserveOutcome = "refused"
	// ReplyReserveFailed: the reserve pass could not run (transport error).
	ReplyReserveFailed ReplyReserveOutcome = "failed"
)

// ReplyReserveResult reports what happened, so the caller can finalise the
// stream and so tests can assert on it without scraping logs.
type ReplyReserveResult struct {
	Outcome ReplyReserveOutcome
	// Content is everything emitted by the reserve pass, marker included.
	Content string
	// Tokens is the upstream completion-token count for the reserve pass.
	Tokens int
	// PromptTokens is the upstream prompt-token count for the reserve pass.
	PromptTokens int
	// IncompleteReason is "length" when the answer is partial, "" otherwise.
	// Fed to the caller's finish_reason so the client is told the truth.
	IncompleteReason string
	// Err is set only for ReplyReserveFailed.
	Err error
}

// ReplyReserveNeeded reports whether phase 1 ended in the measured failure:
// it reasoned, it emitted no content at all, and the reason it stopped was a
// budget running out rather than the model deciding it was done.
//
// It also covers a normal "stop": measured on gemma4:12b, a model can reason for
// ~180 tokens, decide the work belongs to a tool it was not given, and finish
// on "stop" with no content at all. The user would see an empty bubble. A
// second pass with thinking off turns that reasoning into words.
//
// Conditions that matter. A model that emitted one token of answer does not
// need rescuing; a model that produced no reasoning either did not reason its
// way here, it failed; and an unknown or missing done reason (a dropped
// connection, a cancel) is not a finished turn, so it is left alone. Callers
// must also skip this on a transport error or a user cancel.
func ReplyReserveNeeded(contentLen int, reasoning string, doneReason string) bool {
	if contentLen > 0 {
		return false
	}
	if strings.TrimSpace(reasoning) == "" {
		return false
	}
	return doneReason == backend.DoneReasonLength || doneReason == backend.DoneReasonTruncated ||
		doneReason == backend.DoneReasonStop
}

// replyReserveBudgetRanOut reports whether phase 1 ended because a budget ran
// out, as opposed to the model finishing on "stop" without an answer. It picks
// the wording of the marker and the refusal so neither claims a budget ran out
// when it did not.
func replyReserveBudgetRanOut(doneReason string) bool {
	return doneReason != backend.DoneReasonStop
}

// replyReserveRecap trims reasoning to the tail that fits the recap bound.
func replyReserveRecap(reasoning string) string {
	if len(reasoning) <= replyReserveRecapBytes {
		return reasoning
	}
	tail := reasoning[len(reasoning)-replyReserveRecapBytes:]
	// Start at a rune boundary so the recap is not handed back as mojibake.
	for i := 0; i < 4 && i < len(tail); i++ {
		if tail[i]&0xC0 != 0x80 {
			tail = tail[i:]
			break
		}
	}
	return "[earlier reasoning omitted]\n" + tail
}

// replyReservePrompt is the turn appended for the reserve pass.
//
// It is a user turn on purpose. An assistant turn carrying the reasoning
// would invite the model to continue reasoning from it, which is the thing
// the reserve exists to stop.
func replyReservePrompt(reasoning string, budgetRanOut bool) string {
	lead := "[Your reasoning budget for this turn is exhausted. This is your reserved reply budget.]"
	if !budgetRanOut {
		lead = "[You finished reasoning but wrote no answer. This is your reply turn.]"
	}
	return lead + "\n\n" +
		"Your reasoning so far:\n\n" + replyReserveRecap(reasoning) +
		"\n\nStop reasoning now and write the final answer to the original question. " +
		"Lead with the answer. Do not restate the reasoning above and do not ask for more time."
}

// ReplyReservePartialMarker is appended to an answer the reserve could not
// finish. Exported so the test asserts the exact bytes a user would see.
func ReplyReservePartialMarker(model string, depth string) string {
	return fmt.Sprintf(
		"\n\n---\n_Answer cut short. `%s` spent its whole reasoning budget before answering, "+
			"so this reply came out of the reserved %d-token reply budget — which also ran out. "+
			"Narrow the question, or lower the thinking depth from %q._",
		model, NativeReplyReserveTokens, describeThinkingDepth(depth))
}

// ReplyReserveStoppedPartialMarker is the partial marker for a turn whose first
// pass finished on "stop" with only reasoning, and whose second pass ran out.
// Begins with the same sentinel the desktop looks for.
func ReplyReserveStoppedPartialMarker(model string) string {
	return fmt.Sprintf(
		"\n\n---\n_Answer cut short. `%s` reasoned without writing an answer, so this reply "+
			"came from a second pass with a %d-token budget, which ran out. Ask for a narrower answer "+
			"or press Continue._",
		model, NativeReplyReserveTokens)
}

// ReplyReserveStoppedRefusalText is emitted when the first pass ended on "stop"
// with reasoning only, and the second pass produced nothing either. No budget
// ran out, and the text does not say one did.
func ReplyReserveStoppedRefusalText(model string) string {
	return fmt.Sprintf(
		"I couldn't answer this one. `%s` reasoned about it but wrote no answer, and a second "+
			"pass asking it to answer directly produced none either. Try rephrasing the question "+
			"or choosing a different model.", model)
}

// ReplyReserveRefusalText is emitted when even the reserved budget produced
// nothing. It says what actually happened rather than inventing an answer.
func ReplyReserveRefusalText(model string, depth string) string {
	return fmt.Sprintf(
		"I couldn't answer this one. `%s` used its entire generation budget reasoning and "+
			"produced no answer even from the reserved %d-token reply budget, which means this "+
			"question is harder than this model's budget at %q depth. Try a narrower question, "+
			"a lower thinking depth, or a larger model.",
		model, NativeReplyReserveTokens, describeThinkingDepth(depth))
}

// describeThinkingDepth renders the depth the way the UI labels it. An empty
// depth is "standard" -- the same default thinkingLimits applies.
func describeThinkingDepth(depth string) string {
	switch depth {
	case "quick", "deep":
		return depth
	default:
		return "standard"
	}
}

// runReplyReservePass spends the reserved reply budget on an answer.
//
// emit is called with each content fragment as it arrives, so the reserve
// pass streams exactly like the phase it is rescuing -- the user sees tokens
// appear, not a pause followed by a block. It is also called with the marker
// or refusal text, so those reach the same place the answer does.
//
// The pass asserts it applied: every exit sets an Outcome, and the refusal
// branch guarantees Content is non-empty on any outcome but ReplyReserveFailed.
func runReplyReservePass(
	ctx context.Context,
	client replyReserveClient,
	model string,
	depth string,
	messages []llm.Message,
	reasoning string,
	numCtx int,
	phase1DoneReason string,
	emit func(string),
) ReplyReserveResult {
	reservePrompt := replyReservePrompt(reasoning, replyReserveBudgetRanOut(phase1DoneReason))
	reserveMessages := make([]llm.Message, 0, len(messages)+1)
	reserveMessages = append(reserveMessages, messages...)
	reserveMessages = append(reserveMessages, llm.Message{Role: "user", Content: reservePrompt})

	opts := &llm.Options{NumPredict: NativeReplyReserveTokens, NumCtx: numCtx}

	var answer strings.Builder
	var tokens, promptTokens int
	var doneReason string

	err := client.ChatStreamWithOptions(ctx, model, reserveMessages, opts, func(chunk llm.StreamChunk) {
		if chunk.Error != nil {
			return
		}
		if chunk.Content != "" {
			answer.WriteString(chunk.Content)
			emit(chunk.Content)
		}
		if chunk.CompletionTokens > 0 || chunk.PromptTokens > 0 {
			tokens = chunk.CompletionTokens
			promptTokens = chunk.PromptTokens
		}
		if chunk.DoneReason != "" && doneReason == "" {
			doneReason = chunk.DoneReason
		}
	})

	res := ReplyReserveResult{
		Content:      answer.String(),
		Tokens:       tokens,
		PromptTokens: promptTokens,
	}

	if err != nil {
		res.Outcome = ReplyReserveFailed
		res.Err = err
		log.Printf("REPLY_RESERVE | model=%s depth=%s outcome=failed err=%v", model, depth, err)
		return res
	}

	switch {
	case strings.TrimSpace(answer.String()) == "":
		// The reserve produced nothing. Say so out loud. This is the branch
		// that replaces today's clean empty stream.
		refusal := ReplyReserveRefusalText(model, depth)
		if !replyReserveBudgetRanOut(phase1DoneReason) {
			refusal = ReplyReserveStoppedRefusalText(model)
		}
		emit(refusal)
		res.Content = refusal
		res.Outcome = ReplyReserveRefused

	case backend.IsIncompleteDoneReason(doneReason):
		marker := ReplyReservePartialMarker(model, depth)
		if !replyReserveBudgetRanOut(phase1DoneReason) {
			marker = ReplyReserveStoppedPartialMarker(model)
		}
		emit(marker)
		res.Content = answer.String() + marker
		res.IncompleteReason = backend.DoneReasonLength
		res.Outcome = ReplyReservePartial

	default:
		res.Outcome = ReplyReserveComplete
	}

	log.Printf("REPLY_RESERVE | model=%s depth=%s outcome=%s reserve=%d completion_tokens=%d prompt_tokens=%d done_reason=%q",
		model, depth, res.Outcome, NativeReplyReserveTokens, res.Tokens, res.PromptTokens, doneReason)
	return res
}
