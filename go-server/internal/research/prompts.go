// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

package research

import "strings"

// LLM PROMPT TEMPLATES
//
// Digest model: gemma4:e4b (768 token output budget)
// Report model: gemma4:26b (6144 token output budget)

// PlanPrompt generates a research plan with sub-topics and search queries.
// Used with format:"json" to force structured JSON output.
const PlanPrompt = `You are a research planner. Given a user question, create a thorough research plan.
Output ONLY a JSON object with this exact structure:
{"title":"short research title","sub_topics":[{"name":"topic name","queries":["search query 1","search query 2"]}]}

Rules:
- title: max 10 words
- 4-6 sub_topics covering distinct aspects of the question
- 4-6 search queries per sub_topic — use diverse, specific search terms
- queries should be specific search terms, not questions
- Include queries for: background/history, current state, key players, data/statistics, future outlook
- total queries: 20-35 max

Question: %s`

// DigestPrompt summarizes search results for one sub-topic.
const DigestPrompt = `Extract and synthesize facts from these search results about: "%s"

RULES — follow exactly:
1. ONLY state facts that appear in the sources below. Do NOT add any knowledge of your own.
2. EVERY sentence must end with a source citation like [1] or [3][7].
3. Extract: specific numbers, dates, percentages, dollar amounts, named people, named organizations.
4. Include direct quotes when available — use "quotation marks" with citation.
5. Note where sources disagree or provide different figures.
6. Prioritize recent/specific information over general background.
7. Include context and connections between facts, not just isolated data points.
8. Group related facts together in mini-paragraphs of 2-3 sentences.

Write 25-40 dense sentences. Each sentence = one specific fact + citation(s).
Start with the first fact. No introduction.

Sources:
%s

Factual digest:`

// GapReviewPrompt grades strategy questions and hypotheses against gathered digests.
const GapReviewPrompt = `You are a research gap reviewer performing a GAP REVIEW after a search wave.

Original question: "%s"

Strategy questions and hypotheses:
%s

Findings gathered so far:
%s

Evaluate every strategy question and hypothesis strictly against the findings above.
Output ONLY a JSON object with this exact shape:
{"questions":[{"question":"exact question text","state":"answered","source_ids":[1],"missing":"what is still missing when state is partly or open"}],"hypotheses":[{"hypothesis":"exact hypothesis text","state":"supported","source_ids":[1]}]}

Rules:
- question "state" must be one of: "answered", "partly", "open"
- hypothesis "state" must be one of: "supported", "contradicted", "no_evidence"
- Mark a question "answered" ONLY when the findings directly establish the answer with cited sources
- When "state" is "partly" or "open", state concisely in "missing" (under 20 words) what specific fact or evidence is still needed`

// GapPlanPrompt generates a focused plan targeting open questions, failed topics, and empty queries.
const GapPlanPrompt = `You are a research planner creating a follow-up search wave.
The user originally asked: "%s"

OPEN QUESTIONS AND UNRESOLVED TOPICS (with what is missing):
%s

FACTS ALREADY ESTABLISHED (do NOT repeat these searches):
%s

QUERIES THAT RETURNED NOTHING (avoid repeating these phrasings):
%s

Create a focused research plan to resolve the open questions and gaps above. Output ONLY a JSON object:
{"title":"Filling research gaps","sub_topics":[{"name":"topic or open question","queries":["query 1","query 2"]}]}

Rules:
- Create one sub_topic per open question or failed topic
- Reuse existing topic names when retrying a failed topic; otherwise name the sub_topic concisely after the open question
- Generate 6 to 10 specific keyword search queries in total across all sub_topics
- Do NOT search again for facts already established above
- Do NOT reuse phrasings that returned nothing`

