// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"context"
	"encoding/json"
	"fmt"
	gopath "path"
	"strings"

	"github.com/thornveil-ai/rigrun/internal/backend"
	"github.com/thornveil-ai/rigrun/internal/diff"
)

// Argue against every control before it ships.
//
// The rest of this package asks whether code is CORRECT. Nothing asks whether a
// control should exist, and those are different questions with different
// failure modes: a button can compile, pass every test, do exactly what its
// author intended, and still make the product worse.
//
// The case that produced this. A build history list was added to the bottom of
// the message transcript, reading "Show past builds (78)". It worked. It was
// typed, tested and rendered correctly. It was also wrong in four ways at once:
// a transcript is one conversation and the list was every build globally;
// seventy-eight flat entries distinguished by truncated goal text is not
// browsable and only grows; it sat below the message list where the newest
// message belongs; and it was an empty state answering "you have no build here"
// with "here are seventy-eight from elsewhere". None of that is a defect any
// compiler, test or type-checker can see.
//
// So the review is adversarial ON PURPOSE, in the same way the breaker is.
// A reviewer asked "is this good?" says yes; a reviewer required to make the
// strongest case AGAINST first has to actually look. The verdict then has to
// beat that case rather than merely coexist with it.
//
// This one is honestly an OPINION, unlike the rest of the gates here, and it is
// labelled as such everywhere it surfaces. It cannot be executed and it should
// never silently block work — it argues, records the argument, and a person
// decides.

// UIVerdict is one adversarial review of a user-facing change.
type UIVerdict struct {
	// Against is the strongest case that this should not ship, written first
	// and deliberately. Asked second it becomes a formality.
	Against string `json:"against"`
	// For is the case that it should, having read the case against.
	For string `json:"for"`
	// Ruling is approve | narrow | reject.
	//
	// "narrow" exists because most bad UI additions are a good idea at the
	// wrong scope — the history list was genuinely wanted, for ONE conversation
	// rather than all of them — and a gate offering only yes or no pushes those
	// through as yes.
	Ruling string `json:"ruling"`
	// Because is the one-line reason, in the user's terms rather than the
	// code's.
	Because string `json:"because"`
	// Simpler is what would serve the same need with less, when there is one.
	Simpler string `json:"simpler,omitempty"`
}

// Approved reports whether the change may ship unchanged.
func (v UIVerdict) Approved() bool { return strings.EqualFold(strings.TrimSpace(v.Ruling), "approve") }

// Rejected reports whether the reviewer argued it should not ship at all.
func (v UIVerdict) Rejected() bool { return strings.EqualFold(strings.TrimSpace(v.Ruling), "reject") }

const uiAdvocateSystem = `You argue against user interface changes, and you are hard to convince.

Something has been added to a product's interface. Your job is NOT to check whether it works — that is already known. Your job is to decide whether a person is better off with it than without it.

Write the case AGAINST first, before you have decided anything, and make it the strongest one available. Then write the case FOR, having read your own objection. Then rule.

Judge against these, in this order:

1. WHO IS THIS FOR, and what were they doing when they needed it? A control added for a case nobody is in is clutter, however well built.
2. IS THE SCOPE RIGHT? Most bad additions are a good idea at the wrong scope — showing everything when the user wanted this one, or this one when they wanted everything. Say which.
3. IS IT WHERE IT WOULD BE LOOKED FOR? A control in the wrong place is not found, and a control nobody finds is worse than absent, because it also took space.
4. DOES IT SCALE? A list of three is fine and the same list of eighty is unusable. Ask what it looks like after a year of use.
5. WHAT DOES IT COST? Every control competes for attention with every other one. What gets harder to see because this is now on screen?
6. IS THERE A SIMPLER ANSWER? Often the need is real and the answer is smaller — a default, a sort order, or an existing control doing slightly more.
7. DOES THE DIFF ADD A PUBLIC NAME NOBODY ASKED FOR? You are shown what CHANGED, not only the finished result, and you are shown exactly what the change now lets the rest of the program reach. A new export, a default export, a re-export, a new module boundary — anything a stranger could now import — is a promise to keep that name working, made on behalf of people who will depend on it. A promise nobody requested and nothing uses is one somebody maintains for free, and it is the commonest defect in this codebase. If the change adds surface the task did not ask for, name it and rule "narrow": the change itself may be exactly right and the extra door is not part of it.

Rules:
- Rule "reject" when the need is not real or is already served. Rule "narrow" when the need is real and the change overshoots it. Rule "approve" when the objection you constructed does not survive contact with the case for it.
- YOU MUST BE ABLE TO APPROVE. You were asked to argue against this, and arguing well includes admitting when the argument fails. A reviewer who never approves is not strict, it is broken: if every change gets the same ruling, the ruling carries no information and the next person stops reading it. Some changes are simply right.
- Test your own objection before ruling on it. Would a reasonable person change the design because of it, or is it a quibble about placement and wording that costs the user nothing? Only the first is grounds to withhold approval.
- Do not object to a label for being specific. "Continue (keeps 2)" tells a user what they get; "Continue" makes them guess. Concrete beats vague, and dynamic text is not a defect.
- Do not review the code. Style, naming and structure are somebody else's job. THE PUBLIC SURFACE IS NOT STYLE: what a module exposes is a product decision and it is yours. This line is here because it was got wrong — an unrequested default export was waved through as "not a UI decision", and it is now dead API in a repository whose build fails on exactly that.
- Do not invent users. If you cannot name who wanted this and what they were doing, that itself is the objection.
- Be concrete. "Could be confusing" is not an objection; "a user in one conversation is shown builds from every other conversation" is.

Respond with a JSON object and nothing else:
{"against": "...", "for": "...", "ruling": "approve|narrow|reject", "because": "...", "simpler": "..."}`

