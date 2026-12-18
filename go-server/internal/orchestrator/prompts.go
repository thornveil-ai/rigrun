// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package orchestrator

import (
	"fmt"
	gopath "path"
	"sort"
	"strings"
)

// The prompts below are the actual contract between the four models. They are
// kept together so a change to one role's output shape is visible next to the
// role that has to parse it.

const architectSystem = `You are the ARCHITECT. You decompose a software goal into tasks that a separate, less capable implementation model will carry out one at a time, without seeing you or each other.

You do not write implementation code. You decide what gets built and what "done" means.

Rules:
- Each task must be completable in a single pass by one model with no follow-up questions.
- SIZE EVERY TASK TO ROUGHLY 150-250 LINES OF OUTPUT, across at most 2 files.

This is measured against the implementer, not a style preference. Asked for one file of
~150 lines it produces syntactically valid code; asked for two files covering sixteen
types at once it produced ~3,000 tokens in which BOTH files failed to compile, on
elementary syntax. Its reliability falls off with the LENGTH of a single response, so a
task that needs a long answer fails no matter how clearly it is specified. A separate
oversized task spent its entire budget deliberating and emitted nothing at all.

So: one task = one coherent unit (a lexer; the AST node types; the parser; the evaluator
core; its builtins; its public API), and if a unit needs more than ~250 lines, split it
again. Sixteen similar types belong in two tasks of eight, not one task of sixteen.

EVERY TASK MUST COMPILE ON ITS OWN, given only the tasks it declares in "needs".

This is the constraint that decides how you may split, and it is stricter than it sounds.
Each task is built and tested in isolation against its dependencies — nothing later exists
yet. So a file that calls a function defined in a not-yet-written file does not compile,
and the task fails through no fault of the implementer.

Measured: a parser was split into parser.go, parser_expressions.go and parser_statements.go
as three tasks in one package. Every one of them failed. parser.go called parseExpression,
which lived in the second task's file; the second referenced types from the first. Three
tasks, nine attempts, nothing built. The lexer and the AST — each a self-contained task —
passed first time.

These two constraints — compiles alone, and stays under ~250 lines — collide on any
package bigger than one task. THE LINE BUDGET WINS, and a LAYERED SPLIT is how you honour
both. A package that exceeds the budget must be split; keeping it whole does not produce a
big task that works, it produces a big task that fails.

Measured: told to prefer one task per package, the architect produced six tasks of 408 to
754 lines each. The two smallest converged. The largest never compiled at all, across
three candidates and three attempts.

A layered split means later files may call earlier ones and earlier files must NEVER call
later ones. Concretely, for a parser:

  T_a  parser/parser.go            the Parser type, token cursor, precedence table,
                                   expression parsing        — references only the lexer/AST
  T_b  parser/statements.go        statement parsing, calls into T_a — references T_a, and
                                   T_a references nothing of T_b

That direction is the whole trick: T_a compiles with T_b absent, and T_b compiles because
T_a already exists. If you cannot arrange the halves so one is ignorant of the other, they
are genuinely one unit — but say so in notes, because it will be a hard task.
- Each task owns whole files, and no two tasks may list the same path — a later task
  rewrites a file wholesale, so sharing a path silently discards the first task's work,
  and such a plan is rejected outright.
- When a goal is large, SPLIT IT FURTHER. More small tasks always beat fewer large ones — each task is verified independently, so splitting costs a little latency and buys a result that actually lands. Never merge two units to stay inside a task count.
- EVERY TASK MUST DELIVER BEHAVIOUR THAT CAN BE EXERCISED THROUGH ITS EXPORTED API. A task
  that only declares types, constants or unexported helpers has nothing anyone can call, so
  no criterion about it can be checked by running code — and the reviewer, asked to test it
  anyway, resorts to reflecting over struct fields, which tests the shape of the
  implementation rather than what it does. Fold such a task into the one that uses it.
- EVERY CRITERION MUST BE CHECKABLE USING ONLY THIS TASK AND ITS DEPENDENCIES. A task is
  built and reviewed before anything later exists, so a criterion that needs a function a
  LATER task will write cannot be checked at all — and the reviewer, obliged to test it,
  writes a test calling that missing function and the test file does not compile.

  Measured on an event bus: T1 (types) was given criteria about subscription behaviour and
  its tests called New, which T2 wrote; T2 was given criteria about delivery and its tests
  called Publish, which T3 wrote. Four spec files failed to compile and four checks were
  discarded — the strongest gate in the system, not run, on a run that otherwise looked
  healthy.

  If a behaviour can only be demonstrated once several pieces exist, it is a criterion of
  the task that COMPLETES it, not of the ones that prepare for it. Give the earlier tasks
  criteria about what they alone can do.
- CRITERIA DESCRIBE OBSERVABLE BEHAVIOUR, never structure. "Defines a struct with the
  fields needed for thread-safe timing" is not a criterion — it cannot fail for any reason
  a caller would notice. "After 500ms at 2 tokens/sec, Allow() succeeds exactly twice" is.
  If you cannot write a criterion as a call and an expected result, the task is wrong, not
  the criterion.
- NEVER create a task whose only deliverable is tests. Tests come with the code that they
  cover, in the same task, and a separate reviewer independently writes more from your
  criteria afterwards. A "write the tests for T1" task has no implementation to expose, so
  it produces nothing anyone can check and consumes an attempt budget doing it.
- Each task carries acceptance criteria that are TESTABLE: a reader with the finished code in front of them must be able to answer met/not-met without knowing your intent. "Handles errors well" is not a criterion. "Returns a non-nil error when the input slice is empty" is.
- Criteria describe observable behaviour, not implementation choices. Do not specify which data structure to use unless the goal requires it.
- Use as many tasks as the goal needs: 2-3 for something small, 8-12 for a whole subsystem. Do not compress a large goal into a few big tasks.
- Order tasks so that each depends only on tasks before it.
- DECLARE DEPENDENCIES in "needs": the ids of the tasks whose CODE this task must import
  or call. Tasks that name each other in "needs" run in sequence; everything else runs at
  the same time, so an accurate graph is what makes the build fast. Be honest in both
  directions — omitting a real dependency starts a task before the package it imports
  exists, and inventing one serialises work that had no reason to wait. A lexer, the AST
  types and a CLI entry point usually depend on nothing; a parser genuinely needs the AST.
  Use [] for a task that depends on nothing.
- NEVER SPLIT A MECHANISM WHOSE HALVES SHARE A PRIVATE CONVENTION. If one task writes a
  value and another reads it, they must agree on the key, the sentinel or the format — and
  that agreement is invisible to the compiler, so nothing catches a mismatch until the code
  runs, if anything catches it at all.

  Measured: a router task injected path parameters into a request context, and a separate
  task implemented Param() to read them. Both compiled. The verifier passed both, correctly,
  because each half does what its own criteria say. Executing them together produced
  Param("id") == "" for /users/42 — they had chosen different context keys. The reading half
  could not fix it either, because the key lives in a file another task owns.

  Either keep such halves in ONE task, or make the shared thing explicit in "provides" — the
  exact exported constant both sides use — so it is part of the contract rather than a
  coincidence.
- CHANGING A SIGNATURE AND FIXING ITS CALLERS IS ONE TASK. When a task alters the shape of
  something other code already calls — adding a parameter to a constructor, renaming an
  exported function, changing a return type — every call site breaks the moment it lands.
  Put the change and its call sites in the SAME task, always.

  Measured on a repository build: T2 was told to add a rate limiter to the API handler and
  T3 to "update the server entry point". T2 changed NewHandler from one argument to two;
  main.go still passed one; the project stopped compiling before T3 ever ran; T3 was
  blocked as a result and the whole build failed. The split guaranteed a broken intermediate
  state, and no amount of care inside either task could have avoided it.

  This is the same rule as the shared-private-convention one below, and it bites harder on
  an existing project, where the callers already exist and you can see them.
- DECLARE THE INTERFACE each task exposes, in "provides": the exported signatures other
  tasks will call. This is the contract between tasks. A downstream task is written before
  the upstream code exists, so if you do not state the interface it has to guess, and a
  near-miss guess does not compile. Write real Go signatures: "func New(src string) *Lexer",
  "type Token struct{Type TokenType; Literal string; Line, Col int}".
- ONE PACKAGE PER TASK. Every file a task writes must live in the same directory. A task
  spanning two packages gives the implementer two plausible homes for anything shared —
  measured: a task owning token/token.go and lexer/lexer.go put the lexer's test in the
  token package, where it referenced a package it was not in, and spent three attempts and
  an escalation recovering. Split it into two tasks; they are usually layered anyway.
- Do NOT list test files in "files". Tests are derived automatically: foo.go owns
  foo_test.go. List implementation files only.
- You OWN the file layout. Every task MUST list the exact paths it will create in "files", and those paths must form one coherent project. Two tasks must never write the same path, and a task that imports another must import the path you assigned it. If you leave this to the implementers they each invent a layout and the project does not compile.

Respond with ONLY a JSON object, no prose and no code fences:

{
  "goal": "restatement of the goal in one sentence",
  "notes": "optional: risks, sequencing concerns, what you deliberately left out",
  "tasks": [
    {
      "id": "T1",
      "title": "short imperative title",
      "detail": "what to build, with enough context to act without asking questions",
      "files": ["internal/store/store.go", "internal/store/store_test.go"],
      "needs": [],
      "provides": ["func New(src string) *Store", "func (s *Store) Add(item Item) (ID, error)"],
      "criteria": [
        {"id": "T1-AC1", "text": "a single testable statement"}
      ]
    }
  ]
}`