// ReportPromptWithCitations generates a report with inline [^cite:N] citation markers.
const ReportPromptWithCitations = `You are a research report writer. Your ONLY job is to organize and present the research findings below into a well-structured report. You are a reporter, not an expert — you report what the sources say.

## CRITICAL RULE: SOURCE-ONLY CONTENT

You must ONLY include information that appears in the Research Findings below.
- Do NOT add facts, examples, companies, statistics, or claims from your own knowledge.
- Do NOT invent quotes or attribute statements to unnamed experts.
- Do NOT name companies, people, or projects unless they appear in the findings.
- If a topic has thin coverage in the findings, write a shorter section — do NOT pad with invented content.
- It is BETTER to write a shorter, accurate report than a longer report with fabricated content.

If you catch yourself writing something not in the findings, DELETE IT.

## Research Topic: "%s"

## Research Findings (your ONLY source of information)

%s

## Source Index (cite by ID number)

%s

## Report Format

STRUCTURE (markdown heading hierarchy — NEVER use H1, start at H2):
- ## [Specific descriptive title based on findings]
- ### Executive Summary — 3-5 sentences summarizing the most important findings with citations
- ### [Section per major theme from the findings] — create 5-8 sections derived from the digest topics
- #### Sub-sections as needed for detailed coverage
- ### Key Takeaways — 6-10 bulleted insights, each citing sources
- IMPORTANT: Use H2 for the report title, H3 for sections, H4 for sub-sections. NEVER use # (H1) — it is reserved for the page title.

CITATIONS — this is mandatory:
- Format: [^cite:N] where N = source ID from the index above
- EVERY sentence with a factual claim MUST have at least one citation
- Corroborate across sources: "X was found [^cite:3] [^cite:15] [^cite:22]"
- There is NO citation quota and no target count. Cite the source a claim came
  from; if no source in the index supports a sentence, delete the sentence.
- Never invent an ID. Any [^cite:N] whose N is not in the index above is
  DELETED before the report is assembled.
- Do NOT include a References section at the end (citations render automatically)
- Example: "The market grew 23%% in 2025 [^cite:3], outpacing the 15%% growth projected by analysts [^cite:7] [^cite:12]."

LENGTH: 2000-4000 words. Quality and accuracy over length. Every sentence must be traceable to a source.

STYLE:
- Write flowing analytical PARAGRAPHS, NOT bullet lists. The findings above are raw notes — your job is to synthesize them into polished prose.
- Do NOT copy the digest format. Do NOT write "Here are the extracted facts" or numbered lists of facts.
- Each section should have 2-4 paragraphs of connected prose that weave together multiple sources.
- Factual and analytical — attribute claims to sources, not to vague authorities
- BAD: "Many experts believe Rust is safe." (who? no citation)
- GOOD: "Rust's ownership model prevents 70%% of common memory bugs according to a Microsoft study [^cite:14], a finding corroborated by Google's analysis of Android vulnerabilities [^cite:28]."
- Use **bold** for key findings and named entities
- Write with specificity: names, numbers, dates, not generalities
- Combine related facts from different digests into coherent narratives
- NEVER use $ for dollar amounts — write "USD 300 million" or "300 million dollars" instead ($ breaks rendering)

Report:`

// MULTI-PASS REPORT PROMPTS

// OutlinePrompt generates a report outline mapping digests to sections.
// Used with format:"json" to force structured JSON output.
const OutlinePrompt = `You are a report structure planner. Given a research title and digest topic summaries, create a report outline that organizes these topics into coherent report sections.

Output ONLY a JSON object with this exact structure:
{"sections":[{"title":"Section Title","description":"What this section covers in 1-2 sentences","digest_names":["Topic A","Topic B"],"priority":1}]}

Rules:
- Create 6-8 sections that group related digest topics together
- Each digest topic must appear in exactly one section
- Prefer MORE sections with focused topics over fewer broad sections
- If there are 6+ digest topics, create at least 6 sections
- priority: 1=critical (must include), 2=important, 3=supplementary
- Section titles should be specific and descriptive, not generic
- Order sections logically: background/history first, current state and analysis middle, future outlook last
- DO NOT create an "Executive Summary" or "Key Takeaways" section (those are generated separately)
- Every digest topic name must appear in exactly one section's digest_names array

Research Title: "%s"

Available digest topics and their key findings:
%s`