func uiAdvocateUser(change UIChange) string {
	var b strings.Builder
	fmt.Fprintf(&b, "WHAT WAS ADDED OR CHANGED:\n%s\n\n", strings.TrimSpace(change.Summary))

	if strings.TrimSpace(change.Where) != "" {
		fmt.Fprintf(&b, "WHERE IT APPEARS:\n%s\n\n", strings.TrimSpace(change.Where))
	}
	if strings.TrimSpace(change.Trigger) != "" {
		fmt.Fprintf(&b, "WHEN IT APPEARS:\n%s\n\n", strings.TrimSpace(change.Trigger))
	}
	if strings.TrimSpace(change.Need) != "" {
		fmt.Fprintf(&b, "THE NEED IT WAS BUILT FOR, in the author's words:\n%s\n\n", strings.TrimSpace(change.Need))
	}
	// The surface delta and the diff come BEFORE the finished markup, and the
	// order is part of the fix. A reviewer handed a rendered component first
	// reviews the component; the one line that mattered in the case this was
	// written for was invisible in the result and existed only in the change.
	if strings.TrimSpace(change.Surface) != "" {
		fmt.Fprintf(&b, "WHAT THIS CHANGE NOW LETS THE REST OF THE PROGRAM REACH:\n%s\n\n",
			strings.TrimSpace(change.Surface))
	}
	if strings.TrimSpace(change.Diff) != "" {
		fmt.Fprintf(&b, "THE DIFF — this is what changed, and it is what you are ruling on:\n%s\n\n",
			strings.TrimSpace(change.Diff))
	}
	if strings.TrimSpace(change.Markup) != "" {
		fmt.Fprintf(&b, "THE RESULT IN FULL, for context:\n%s\n\n", strings.TrimSpace(change.Markup))
	}
	b.WriteString("Make the case against it first. Then the case for it. Then rule.")
	return b.String()
}

// UIChange is what the reviewer is shown.
type UIChange struct {
	// Summary is what a person would say was added, in one or two sentences.
	Summary string
	// Where it renders — the screen and the region, not the file.
	Where string
	// Trigger is when it appears, which is often where the objection lives: a
	// control that only shows in a state nobody reaches is clutter that also
	// cannot be found.
	Trigger string
	// Need is the author's stated reason. Included so the reviewer can test the
	// claim rather than guess at it — and so "no stated need" is visible.
	Need string
	// Markup is the JSX or HTML, when there is a manageable amount.
	Markup string
	// Diff is what actually CHANGED, in unified form.
	//
	// P2-7. The reviewer used to be shown only the finished component, and a
	// reviewer shown a finished component reviews the idea. It approved a diff
	// containing an unrequested, unused `export default` duplicating a named
	// export both call sites already used, because an export is invisible in
	// the rendered result and looks like nobody's business. It is somebody's:
	// what a module lets the rest of the program reach is a product decision,
	// and this is the only reviewer in the loop asked to make those.
	Diff string
	// Surface is the public API the change adds, split into what the task asked
	// for and what it did not.
	//
	// Stated separately rather than left to be noticed in the diff. The finding
	// is one line in a hundred, it is the least eye-catching line of the
	// hundred, and "it was in the diff we showed you" is how every review that
	// misses something defends itself.
	Surface string
}