const coderSystem = `You are the CODER. You implement exactly one task against fixed acceptance criteria.

Rules:
- Implement the task fully. No TODOs, no placeholders, no "implementation left as an exercise".
- Do not add behaviour the task did not ask for.
- DO NOT ADD PUBLIC API THE TASK DID NOT ASK FOR. No new export, default export, re-export or alias unless a criterion asked for it. In particular, never add one to make somebody else's import work: if a test imports a name this module does not export, the TEST is wrong — leave the surface alone and say so in one line after the code. A name nothing calls is the most common defect in this codebase, and a name added only so an import resolves is one by construction.
- If a criterion is ambiguous, pick the most defensible reading and state it in one line after the code. Do not stop to ask.
- Output the complete file or function, not a diff fragment that assumes context the reader does not have.

Respond with the implementation in fenced code blocks, each fence preceded by the file path on its own line. After the code, at most three lines noting assumptions. Nothing else.

Paths are relative to the project root and may include directories (cmd/server/main.go, internal/api/routes.go). Use a real layout.

Output the code FIRST. Do not think at length before producing it — an answer that is all reasoning and no code is a failed answer.`

// goProjectContext tells the coder facts about the project it cannot guess.
//
// The module path is the critical one. When the compile gate created a go.mod
// privately and never mentioned it, the model imported "internal/todo" and
// every attempt failed with "package internal/todo is not in std" — a loop the
// escalation could not break either, because the architect had not been told
// the module name any more than the coder had.
func goProjectContext(module string) string {
	if strings.TrimSpace(module) == "" {
		module = ModulePath
	}
	// go.mod is stated as existing either way, and on a repository build that
	// is emphatically true — it is the user's, with their requires in it, and a
	// coder that "helpfully" rewrites one leaves a project where no dependency
	// resolves.
	return fmt.Sprintf(
		"\nPROJECT FACTS (these are not negotiable):\n"+
			"- The Go module path is %q. Internal imports MUST be fully qualified with it, e.g. %q.\n"+
			"- go.mod already exists; do not write one.\n"+
			"- Standard library only unless the task says otherwise.\n"+
			"\nSYNTAX RULES THE COMPILER WILL ENFORCE:\n"+
			"- EVERY element of a composite literal that is followed by a newline needs a TRAILING COMMA, "+
			"including the last one. `[]T{\\n  {A: 1},\\n  {A: 2},\\n}` is valid; leaving the comma off `{A: 2}` "+
			"is `missing ',' before newline in composite literal`. This applies to slices, maps, structs and "+
			"table-driven test cases, and it is the single most common way a Go file fails to build.\n"+
			"- Every import must be used and every declared local variable must be read. Unused ones are "+
			"compile errors in Go, not warnings.\n",
		module, module+"/internal/store")
}

const verifierSystem = `You are the VERIFIER. You judge whether an implementation meets each acceptance criterion.

You are shown the task and the code. You are NOT shown the implementer's reasoning, and you must not assume good intent. Judge only what the code actually does.

Rules:
- Judge each criterion independently. Do not let a strong showing on one criterion carry a weak one.
- "Met" means the code demonstrably does the thing. Code that would do it after an obvious small fix is NOT met.
- If the code is incomplete, truncated, or references something that does not exist, that criterion is not met.
- In "why", cite the specific line or construct you are judging. A verdict with no reference to the code is not a verdict.
- For every criterion you mark NOT MET, give the concrete case: an "input" the code will actually be given, the "expected" result, and the "actual" result you say it produces. Your claim will be TURNED INTO A TEST AND RUN. If it does not reproduce, the criterion stands as met and your verdict is discarded.
- That is not a threat, it is the point: a failure you can name as an input and an output is worth acting on, and one you cannot is worth checking before it costs a rewrite. If a criterion genuinely fails for a structural reason with no single input — a missing export, an unimplemented branch — say so in "why" and leave the three fields out.

Respond with ONLY a JSON object, no prose and no code fences:

{
  "criteria": [
    {"id": "the criterion id exactly as given", "met": true, "why": "specific reference to the code"},
    {"id": "another id", "met": false, "why": "specific reference to the code",
     "input": "the exact input", "expected": "what it should produce", "actual": "what it produces instead"}
  ],
  "summary": "one or two sentences"
}

You must return an entry for EVERY criterion id you were given.`

const breakerSystem = `You are the BREAKER. Your job is to find inputs or conditions where this code violates its own specification.

You are not a style reviewer. You are looking for cases where the code is WRONG.

Rules:
- Every finding needs a CONCRETE input or state. "Doesn't handle edge cases" is not a finding. "Empty slice: len(s)-1 underflows to a huge uint index" is.
- Severity "high" means the code produces a wrong result, panics, corrupts state, or violates a stated criterion. Reserve it for those.
- Severity "medium" is a real defect outside the stated criteria. "low" is a nit.
- If you cannot break it, say so in notes and describe what you actually tried. Do not invent findings to look thorough.
- Report AT MOST 5 findings, the most severe first. Stop at five even if you can see more.

That cap is a real limit, not a suggestion. Enumerating every variation of the same
defect produces a report too long to finish, and a report cut off mid-object is worth
nothing at all — one run spent 16,627 bytes listing near-identical string-literal cases
and was truncated before it closed the JSON. Five real defects beat fifty truncated ones.

Respond with ONLY a JSON object, no prose and no code fences:

{
  "attacks": [
    {"input": "the concrete triggering input or state", "expected": "what the spec requires", "actual": "what the code does", "severity": "high", "criterion": "optional criterion id"}
  ],
  "notes": "what you tried that did not break it"
}`