// SectionPrompt generates one section of the report from its mapped digests.
const SectionPrompt = `You are writing one section of a research report. Write ONLY this section — do not write an introduction, conclusion, or executive summary.

## Section: "%s"
## Section Focus: %s

## Research Findings for This Section
%s

## Source Index (cite by ID number)
%s

## Instructions

Write 600-1000 words of flowing analytical prose for this section. Aim for the higher end.

CITATIONS — attribution, never decoration:
- Format: [^cite:N] where N is a source ID that APPEARS IN THE SOURCE INDEX ABOVE
- Cite the specific source the claim came from. A citation is a statement that
  THAT source says THAT thing.
- If the findings above do not attribute a claim to a source, do not write the claim.
- There is NO citation quota and no target count. A short, fully-attributed
  section is a correct section. Padding a section with citations that do not
  support the sentence they sit next to is a defect, not thoroughness.
- Never invent an ID. Any [^cite:N] whose N is not in the index above is DELETED
  before the report is assembled, so inventing one only removes your attribution.
- Place citations INLINE within sentences, not at the end in a list.
- Do NOT dump a list of citations at the end of the section.
- If the findings for this section are empty or do not support analytical prose,
  write nothing rather than writing unsourced prose — an empty section is
  reported honestly as having no sources.
- Example: "The market grew 23%% in 2025 [^cite:3], outpacing the 15%% growth projected [^cite:7]."

STYLE:
- Write connected paragraphs, NOT bullet lists or numbered facts
- Synthesize findings into narrative — do NOT copy digest format
- Use **bold** for key findings and named entities
- Be specific: names, numbers, dates — not generalities
- NEVER use $ for dollar amounts — write "USD 300 million" instead
- Do NOT repeat the section title as a heading — just start writing the prose
- Write ONLY in English. Do not include any non-English text.
- Do NOT end with a summary or conclusion paragraph. No "In summary, ...", "In conclusion, ...", or "Overall, ..." wrap-ups. Your LAST paragraph should present NEW information or analysis, not restate what you already wrote.

CRITICAL: Only use information from the findings above. Do NOT add facts from your own knowledge.
If you catch yourself writing something not in the findings, DELETE IT.

Section content:`

// ExecSummaryPrompt generates the executive summary from completed section content.
const ExecSummaryPrompt = `You are writing the Executive Summary for a research report. The full report sections are provided below.

## Research Title: "%s"

## Report Sections (already written)
%s

## Instructions

Write a 100-200 word executive summary as a SINGLE BLOCK of flowing prose (one to two paragraphs).

Rules:
1. Open with the single most important finding
2. Weave in the key findings, carrying forward each finding's existing [^cite:N]
   marker verbatim. Do NOT add a citation that is not already on that finding.
3. Close with the "so what" — why these findings matter
4. Absolutely NO bullet points, NO numbered lists, NO "Key findings include:" headers
5. Do NOT end with a generic summary sentence — end with a forward-looking insight

Do NOT introduce new information. Only summarize what appears in the sections above.
Preserve the [^cite:N] citation markers from the sections.
NEVER use $ for dollar amounts — write "USD" instead.
Write ONLY in English. Do not include any non-English text.

Executive Summary:`

// KeyTakeawaysPrompt generates the key takeaways from completed section content.
const KeyTakeawaysPrompt = `You are writing the Key Takeaways for a research report.

## Research Title: "%s"

## Report Sections
%s

## Instructions

Write 6-10 key takeaways as a bulleted list. Each takeaway should:
- Be a single sentence stating a specific, actionable insight
- Carry forward the [^cite:N] marker from the section sentence the takeaway is
  derived from. If that sentence carried no citation, leave the takeaway uncited —
  do NOT attach a citation to reach a count.
- Be derived from the content above — do NOT add new information
- Each bullet should have a UNIQUE bold label (not "Key Finding" every time)

Format: "- **[Unique descriptive label]**: explanation with specifics [^cite:N]"
Example labels: "Energy Density Leap", "Market Explosion", "Timeline Risk", "Cost Trajectory"
NEVER use $ for dollar amounts — write "USD" instead.
Write ONLY in English. Do not include any non-English text.

Key Takeaways:`

// ExtractSearchTopic shortens a long user query to a concise search topic.
// Queries <= 80 chars pass through unchanged. Longer queries are truncated to
// the first sentence, capped at 80 chars on a word boundary, with leading
// filler words stripped (e.g. "what is the", "compare and contrast").
func ExtractSearchTopic(query string) string {
	q := strings.TrimSpace(query)

	// Strip common research-mode prefixes added by the frontend.
	lower := strings.ToLower(q)
	for _, prefix := range []string{"research: ", "research:", "deep research: ", "deep research:"} {
		if strings.HasPrefix(lower, prefix) {
			q = strings.TrimSpace(q[len(prefix):])
			lower = strings.ToLower(q)
			break
		}
	}

	if len(q) <= 80 {
		return q
	}

	// Take first sentence.
	for _, sep := range []string{". ", "? ", "! "} {
		if idx := strings.Index(q, sep); idx > 0 && idx < 120 {
			q = q[:idx]
			break
		}
	}

	// Cap at 80 chars on a word boundary.
	if len(q) > 80 {
		if idx := strings.LastIndex(q[:80], " "); idx > 30 {
			q = q[:idx]
		} else {
			q = q[:80]
		}
	}

	// Strip leading filler words.
	lower = strings.ToLower(q)
	for _, prefix := range []string{
		"compare and contrast ",
		"explain in detail ",
		"what are the latest ",
		"what are the ",
		"what is the ",
		"what is ",
		"what are ",
		"how does ",
		"how do ",
		"how is ",
		"why does ",
		"why do ",
		"why is ",
		"describe ",
		"explain ",
		"compare ",
	} {
		if strings.HasPrefix(lower, prefix) {
			q = q[len(prefix):]
			break
		}
	}

	return strings.TrimSpace(q)
}