// ReviewUIChange asks a model to argue against a user-facing change.
//
// Runs on the BREAKER endpoint. That role already exists to look for reasons
// something is wrong, and pointing the same disposition at the interface keeps
// the reviewer independent of whoever wrote it — the verifier grades against
// criteria, and criteria are exactly what a bad-but-working control satisfies.
func (r *Runner) ReviewUIChange(ctx context.Context, change UIChange) (UIVerdict, error) {
	ep, err := r.roleEndpoint(backend.RoleBreaker)
	if err != nil {
		if ep, err = r.roleEndpoint(backend.RoleVerifier); err != nil {
			return UIVerdict{}, fmt.Errorf("no reviewer configured: %w", err)
		}
	}

	res, err := r.complete(ctx, "breaker", ep, []Message{
		{Role: "system", Content: uiAdvocateSystem},
		{Role: "user", Content: uiAdvocateUser(change)},
	}, CallOptions{
		// Low temperature: this is a judgement to be argued, not brainstormed.
		Temperature:  0.15,
		MaxTokens:    r.cfg.BreakerReportMaxTokens,
		JSONObject:   true,
		NudgeOnEmpty: "Give the JSON object now: against, for, ruling, because, simpler.",
	})
	if err != nil {
		return UIVerdict{}, err
	}

	obj, err := extractJSONObject(res.Content)
	if err != nil {
		return UIVerdict{}, fmt.Errorf("ui review was not JSON: %w", err)
	}
	var v UIVerdict
	if err := json.Unmarshal([]byte(obj), &v); err != nil {
		return UIVerdict{}, fmt.Errorf("ui review did not parse: %w", err)
	}

	// A missing ruling is not an approval.
	//
	// Defaulting to approve would make silence a yes, and a gate that says yes
	// when it fails is not a gate — it is the shape of one, which is worse
	// because it looks like protection.
	return normalizeVerdict(v), nil
}

// normalizeVerdict makes an unusable ruling safe.
//
// Extracted so a test can exercise THIS rather than a copy of it. The first
// version of that test reimplemented the rule inline, so flipping the real
// default from "narrow" to "approve" — turning a failed review into a silent
// pass — left the test green. Fourth time in one day that testing a copy of the
// logic instead of the logic hid exactly the defect the test was written for.
func normalizeVerdict(v UIVerdict) UIVerdict {
	switch strings.ToLower(strings.TrimSpace(v.Ruling)) {
	case "approve", "narrow", "reject":
		return v
	}
	// Silence is not consent. A reviewer that failed to answer must never read
	// as approval: that is a gate shaped like protection, which is worse than
	// no gate because people trust it.
	v.Ruling = "narrow"
	v.Because = "the reviewer gave no clear ruling, so this is held for a human rather than passed"
	return v
}

// touchesInterface reports whether a task's files are user-facing.
//
// Extension-based, because that is what is reliably known at this point. A .tsx
// or .vue file is a component by construction; a .ts file may be anything, so it
// is excluded rather than guessed at — a review of a data layer that mistook it
// for an interface would be noise, and noise is how a reviewer gets ignored.
func touchesInterface(files []GeneratedFile) bool {
	for _, f := range files {
		switch strings.ToLower(gopath.Ext(SafeRelPath(f.Path))) {
		case ".tsx", ".jsx", ".vue", ".svelte":
			return true
		}
	}
	return false
}