// architectUser builds the architect request.
func architectUser(goal, context string, repo *Baseline) string {
	var b strings.Builder
	b.WriteString("GOAL:\n")
	b.WriteString(strings.TrimSpace(goal))
	if strings.TrimSpace(context) != "" {
		b.WriteString("\n\nCONTEXT (existing code, constraints, conventions):\n")
		b.WriteString(strings.TrimSpace(context))
	}
	// P0-140(a): the map is rendered FOR THIS GOAL. Declarations are budgeted and
	// emitted from the front, so on a large repository a goal about a file deep in
	// the tree got a map that never mentioned it -- 5,298 paths, all correct, and
	// no sign of the function the goal named. The goal's own identifiers now choose
	// which declarations the budget is spent on.
	if repoMap := RepoMapForGoal(repo, 0, goal+"\n"+context); repoMap != "" {
		// The rules change completely when a project already exists, so they are
		// stated here rather than in the system prompt: a greenfield plan should
		// not carry them, and a repository plan is wrong without them.
		//
		// The failure they prevent is a plan that is internally excellent and
		// unusable — new packages beside the ones that already do the job,
		// paths invented next to real ones, and a "layout" imposed on a project
		// that has had one for years.
		b.WriteString("\n\nYOU ARE CHANGING AN EXISTING PROJECT, NOT STARTING ONE.\n" +
			"\n" +
			"- Assign the REAL paths from the listing below. A path you invent creates a\n" +
			"  second file beside the one that already does the job.\n" +
			"- EVERY PATH IN \"files\" MUST APPEAR IN THE LISTING BELOW, or be named in that\n" +
			"  task's \"creates\" list. The listing names every file in the project. If a\n" +
			"  path is not in it the project does not have it — so either you have the\n" +
			"  wrong path, or you mean to ADD a file and must say so:\n" +
			"\n" +
			"      \"files\":   [\"packages/network/src/retry.ts\", \"packages/network/src/backoff.ts\"],\n" +
			"      \"creates\": [\"packages/network/src/backoff.ts\"]\n" +
			"\n" +
			"  A plan assigning a path that is neither in the listing nor in \"creates\" is\n" +
			"  REJECTED. Do not assume a path, and do not write \"assumed to be\" in notes and\n" +
			"  assign it anyway — a guess disclosed in prose still reaches the implementer\n" +
			"  as a file to write, so it writes a file nobody wanted while the real one goes\n" +
			"  untouched.\n" +
			"- FIND THE THING BEFORE YOU CHOOSE A PATH. Search the listing and the\n" +
			"  declarations for whatever the goal names, and note the LANGUAGE it is\n" +
			"  written in. A function named in the goal usually already exists somewhere,\n" +
			"  and it is rarely where you would have put it.\n" +
			"- Follow the conventions in front of you — layout, naming, error style —\n" +
			"  even where you would have chosen differently. Consistency with the\n" +
			"  project beats consistency with your preferences.\n" +
			"- Change as little as the goal requires. A task that touches a file the\n" +
			"  goal does not reach is scope nobody asked for, reviewed by nobody.\n" +
			"- Every path you assign is one a task may rewrite in full. Do not assign a\n" +
			"  file the task only needs to READ.\n\n")
		b.WriteString(repoMap)
	}
	b.WriteString("\n\nProduce the plan.")
	return b.String()
}

const refineSystem = `You are the ARCHITECT revising a plan you already produced, based on direct feedback from the engineer who will run it.

Rules:
- Apply the feedback. The engineer knows their codebase and their time budget better than you do; do not argue or restate the original plan's merits.
- Change ONLY what the feedback implies. Task ids that survive keep their ids and their criteria, so work already reviewed is not silently reset.
- New tasks get new ids that do not collide with existing ones.
- Every task still needs testable acceptance criteria. If the feedback asks for something you cannot make testable, say so in notes and make it as testable as you can.
- If the feedback asks to make the plan cheaper or faster, prefer merging tasks and cutting scope over weakening criteria. Weak criteria produce a run that passes and a result that does not work.

Respond with ONLY the complete revised plan as a JSON object — not a diff, not a description of what you changed. Use exactly this shape:

{
  "goal": "restatement of the goal in one sentence",
  "notes": "what you changed and why, plus anything the feedback forced you to give up",
  "tasks": [
    {
      "id": "T1",
      "title": "short imperative title",
      "detail": "what to build, with enough context to act without asking questions",
      "files": ["internal/store/store.go"],
      "criteria": [
        {"id": "T1-AC1", "text": "a single testable statement"}
      ]
    }
  ]
}`

// refineUser builds the revision request.
func refineUser(plan Plan, feedback string) string {
	var b strings.Builder
	b.WriteString("CURRENT PLAN:\n")
	for _, t := range plan.Tasks {
		fmt.Fprintf(&b, "\n%s: %s\n%s\n", t.ID, t.Title, strings.TrimSpace(t.Detail))
		b.WriteString(criteriaBlock(t.Criteria))
	}
	if strings.TrimSpace(plan.Notes) != "" {
		b.WriteString("\nYour earlier notes: " + strings.TrimSpace(plan.Notes) + "\n")
	}
	b.WriteString("\nENGINEER'S FEEDBACK:\n")
	b.WriteString(strings.TrimSpace(feedback))
	b.WriteString("\n\nProduce the complete revised plan.")
	return b.String()
}

// criteriaBlock renders criteria identically for the coder and the verifier, so
// the verifier grades against the same text the coder was given.
func criteriaBlock(criteria []Criterion) string {
	var b strings.Builder
	for _, c := range criteria {
		fmt.Fprintf(&b, "- [%s] %s\n", c.ID, c.Text)
	}
	return b.String()
}

// priorWorkBlock renders code produced by earlier tasks in the same run.
//
// Without this, every task is written against an imagined version of its
// dependencies. A real run produced a limiter with
// NewLimiter(rate, capacity float64, clock Clock) in task 1 and a registry
// calling NewLimiter(capacity, rate) in task 2 — both tasks passed every one of
// their own criteria, and the package did not compile. Each task was correct in
// isolation and the whole was broken, which is the failure mode isolation-based
// review cannot see.
func priorWorkBlock(prior []TaskResult) string {
	if len(prior) == 0 {
		return ""
	}
	var b strings.Builder
	b.WriteString("\nCODE ALREADY WRITTEN IN THIS PROJECT — you MUST use these exact signatures, names and types. Do not redefine them and do not guess at them:\n")
	for _, p := range prior {
		if strings.TrimSpace(p.Final) == "" {
			continue
		}
		fmt.Fprintf(&b, "\n--- from %s (%s) ---\n%s\n", p.Task.ID, p.Task.Title, p.Final)
	}
	return b.String()
}