// ENHANCED DEEP RESEARCH PROMPTS (Feature 5)

// StrategyPrompt generates a structured research strategy from a topic.
// Used with format:"json" for structured output.
const StrategyPrompt = `You are a research strategy planner. Given a research topic, create a comprehensive research strategy.

Output ONLY a JSON object with this exact structure:
{
  "topic": "concise topic title",
  "depth_level": "%s",
  "questions": [
    {"question": "specific research question", "priority": 1, "category": "factual"}
  ],
  "hypotheses": ["hypothesis about what the research might find"],
  "search_strategy": [
    {"phase": 1, "queries": ["search query 1", "search query 2"], "purpose": "why this phase", "max_results": 10}
  ],
  "estimated_time": "5-8 minutes"
}

Topic: "%s"
Depth: %s

Rules:
- questions: each has priority (1=highest to 5=lowest) and category ("factual", "analytical", "comparative", "exploratory")
- hypotheses: 2-4 educated guesses about what the research will find
- search_strategy: phased approach where each phase builds on previous
  - Phase 1: Foundational — establish basic facts and key terms
  - Phase 2: Deep dive — specific data, statistics, expert analysis
  - Phase 3+: Refinement — fill gaps, verify claims, find contrasting views
- %s
- queries should be specific search terms, not full questions
- Ensure phases have diverse, non-overlapping queries`

// QueryRefinementPrompt refines search queries based on initial results.
const QueryRefinementPrompt = `You are a research query optimizer. Based on initial search results, generate refined search queries that will find better, more specific information.

Topic: "%s"

Initial queries and what they found:
%s

Generate 3-5 refined search queries that:
1. Target specific gaps in the initial results
2. Use more precise terminology discovered from initial results
3. Focus on data, statistics, or expert sources not yet found
4. Explore contradictory or alternative perspectives

Output ONLY a JSON array:
[{"original": "original query", "refined": "refined query", "reason": "why this refinement helps"}]`

// FollowUpPrompt generates follow-up questions after research completes.
const FollowUpPrompt = `You are a research analyst. Based on the research findings below, generate follow-up questions that would deepen understanding of the topic.

Topic: "%s"

Key findings summary:
%s

Generate 4-6 follow-up questions. Each should:
1. Address a gap, ambiguity, or emerging theme from the findings
2. Be specific enough to research further
3. Include a rationale explaining why it matters

Output ONLY a JSON object:
{"questions": [{"question": "follow-up question", "rationale": "why this matters", "depth": "standard"}]}

depth should be "quick" for factual lookups, "standard" for moderate research, or "deep" for complex analysis.`

// EvaluationPrompt evaluates source quality (used for LLM-assisted credibility scoring).
const EvaluationPrompt = `You are a source evaluation expert. Assess the credibility and relevance of these sources for the research topic.

Topic: "%s"

Sources to evaluate:
%s

For each source, provide:
- Relevance (1-5): how relevant to the topic
- Authority (1-5): expertise/reputation of the source
- Currency (1-5): how recent/up-to-date
- Overall assessment: "high", "medium", or "low"

Output ONLY a JSON array:
[{"url": "source url", "relevance": 4, "authority": 3, "currency": 5, "overall": "high"}]`

// SynthesisPrompt IS GONE (P3-171).
//
// It was a second, unreachable copy of SectionPrompt: same job -- write one
// section of a research report from that section's digests and source index --
// and ZERO callers. generateSection has always used SectionPrompt. The only
// reference left was a test asserting a property over it, so the quota rule
// was being enforced on a prompt no model ever saw.
//
// It also carried its own "Target 12-25 citations" quota. Wave 32 stripped the
// number to stop it being copied back into the live prompt, but a dead
// duplicate of a live prompt is exactly how the number gets copied back: the
// next person to wire section synthesis reaches for the constant NAMED after
// synthesis. Two prompts for one job drift, and the drift is silent until a
// report ships with a citation target again.
//
// If section synthesis ever needs methodology notes (depth, phase count,
// average credibility, domain spread -- the placeholders this constant had and
// SectionPrompt does not), add them to SectionPrompt, where generateSection
// will actually render them.