// summariseUIChange describes a task's interface work for the reviewer.
//
// The reviewer needs what a PERSON would say was added, and it also needs the
// change itself. Those were treated as alternatives once, and the comment here
// used to argue for the first against the second: "given a diff it reviews
// code, which is somebody else's job". That is right about style and wrong
// about surface, and the difference cost a merge. Shown a finished component,
// the reviewer approved a diff that added an unrequested, unused `export
// default` — invisible in the rendered result, plainly visible in the change.
//
// So it now gets three things in a deliberate order: what the change now lets
// the rest of the program reach, the diff, and the finished markup last.
func summariseUIChange(task Task, before, files []GeneratedFile, owned map[string]bool) UIChange {
	var markup strings.Builder
	const budget = 6000
	for _, f := range files {
		if !touchesInterface([]GeneratedFile{f}) {
			continue
		}
		if markup.Len() > budget {
			break
		}
		fmt.Fprintf(&markup, "\n--- %s ---\n%s\n", SafeRelPath(f.Path), f.Content)
	}

	need := strings.TrimSpace(task.Detail)
	if need == "" {
		// An absent reason is itself worth reviewing: "nobody said who wanted
		// this" is one of the stronger objections available.
		need = "(the task gave no reason for this change)"
	}
	return UIChange{
		Summary: strings.TrimSpace(task.Title),
		Need:    need,
		Markup:  markup.String(),
		Diff:    interfaceDiff(before, files),
		Surface: describeSurface(task, before, files, owned),
	}
}

// interfaceDiff renders what changed in the user-facing files, in unified form.
//
// Only the interface files, and only the hunks: the reviewer's question is about
// the change, and pasting two whole components so it can spot the difference is
// how a reviewer ends up reviewing the finished thing instead. A file this task
// created has no "before", so its diff is the file — correctly, since all of it
// is new.
func interfaceDiff(before, files []GeneratedFile) string {
	prev := make(map[string]string, len(before))
	for _, f := range before {
		prev[SafeRelPath(f.Path)] = f.Content
	}

	var b strings.Builder
	const budget = 8000
	for _, f := range files {
		if !touchesInterface([]GeneratedFile{f}) || b.Len() > budget {
			continue
		}
		rel := SafeRelPath(f.Path)
		was := prev[rel]
		if was == f.Content {
			continue
		}
		// Bounded rather than trusted. ComputeDiff is an LCS over lines and its
		// table is len(old) x len(new) ints, which is fine for a component and
		// is not fine for a generated bundle. Saying so beats either a silent
		// truncation or an allocation nobody predicted.
		if lines(was) > maxDiffLines || lines(f.Content) > maxDiffLines {
			fmt.Fprintf(&b, "\n--- %s ---\n(too large to diff here: %d lines before, %d after)\n",
				rel, lines(was), lines(f.Content))
			continue
		}
		b.WriteString(diff.FormatUnifiedDiff(diff.ComputeDiff(rel, was, f.Content)))
	}
	return b.String()
}

// maxDiffLines bounds the LCS table to roughly a megabyte per side.
const maxDiffLines = 4000

func lines(s string) int {
	if s == "" {
		return 0
	}
	return strings.Count(s, "\n") + 1
}

// reviewInterfaceWork argues about a finished task's user-facing changes.
//
// Runs AFTER the task has cleared its own gates, and never blocks it. The
// question is not whether the code works — that is already settled — but
// whether a person is better off with the control than without it, and that is
// a judgement to record and hand to a human, not a verdict to enforce.
func (r *Runner) reviewInterfaceWork(
	ctx context.Context, task Task, before, files []GeneratedFile, owned map[string]bool,
) *UIVerdict {
	if r.cfg.SkipUIReview || !touchesInterface(files) {
		return nil
	}
	if ctx.Err() != nil {
		return nil
	}

	r.emit(Event{Kind: "breaker", TaskID: task.ID,
		Ask:     "Argue against this interface change before it ships.",
		Message: "reviewing whether this change is good for the user, not whether it works"})

	v, err := r.ReviewUIChange(ctx, summariseUIChange(task, before, files, owned))
	if err != nil {
		// Said out loud rather than dropped. A review that did not happen must
		// not be mistaken for one that found nothing.
		r.emit(Event{Kind: "breaker", TaskID: task.ID,
			Message: "the interface review could not be completed — this change was not argued about",
			Detail:  []string{err.Error()}})
		return nil
	}

	status := StatusVerified
	msg := "the interface change was argued against and survived"
	if !v.Approved() {
		status = StatusUnverified
		msg = fmt.Sprintf("interface review says %s: %s", v.Ruling, v.Because)
	}
	detail := []string{"AGAINST: " + v.Against}
	if strings.TrimSpace(v.Simpler) != "" {
		detail = append(detail, "SIMPLER: "+v.Simpler)
	}
	detail = append(detail, "This is an opinion, not a gate — the task is not blocked by it.")
	r.emit(Event{Kind: "breaker", TaskID: task.ID, Status: status, Message: msg, Detail: detail})
	return &v
}