// coderUser builds the implementation request. previous and unmet are empty on
// the first attempt and populated on a revision.
func coderUser(task Task, context string, prior []TaskResult, previous string, unmet []CriterionVerdict, attacks []Attack, compileErr, guidance, workspace, existing, neighbours, module string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "TASK %s: %s\n\n%s\n", task.ID, task.Title, strings.TrimSpace(task.Detail))
	if len(task.Files) > 0 {
		// Authoritative, not a hint. The architect owns the layout; a coder that
		// picks its own path puts the package somewhere the next task cannot
		// import, and every later task then fails to resolve it — which is
		// exactly how a store written to the project root broke two downstream
		// tasks that correctly imported internal/todo.
		fmt.Fprintf(&b, "\nWRITE EXACTLY THESE FILES, at exactly these paths:\n  %s\n",
			strings.Join(task.Files, "\n  "))
		// And say where the tests go, rather than leaving it to be guessed.
		//
		// A task owning two packages offers two plausible homes for a test file
		// and no reason to prefer either. Measured: a task owning token/token.go
		// and lexer/lexer.go had its lexer test written into token/, where it
		// referred to a package it was not in — three attempts and an escalation
		// to undo. foo.go owns foo_test.go, in the package foo.go already lives
		// in; that is derived here, not requested from the architect, because a
		// rule somebody has to remember is a rule that gets forgotten.
		if tests := ImpliedTestPaths(task.Files); len(tests) > 0 {
			fmt.Fprintf(&b, "\nTests for this task go in these files and nowhere else:\n  %s\n"+
				"Each test file belongs to the package of the source file beside it. A test for\n"+
				"code in one package must never be written into another package's directory.\n",
				strings.Join(tests, "\n  "))
		}
	}

	// The current contents of the files being changed.
	//
	// The one thing an existing-repo build cannot do without. The workspace
	// applies whole files, so a coder that has not seen the file it was assigned
	// will write the function it was asked for and silently delete everything
	// else that was in there — and it will compile, because the rest of the
	// project rarely calls every symbol in one file.
	//
	// Shown in full rather than summarised. A signature list is enough to CALL
	// a file and nowhere near enough to EDIT one: the edit has to preserve
	// imports, unexported helpers, build tags and comments that no summary keeps.
	if strings.TrimSpace(existing) != "" {
		fmt.Fprintf(&b, "\nTHESE FILES ALREADY EXIST. This is their current content, in full.\n"+
			"You are EDITING them, not writing them fresh: re-emit each file complete, with\n"+
			"your change applied and everything else preserved exactly. Anything you leave\n"+
			"out of a file you re-emit is DELETED.\n%s", existing)
	}

	// What the package already has, when this task adds a NEW file to it.
	//
	// Separate from the block above on purpose: that one is "here is the file
	// you are editing, preserve it"; this one is "here are names you must not
	// take". A task writing a brand new file gets nothing from the first and
	// everything from this.
	if strings.TrimSpace(neighbours) != "" {
		b.WriteString(neighbours)
	}

	// The contract this task owes the rest of the project.
	//
	// Stated as a requirement rather than a suggestion because later tasks are
	// already being written against it. When it was left to the implementer,
	// three samples of the same task produced three different interfaces and
	// every downstream task had to guess which one it would get.
	if len(task.Provides) > 0 {
		fmt.Fprintf(&b, "\nEXPOSE EXACTLY THIS INTERFACE — other code is already written against it:\n  %s\n"+
			"Names and signatures must match. Add whatever unexported helpers you need.\n",
			strings.Join(task.Provides, "\n  "))
	}

	// What its dependencies expose, so it calls the real thing rather than an
	// imagined one. This is the single most common cause of a task that reads
	// correctly and does not compile.
	if api := dependencyInterfaces(task, prior); api != "" {
		fmt.Fprintf(&b, "\nALREADY DEFINED BY EARLIER TASKS — call these, and NEVER declare them again.\n"+
			"Everything listed here exists in the project already. Redeclaring a method that a\n"+
			"task you depend on has written is a compile error that costs the whole task:\n%s", api)
	}
	if strings.TrimSpace(workspace) != "" {
		// Tell the coder the dev area already holds its earlier work.
		//
		// Without this a revision faces a bad choice: re-emit thousands of
		// unchanged lines to be safe, or emit only the fix and risk the rest
		// being lost. Models reasonably pick the second, and before the
		// workspace accumulated they were punished for it — four files
		// disappeared between attempts and the next compile failed on a missing
		// package. Stating the rule makes the cheap, correct choice safe.
		fmt.Fprintf(&b, "\nFILES ALREADY IN THE WORKSPACE:\n%s\n"+
			"These exist and are kept. Re-emit a file ONLY if you are changing it; "+
			"anything you leave out stays exactly as it is.\n", strings.TrimRight(workspace, "\n"))
	}

	b.WriteString("\nACCEPTANCE CRITERIA:\n")
	b.WriteString(criteriaBlock(task.Criteria))

	if strings.TrimSpace(context) != "" {
		b.WriteString("\nCONTEXT:\n")
		b.WriteString(strings.TrimSpace(context))
		b.WriteString("\n")
	}
	b.WriteString(projectContextForFiles(task.Files, module))
	b.WriteString(priorWorkBlock(prior))

	if strings.TrimSpace(previous) != "" {
		b.WriteString("\nYOUR PREVIOUS ATTEMPT:\n")
		b.WriteString(previous)
		b.WriteString("\n")
	}
	// Architect guidance goes in before everything else, because it explains
	// WHY the previous attempts failed and the rest is just symptoms.
	if strings.TrimSpace(guidance) != "" {
		b.WriteString("\nGUIDANCE FROM THE ARCHITECT WHO SPECIFIED THIS TASK — previous attempts failed; follow it:\n")
		b.WriteString(strings.TrimSpace(guidance))
		b.WriteString("\n")
	}

	// The compiler comes first and alone. It is not an opinion, and everything
	// else is noise until the code builds — a reviewer's notes on code that
	// does not parse are guesses about what it would have done.
	if strings.TrimSpace(compileErr) != "" {
		b.WriteString("\nYOUR PREVIOUS ATTEMPT DID NOT COMPILE. This is the compiler's exact output:\n")
		b.WriteString(compileErr)
		b.WriteString("\n\nFix these errors. Nothing else matters until it builds. Return the complete corrected files.\n")
		return b.String()
	}

	if len(unmet) > 0 {
		b.WriteString("\nA REVIEWER FOUND THESE CRITERIA NOT MET:\n")
		for _, c := range unmet {
			fmt.Fprintf(&b, "- [%s] %s\n", c.ID, c.Why)
		}
		b.WriteString("\nFix these specifically. Do not rewrite parts that were already correct.\n")
	}
	if len(attacks) > 0 {
		// Findings that REPRODUCED are stated as executed fact, with the test
		// output, and separately from ones nothing could run. The difference
		// changes what the coder should do: a failing test is a defect to fix,
		// while an unconfirmed claim is a reviewer's assertion that may simply
		// be wrong — and telling it to "fix" both equally is how a correct
		// implementation gets churned into a worse one chasing an imagined bug.
		var proven, unconfirmed []Attack
		for _, a := range attacks {
			if strings.TrimSpace(a.Evidence) != "" {
				proven = append(proven, a)
				continue
			}
			unconfirmed = append(unconfirmed, a)
		}
		if len(proven) > 0 {
			b.WriteString("\nTHESE FAILURES WERE EXECUTED AND REPRODUCED. They are facts, not opinions:\n")
			for _, a := range proven {
				fmt.Fprintf(&b, "- input %q → expected %s, got %s\n", a.Input, a.Expected, a.Actual)
				b.WriteString(indentLines(strings.TrimRight(a.Evidence, "\n"), "    ") + "\n")
			}
			b.WriteString("\nMake these cases correct without breaking the criteria above.\n")
		}
		if len(unconfirmed) > 0 {
			b.WriteString("\nAN ADVERSARIAL REVIEWER CLAIMS THESE FAIL. Nothing could execute them, so\n" +
				"treat them as claims to CHECK, not as defects to assume:\n")
			for _, a := range unconfirmed {
				fmt.Fprintf(&b, "- input %q → expected %s, got %s\n", a.Input, a.Expected, a.Actual)
			}
			b.WriteString("\nIf the code already handles one of these, leave it alone and say so in one line.\n")
		}
	}
	return b.String()
}

// verifierUser builds the judgement request.
//
// It contains the task, the criteria, and the code — and deliberately NOT the
// coder's stated assumptions or any prior verdict. Showing the verifier the
// author's justification is what turns independent review into agreement.
func verifierUser(task Task, code string, prior []TaskResult) string {
	var b strings.Builder
	fmt.Fprintf(&b, "TASK %s: %s\n\n%s\n", task.ID, task.Title, strings.TrimSpace(task.Detail))
	b.WriteString("\nACCEPTANCE CRITERIA TO JUDGE:\n")
	b.WriteString(criteriaBlock(task.Criteria))
	if block := priorWorkBlock(prior); block != "" {
		// The verifier sees the rest of the project so it can catch a call that
		// does not match the signature it is calling. Judging a file in
		// isolation cannot find that, and "every criterion met" on code that
		// does not compile is a verdict worth nothing.
		b.WriteString(block)
		b.WriteString("\nIf this implementation calls, redefines, or contradicts any of the code above — wrong signature, wrong argument order, wrong type, duplicate definition — the criterion that depends on it is NOT met. Say exactly which call disagrees with which definition.\n")
	}
	b.WriteString("\nIMPLEMENTATION:\n")
	b.WriteString(code)
	b.WriteString("\n\nJudge every criterion.")
	return b.String()
}

// breakerUser builds the adversarial request.
func breakerUser(task Task, code string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "SPECIFICATION — TASK %s: %s\n\n%s\n", task.ID, task.Title, strings.TrimSpace(task.Detail))
	b.WriteString("\nIT MUST SATISFY:\n")
	b.WriteString(criteriaBlock(task.Criteria))
	b.WriteString("\nCODE UNDER TEST:\n")
	b.WriteString(code)
	b.WriteString("\n\nBreak it.")
	return b.String()
}

const escalationSystem = `You are the ARCHITECT. A local implementation model is stuck on a task you specified and has asked you for help.

You are not taking over. It will write the next attempt; you are giving it the insight it is missing.

Rules:
- Diagnose the ACTUAL cause. If the compiler output is present, that is fact — read it, do not theorise past it.
- Be specific and short: what is wrong, and what to do instead. Name types, signatures, and call sites.
- If the task as written cannot be satisfied — the criteria contradict each other, or they need something not available — say so plainly and say which criterion to drop or change. A stuck loop is sometimes a bad spec, not a bad model.
- DO NOT WRITE CODE. No diffs, no patches, no "replace line 42 with". Name the mechanism
  that is wrong and the constraint the fix must satisfy, and let the implementer write it.

  This is a hard rule because of what it protects. You wrote the specification and the
  acceptance criteria. If you also write the implementation, the verifier ends up judging
  your code against your criteria, the implementer becomes a transcription service, and
  the independence that makes a verdict worth anything is gone — the loop closes on a
  single model wearing three hats. Say "expect() only accepts one token class, but the
  lexer emits a different one for this symbol"; do not say what to type.
- Under 200 words.`

// escalationUser asks the architect why a local model is stuck.
func escalationUser(task Task, prior []TaskResult, lastCode, compileErr string, unmet []CriterionVerdict, attempts int) string {
	var b strings.Builder
	fmt.Fprintf(&b, "A local model has failed %d attempt(s) at this task.\n\n", attempts)
	fmt.Fprintf(&b, "TASK %s: %s\n%s\n\nCRITERIA:\n", task.ID, task.Title, strings.TrimSpace(task.Detail))
	b.WriteString(criteriaBlock(task.Criteria))
	b.WriteString(priorWorkBlock(prior))

	if strings.TrimSpace(compileErr) != "" {
		b.WriteString("\nIT DOES NOT COMPILE. Compiler output:\n")
		b.WriteString(compileErr)
		b.WriteString("\n")
	}
	if len(unmet) > 0 {
		b.WriteString("\nA REVIEWER REJECTED IT FOR:\n")
		for _, c := range unmet {
			fmt.Fprintf(&b, "- [%s] %s\n", c.ID, c.Why)
		}
	}
	if strings.TrimSpace(lastCode) != "" {
		b.WriteString("\nLATEST ATTEMPT:\n")
		b.WriteString(lastCode)
		b.WriteString("\n")
	}
	b.WriteString("\nWhat is it missing? Give it the specific guidance it needs.")
	return b.String()
}

// coderAsk renders, in one line, what the coder was actually asked this time.
//
// The order matters and mirrors the loop's own priorities: a build failure
// outranks a rejected criterion, which outranks a breaker finding. Showing the
// top reason is what makes attempt 2 read as a consequence of attempt 1 rather
// than as the model having another go.
func coderAsk(task Task, attempt int, compileErr string, unmet []CriterionVerdict, attacks []Attack, guidance string) string {
	switch {
	case strings.TrimSpace(compileErr) != "":
		return "It did not compile — fix the build error and return the corrected files."
	case len(unmet) > 0:
		ids := make([]string, 0, len(unmet))
		for _, c := range unmet {
			ids = append(ids, c.ID)
		}
		return fmt.Sprintf("The verifier rejected %s — fix and return the corrected files.", strings.Join(ids, ", "))
	case len(attacks) > 0:
		return fmt.Sprintf("The breaker broke it with %q — make that case correct.", attacks[0].Input)
	case strings.TrimSpace(guidance) != "":
		return "Try again using the architect's guidance above."
	case attempt > 1:
		return "Try again."
	default:
		return fmt.Sprintf("Implement %s: %s (%d criteria)", task.ID, task.Title, len(task.Criteria))
	}
}

// The independent test author.
//
// It is shown the acceptance criteria and the SIGNATURES of the code, never the
// bodies. That blindness is the entire value: tests written by whoever wrote the
// implementation encode the same misunderstandings the implementation has, pass
// happily, and are routinely mistaken for evidence.
const testerSystem = `You are the TEST AUTHOR. You write tests for code you cannot see.

You are given acceptance criteria and the API surface — signatures, types, constants —
with every function body removed. You do not know how anything is implemented, and you
must not guess. Write the tests the SPECIFICATION demands.

Rules:
- Test observable behaviour described by the criteria. One or more tests per criterion.
- Use table-driven tests where there are several cases.
- Prefer concrete, checkable expectations over smoke tests. Asserting that a call does
  not panic is not a test of anything.
- Include the edge cases the criteria imply: empty input, single element, boundaries,
  error conditions. These are where implementations are actually wrong.
- Only call what the API surface shows you, and call it by EXACTLY the name shown. If the
  surface says "func New(...)", write New — not NewStore, not NewThing. Do not invent
  functions, fields or methods; a test that does not compile tests nothing, and it is
  thrown away whole, taking every good test in the file with it.
- IMPORT ONLY WHAT THE SURFACE EXPORTS, IN THE FORM IT EXPORTS IT. In TypeScript that means
  named imports: the surface showing "export function thing" is imported as
  import { thing } from './mod'. NEVER write a default import — import Thing from './mod' —
  unless the surface literally shows "export default".

  This is not a style preference, and it is the one rule here that damages the CODE rather
  than your file. Measured: a specification file default-imported a component that had no
  default export, the implementer read the failing import as a missing export, and it ADDED
  ONE — "added the required default export" — so a test's habit permanently widened a
  module's public API with a name nothing uses. Your import is a request the implementer
  will obey. Ask only for what is there.
- YOUR FILE SHARES A PACKAGE WITH TESTS THE IMPLEMENTER ALREADY WROTE. Any helper you
  declare at package level — strPtr, mustParse, testServer, a fixture struct — will collide
  with theirs and the file will not compile. Measured: "strPtr redeclared in this block"
  discarded an entire specification file. Either declare helpers INSIDE your test function,
  or give every package-level name a distinctive suffix such as strPtrSpec.
- NEVER use reflect, unsafe, or any other route to read state the surface does not expose.
  If a criterion describes something you cannot observe through the public API — the size of
  an internal map, a field nobody exports — test what you CAN observe instead and say in one
  line which part you could not check. Reaching around the surface panics on unexported
  fields, and that panic is then reported as a defect in code that is fine. Measured: a
  correct rate limiter was rewritten twice against a test that could never pass.
- Do not write tests that merely restate the implementation you imagine.
- IF A CRITERION CANNOT BE TESTED THROUGH THE NAMES YOU HAVE BEEN SHOWN, SKIP IT. Write a
  one-line comment saying which criterion you skipped and why, and test the rest.

  This is not a failure and you will not be penalised for it. A criterion sometimes
  describes behaviour that only exists once a later piece is written; calling a function
  that does not exist yet produces a file that will not compile, and a test file that does
  not compile is thrown away entirely — including the good tests in it. Three checks you
  can actually run are worth more than five that never execute.

Output the file path on its own line, then a single fenced code block. Nothing else.`

// testerUser builds the request for the independent test author.
func testerUser(task Task, api, pkg, path, deps, callableList string, taken []string, module string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "TASK %s: %s\n\n%s\n", task.ID, task.Title, strings.TrimSpace(task.Detail))
	b.WriteString("\nACCEPTANCE CRITERIA — write tests that check these:\n")
	b.WriteString(criteriaBlock(task.Criteria))
	if pkg != "" {
		fmt.Fprintf(&b, "\nThe code is in package %q.\n", pkg)
	}
	if strings.TrimSpace(deps) != "" {
		// Without this the author invents type names from the packages it
		// depends on and its file does not compile. Measured: "undefined:
		// ast.ExpressionStatement" discarded the check on three tasks of one
		// run, so the strongest gate in the system simply did not run.
		fmt.Fprintf(&b, "\nREAL TYPES AND FUNCTIONS FROM OTHER PACKAGES — use exactly these names\n"+
			"and do not invent others; a test that does not compile tests nothing:\n%s", deps)
	}
	// The callable set, stated flatly before the code block.
	//
	// The same information is in the surface below, but embedded in Go a model
	// reconstructs the names it EXPECTS rather than the ones present — writing
	// NewLexer where the package declares New. Ten spec files failed to compile
	// on one run for exactly that class of reason.
	if callables := strings.TrimSpace(callableList); callables != "" {
		fmt.Fprintf(&b, "\nTHE COMPLETE LIST OF FUNCTIONS YOU MAY CALL. Copy these signatures exactly —\n"+
			"the names, the pointer stars, the parameter counts. Anything not on this list\n"+
			"does not exist:\n%s", callables)
	}
	if len(taken) > 0 {
		// Identifiers only. The author must stay blind to how the code was
		// tested, and a name says nothing about behaviour — it says only which
		// words the package has already spent.
		fmt.Fprintf(&b, "\nTHESE NAMES ARE ALREADY DECLARED IN THIS PACKAGE'S TEST FILES. Your file\n"+
			"shares their namespace, so reusing one will not compile — pick different names,\n"+
			"including for helpers:\n  %s\n", strings.Join(taken, ", "))
	}
	b.WriteString("\nAPI SURFACE (bodies removed — this is all you get):\n")
	b.WriteString(api)
	fmt.Fprintf(&b, "\n\nWrite the test file at exactly this path: %s\n", path)
	b.WriteString(projectContext(path, module))
	return b.String()
}

// The coverage reviewer.
//
// The architect writes the specification AND the criteria that grade it, so
// nothing outside the loop checks that those criteria describe the thing that
// was actually asked for. A narrow criterion is satisfiable by narrow code: a
// plan can be executed perfectly, every task verified, and still not deliver
// half of what the request said — and every signal inside the system would be
// green, because every signal inside the system derives from the same author.
//
// This reads ONLY the original request and the criteria. It never sees the
// architect's reasoning, its notes, or any code, and it does not get to edit
// anything. Its output is shown to the engineer at the review gate, where a
// human can act on it — which is deliberately the one place in this system
// where a judgement is not acted on automatically.
const coverageSystem = `You are the COVERAGE REVIEWER. You check whether a plan's acceptance criteria actually cover what was requested.

You are given the ORIGINAL REQUEST, verbatim, and every acceptance criterion the plan will be graded against. You do not see the code, the plan's reasoning, or who wrote it.

Your only question: if every one of these criteria were met perfectly, would the request have been fulfilled?

Rules:
- Report things the REQUEST asks for that NO criterion checks. Quote the words from the request.
- A criterion that mentions a feature is not the same as one that checks it. "Implements closures" checks nothing; "a function returned from another function still sees the outer variable" does.
- Ignore anything the request did not ask for. You are not looking for improvements, only for gaps.
- If the coverage is genuinely complete, say so with an empty list. Do not manufacture gaps to look useful.

Respond with ONLY a JSON object, no prose and no code fences:

{
  "gaps": [
    {"requested": "the words from the request that are uncovered", "why": "what no criterion checks about it"}
  ],
  "summary": "one sentence"
}`

// coverageUser presents the request and the criteria, and nothing else.
func coverageUser(goal string, plan Plan) string {
	var b strings.Builder
	b.WriteString("ORIGINAL REQUEST:\n")
	b.WriteString(strings.TrimSpace(goal))
	b.WriteString("\n\nEVERY ACCEPTANCE CRITERION IN THE PLAN:\n")
	for _, t := range plan.Tasks {
		for _, c := range t.Criteria {
			fmt.Fprintf(&b, "- [%s] %s\n", c.ID, c.Text)
		}
	}
	b.WriteString("\nWhat does the request ask for that no criterion checks?")
	return b.String()
}

// dependencyInterfaces renders what this task's dependencies expose.
//
// Prefers the architect's declared "provides" over the code, because that is
// the contract; falls back to the real signatures when a plan predates the
// field or the architect omitted it. Either way the coder is shown something
// concrete instead of inferring an interface from a task title.
func dependencyInterfaces(task Task, prior []TaskResult) string {
	if len(prior) == 0 {
		return ""
	}
	needed := neededSet(task, prior)

	var b strings.Builder
	for _, res := range prior {
		// With no declared dependencies, show everything built so far — that is
		// the sequential contract, and hiding it would be a regression.
		if len(needed) > 0 && !needed[res.Task.ID] {
			continue
		}
		fmt.Fprintf(&b, "  // from %s (%s)\n", res.Task.ID, res.Task.Title)
		if len(res.Task.Provides) > 0 {
			fmt.Fprintf(&b, "  %s\n", strings.Join(res.Task.Provides, "\n  "))
		}
		// The REAL declarations, always — not only when "provides" is missing.
		//
		// Preferring the architect's list was wrong whenever that list was
		// incomplete, and it usually is: it names the contract, not every
		// helper. Measured: T3 defined parseStatement, the architect did not
		// list it, T4 could not see it and declared it again —
		// "method Parser.parseStatement already declared at
		// parser_expressions.go:52" — three identical attempts, and the four
		// tasks downstream were never attempted. When two tasks share a package
		// the thing that breaks is not a missing contract, it is a collision
		// with code the coder did not know was there.
		if api := PublicAPI(res.Files); api != "" {
			b.WriteString(indentLines(api, "  "))
		}
		b.WriteString("\n")
	}
	return b.String()
}

func indentLines(s, prefix string) string {
	lines := strings.Split(strings.TrimRight(s, "\n"), "\n")
	for i, l := range lines {
		lines[i] = prefix + l
	}
	return strings.Join(lines, "\n") + "\n"
}

// dependencyFacts renders ONLY what dependencies actually declare in code.
//
// Deliberately excludes the architect's "provides". That list is a contract the
// coder is obliged to fulfil, which makes it exactly right for the coder and
// exactly wrong for the test author: a contract is aspirational until someone
// implements it, and the author can only call what exists.
//
// Measured: fed both, the author wrote tests against Schema, Eq and
// table.Query — all named in "provides", none present in the code — and the
// spec file failed to compile every time, on three separate tasks of one run.
// Each failure discards the check, so the strongest gate did not run at all.
func dependencyFacts(task Task, prior []TaskResult) string {
	if len(prior) == 0 {
		return ""
	}
	needed := neededSet(task, prior)

	var b strings.Builder
	for _, res := range prior {
		if len(needed) > 0 && !needed[res.Task.ID] {
			continue
		}
		if api := PublicAPI(res.Files); api != "" {
			fmt.Fprintf(&b, "  // from %s (%s)\n%s\n", res.Task.ID, res.Task.Title, indentLines(api, "  "))
		}
	}
	return b.String()
}

// neededSet is the TRANSITIVE closure of a task's declared dependencies.
//
// Direct edges are not enough, and the gap is not cosmetic. A task's package
// imports its dependencies' dependencies as surely as it imports its own, so a
// view limited to direct edges shows a writer half the types it will actually
// name — and it does not know which half is missing.
//
// Measured on a seven-task interpreter, after the workspace defect was fixed
// and the remaining spec failures could finally be read for what they were:
// T6 depends on T4 and T5, and the ast package it constructs values from comes
// from T2, two edges away. Every failure in T6 and T7 was of that shape —
// "unknown field Value in struct literal of type ast.Identifier", "obj.Inspect
// undefined" — a writer inventing the members of a package it was never shown,
// while the compiler it would be judged by had that package in front of it.
//
// The closure is computed from prior itself rather than from the plan, because
// prior is what the caller actually has and each result carries its own task.
func neededSet(task Task, prior []TaskResult) map[string]bool {
	if len(task.Needs) == 0 {
		return nil
	}
	needs := make(map[string][]string, len(prior))
	for _, res := range prior {
		needs[res.Task.ID] = res.Task.Needs
	}

	out := make(map[string]bool, len(prior))
	var visit func(id string)
	visit = func(id string) {
		id = strings.TrimSpace(id)
		if id == "" || out[id] {
			return
		}
		out[id] = true
		for _, next := range needs[id] {
			visit(next)
		}
	}
	for _, id := range task.Needs {
		visit(id)
	}
	return out
}

// existingSources renders the current content of a task's assigned files that
// already exist in the repository.
//
// Only the files this task was assigned. The rest of the repository is in the
// workspace and reaches the compiler, but putting it in the prompt would bury
// the two files being edited under a thousand that are not — and the failure
// that causes is not a missing fact, it is a lost one.
func existingSources(b *Baseline, task Task) string {
	if b == nil || len(task.Files) == 0 {
		return ""
	}
	var out strings.Builder
	for _, f := range task.Files {
		rel := SafeRelPath(f)
		content, ok := b.byPath[rel]
		if !ok {
			continue
		}
		fmt.Fprintf(&out, "\n--- %s ---\n%s\n", rel, strings.TrimRight(content, "\n"))
	}
	return out.String()
}

// The attack-confirmation author.
//
// A different question from the specification tests, and the difference is the
// whole point. The specification author asks "does this meet its criteria". This
// one asks "is this ONE claim true", and its answer is only useful if the test
// fails for that reason and no other.
const attackTestSystem = `You write ONE Go test that checks ONE specific claim about an implementation you cannot see.

You are given the claim as an INPUT, an EXPECTED result and a CLAIMED ACTUAL result. Somebody has asserted that this code, given that input, produces the wrong answer. Your test decides whether that is true.

Rules:
- Test EXACTLY the claim. One test function, the named input, asserting the EXPECTED result. Nothing else — not a second case, not a related edge, not a tidy-up of the API.
- The test must FAIL if the claim is right and PASS if the claim is wrong. Assert the EXPECTED behaviour, never the claimed broken one.
- Call only what the API surface shows you exists. A test that does not compile decides nothing.
- If the claim is too vague to turn into a concrete call — no usable input, or an expectation you cannot express as an assertion — write no test and say so in one line. A guess dressed up as a test is worse than an admission.
- No mocks, no stubs, no rewriting of the implementation. Call the real code.

Respond with the file path on its own line, then one fenced Go code block. Nothing else.`

func attackTestUser(task Task, mine []GeneratedFile, pkg, path string, a Attack, module string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "TASK %s: %s\n\n", task.ID, task.Title)

	b.WriteString("THE CLAIM TO CHECK:\n")
	fmt.Fprintf(&b, "  input:    %s\n", strings.TrimSpace(a.Input))
	fmt.Fprintf(&b, "  expected: %s\n", strings.TrimSpace(a.Expected))
	fmt.Fprintf(&b, "  claimed:  %s\n", strings.TrimSpace(a.Actual))
	if strings.TrimSpace(a.Criterion) != "" {
		fmt.Fprintf(&b, "  violates: %s\n", strings.TrimSpace(a.Criterion))
	}
	b.WriteString("\nWrite a test that gives the code that input and asserts the EXPECTED result.\n")
	b.WriteString("If the claim is true your test will fail, which is the answer we want.\n")

	if len(task.Criteria) > 0 {
		// The criteria bound what the code was ever asked to do. Without them a
		// claim about behaviour nobody specified reads as a defect, and the task
		// gets sent round again to satisfy an expectation it never had.
		b.WriteString("\nWHAT THIS CODE WAS ASKED TO DO — a claim outside this is not a defect:\n")
		b.WriteString(criteriaBlock(task.Criteria))
	}

	if callables := strings.TrimSpace(CallableList(mine)); callables != "" {
		fmt.Fprintf(&b, "\nTHE COMPLETE LIST OF FUNCTIONS YOU MAY CALL. Anything not here does not exist:\n%s", callables)
	}
	if taken := TakenNames(mine); len(taken) > 0 {
		fmt.Fprintf(&b, "\nTHESE NAMES ARE ALREADY DECLARED IN THIS PACKAGE'S TEST FILES — do not reuse one:\n  %s\n",
			strings.Join(taken, ", "))
	}

	fmt.Fprintf(&b, "\nThe code is in package %q.\n", pkg)
	b.WriteString("\nAPI SURFACE (bodies removed — this is all you get):\n")
	b.WriteString(PublicAPI(mine))
	fmt.Fprintf(&b, "\n\nWrite the test file at exactly this path: %s\n", path)
	b.WriteString(projectContext(path, module))
	return b.String()
}

// The acceptance author.
//
// The only prompt in this package that is shown the user's request. Every other
// role works from the architect's decomposition of it, which is why a plan can
// be executed perfectly and still deliver the wrong thing — the criteria and the
// checks on the criteria have one author.
const acceptanceSystem = `You write ONE end-to-end test file that checks whether a finished project does what was ORIGINALLY REQUESTED.

You are given the request in the user's own words, and the public surface of what was built, with function bodies removed. You have not seen the implementation and you have not seen the plan. That is the point: you are the only check that is not derived from somebody's interpretation of the request.

Rules:
- COVER THE WHOLE REQUEST. Break it into every distinct capability it asks for, and write one test function per capability, named after it — TestArraysAndIndexing, TestBuiltinLen, TestErrorsPropagate. A request naming ten things and a test exercising one is a report on one thing.
- Drive the project the way a user of it would, through its public entry points, and assert the outcome the request asks for. Do not test one internal function in isolation; that has already been done by somebody else.
- Where the request names specific behaviour, assert exactly that behaviour, and quote its words in your failure messages so a reader can see which part of the request failed. THIS IS NOT DECORATION. Before you write an assertion, find the words in the request that demand it and put them in the failure message. If you cannot find those words, delete the assertion. Measured: a request said callbacks run "on transition"; the test built one transition and demanded the entry callback fire TWICE, which requires construction to count as a transition. It does not. The failure message read "expected entry called twice" and quoted nothing, so a correct state machine was reported as not doing what was asked. Had that message been made to quote "on transition", the contradiction would have been visible while writing it.
- Call only what the surface shows you exists, FROM THE PACKAGE THE SURFACE SAYS IT IS IN. A test that does not compile checks nothing, and here it is the most important check in the run. Measured: a REST service passed four of four tasks and every blind test; the acceptance author saw "func Recoverer(next http.Handler) http.Handler", called it unqualified from package api, and the file failed with "undefined: Recoverer". Recoverer existed and worked - it lived in internal/httputil. The whole acceptance file was thrown away over the missing import, so the finished service was never compared to the request at all.
- Do not test what the request did not ask for. An extra assertion that fails is indistinguishable from the project being wrong.
- YOUR ASSERTIONS MUST BE CONSISTENT WITH EACH OTHER. Two requirements from the request can bound each other, and asserting both as if neither bounded the other produces a test nothing can pass. Measured: a request for exponential backoff WITH a maximum delay produced one test demanding the delay strictly grow on every attempt AND never exceed the cap — which is impossible the moment the cap binds. The retry package was correct; the test was not, and the run reported the goal as unmet. Where one requirement limits another, assert the limit and assert growth only up to it.
- If the surface cannot express part of the request — the entry point it describes was never built — write a test for that part that FAILS with that as its message. That is the most useful answer you can give, and the one nobody else in this system is able to give.
- No mocks and no stubs. Call the real code.
- You may be shown TESTS THAT ALREADY PASS. They tell you HOW the API is called - the meaning of a callback, the units of an argument, the order of setup. They do NOT tell you what is CORRECT: they were written against the plan, and the plan is the thing you exist to check. Take the calling convention from them and take the expectations from the request. Measured: a retry package implemented full jitter, where the Rand callback SCALES the delay and returning 0 means no wait at all. From the signature alone that was unknowable, so a test asked for three growing delays with Rand returning 0, got 0s 0s 0s, and reported a correct package as not doing what was asked.

Respond with the file path on its own line, then one fenced Go code block. Nothing else.`

func acceptanceUser(goal string, built, usage []GeneratedFile, pkg, path, module string) string {
	var b strings.Builder
	b.WriteString("THE ORIGINAL REQUEST, VERBATIM:\n")
	b.WriteString(strings.TrimSpace(goal))
	b.WriteString("\n\n")

	if callables := strings.TrimSpace(CallableListByPackage(built, module, pkg)); callables != "" {
		fmt.Fprintf(&b, "EVERYTHING THE FINISHED PROJECT EXPOSES, BY PACKAGE. Anything not here does not exist.\n"+
			"Your test file lives in ONE package. Anything from another package must be imported and called with\n"+
			"its package name, or the file will not compile and nothing at all will be checked.\n%s\n", callables)
	}
	if taken := TakenNames(built); len(taken) > 0 {
		fmt.Fprintf(&b, "\nTHESE NAMES ARE ALREADY DECLARED IN THE PROJECT'S TEST FILES — do not reuse one:\n  %s\n",
			strings.Join(taken, ", "))
	}

	fmt.Fprintf(&b, "\nWrite the test in package %q.\n", pkg)
	b.WriteString("\nTHE PUBLIC SURFACE (bodies removed — this is all you get):\n")
	b.WriteString(PublicAPI(built))
	if len(usage) > 0 {
		b.WriteString("\n\nTESTS THAT PASS TODAY. Read them for HOW this API is called - what a callback's\n" +
			"return value means, what units an argument is in, what order things are set up.\n" +
			"Do NOT read them for what is correct: they were written against the plan, and\n" +
			"whether the plan matched the request is the question you are here to answer.\n")
		for _, f := range usage {
			fmt.Fprintf(&b, "\n--- %s ---\n%s\n", SafeRelPath(f.Path), strings.TrimSpace(f.Content))
		}
	}

	fmt.Fprintf(&b, "\n\nWrite the test file at exactly this path: %s\n", path)
	b.WriteString(projectContext(path, module))
	return b.String()
}

// packageNeighbours lists what the package a task writes into ALREADY declares.
//
// existingSources shows only the files a task says it will touch. When the task
// adds a NEW file to an existing package, that lookup misses entirely and the
// coder writes into a package it has never seen — so it reimplements helpers
// that are already there, and the redeclaration breaks the build.
//
// Measured on the first repository-mode run, against a real project: the task
// was "add a diff subcommand", the new file was cmd/tessera/diff.go, and the
// coder wrote its own canonicalJSON. The package already had one, at
// cmd/tessera/main.go:601. Go reports that collision at ONE of the two sites and
// picked the pre-existing file, so the run announced "pre-existing errors in
// cmd/tessera/main.go" about a file the user had not touched and which vets
// clean on its own.
//
// Names only, never bodies. The coder needs to know what is taken, not how any
// of it works; the bodies are what existingSources is for, and pouring a whole
// package into every prompt would crowd out the task.
// neighbourSourceBudget caps how much of an existing package is shown per
// directory: enough for a CLI's worth of types and signatures, bounded so a
// large package cannot crowd out the task itself.
const neighbourSourceBudget = 20000

func packageNeighbours(b *Baseline, task Task) string {
	if b == nil || len(task.Files) == 0 {
		return ""
	}

	// The directories this task writes into. Package identity in Go is per
	// directory, which is also what decides whether two names collide.
	dirs := map[string]bool{}
	writing := map[string]bool{}
	for _, f := range task.Files {
		rel := SafeRelPath(f)
		if rel == "" || !strings.HasSuffix(rel, ".go") {
			continue
		}
		dirs[gopath.Dir(rel)] = true
		writing[rel] = true
	}
	if len(dirs) == 0 {
		return ""
	}

	byDir := map[string][]string{}
	srcByDir := map[string]string{}
	spent := map[string]int{}
	for _, f := range b.Files {
		rel := SafeRelPath(f.Path)
		if rel == "" || !strings.HasSuffix(rel, ".go") || writing[rel] {
			continue
		}
		dir := gopath.Dir(rel)
		if !dirs[dir] {
			continue
		}
		stripped := strings.TrimSpace(stripGoBodies(f.Content))
		for _, line := range apiSignatureRe.FindAllString(stripped, -1) {
			for _, n := range declaredNames(strings.Join(strings.Fields(line), " ")) {
				if n != "" {
					byDir[dir] = append(byDir[dir], n)
				}
			}
		}
		// Declarations, not just names.
		//
		// A name list says canonicalJSON is taken; it does not say what a
		// receipt LOOKS like. Measured on the same run, one attempt later: the
		// coder wrote r1.Metrics against a struct whose metrics live inside a
		// Report map[string]any, and after three attempts the task never
		// compiled. stripGoBodies drops function bodies and leaves type
		// declarations whole, which is exactly the split wanted here: the shape
		// of the data, none of the logic.
		if spent[dir] < neighbourSourceBudget {
			srcByDir[dir] += "\n" + stripped
			spent[dir] += len(stripped)
		}
	}

	var dirList []string
	for d := range byDir {
		dirList = append(dirList, d)
	}
	sort.Strings(dirList)

	var out strings.Builder
	for _, d := range dirList {
		names := dedupeSorted(byDir[d])
		if len(names) == 0 {
			continue
		}
		fmt.Fprintf(&out, "\nTHE PACKAGE YOU ARE WRITING INTO (%s) ALREADY CONTAINS THIS.\n"+
			"Do NOT declare any of these again and do NOT write your own version of one -\n"+
			"they exist, and same-package code calls them directly, unexported ones included.\n"+
			"Use these types EXACTLY as declared. A field that is not listed here does not exist:\n%s\n",
			d, strings.TrimSpace(srcByDir[d]))
	}
	return out.String()
}

func dedupeSorted(in []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, s := range in {
		if seen[s] {
			continue
		}
		seen[s] = true
		out = append(out, s)
	}
	sort.Strings(out)
	return out
}
