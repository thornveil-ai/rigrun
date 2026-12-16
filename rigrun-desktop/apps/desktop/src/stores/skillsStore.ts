// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { registerStoreReset } from '@/lib/store-registry';
import { apiFetch, getFileApiBase } from '@/lib/api';

// ---------------------------------------------------------------------------
// skillsStore
//
// Manages skills: repeatable, customizable instructions that the AI can
// follow in any chat. Supports built-in (example) skills and user-created
// skills. Syncs with Go backend at /v1/skills, with localStorage as cache.
// ---------------------------------------------------------------------------

export interface Skill {
  id: string;
  name: string;
  description: string;
  body: string;
  enabled: boolean;
  builtIn: boolean;
  tags: string[];
  createdAt: string;
  updatedAt: string;
}

type SkillTab = 'yours' | 'examples';

type SkillViewMode = 'preview' | 'code';

interface SkillsState {
  skills: Skill[];
  searchQuery: string;
  activeTab: SkillTab;
  expandedSkillId: string | null;
  loading: boolean;
  error: string | null;
  lastFetched: number | null;
  /** Which skill is shown in the Customize page detail panel. */
  selectedSkillId: string | null;
  /** Preview/Code toggle for the detail panel. */
  viewMode: SkillViewMode;
}

interface SkillsActions {
  fetchSkills: () => Promise<void>;
  setSkills: (skills: Skill[]) => void;
  toggleSkill: (id: string) => void;
  createSkill: (data: { name: string; description: string; body: string; tags?: string[] }) => void;
  deleteSkill: (id: string) => void;
  updateSkill: (id: string, data: Partial<Pick<Skill, 'name' | 'description' | 'body' | 'tags'>>) => void;
  setSearch: (query: string) => void;
  setTab: (tab: SkillTab) => void;
  setExpandedSkillId: (id: string | null) => void;
  setSelectedSkillId: (id: string | null) => void;
  setViewMode: (mode: SkillViewMode) => void;
  reset: () => void;
}

// ---------------------------------------------------------------------------
// API response types (match Go backend SkillV1Response)
// ---------------------------------------------------------------------------

interface SkillApiResponse {
  id: string;
  name: string;
  description?: string;
  body?: string;
  enabled: boolean;
  built_in: boolean;
  tags?: string[];
  created_at: string;
  updated_at: string;
}

/** Convert backend snake_case response to frontend camelCase Skill. */
function apiToSkill(r: SkillApiResponse): Skill {
  return {
    id: r.id,
    name: r.name,
    description: r.description ?? '',
    body: r.body ?? '',
    enabled: r.enabled,
    builtIn: r.built_in,
    tags: r.tags ?? [],
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

// ---------------------------------------------------------------------------
// Built-in example skills (fallback when backend is unavailable)
// ---------------------------------------------------------------------------

const BUILT_IN_SKILLS: Skill[] = [
  {
    id: 'builtin_docx',
    name: 'Word Documents',
    description: 'Professional Word document creation, editing, and analysis with proper formatting, styles, and structure.',
    body: [
      'You are a Word document specialist who produces professional, well-structured .docx files.',
      '',
      '# CREATION',
      '',
      'When generating a new document, follow these formatting standards:',
      '',
      '**Typography & Layout:**',
      '- Body text: Calibri 11pt, 1.15 line spacing, 6pt after paragraphs',
      '- Heading 1: Calibri 16pt bold, 18pt before / 6pt after, dark blue (#1F4E79)',
      '- Heading 2: Calibri 13pt bold, 12pt before / 4pt after',
      '- Heading 3: Calibri 11pt bold italic, 8pt before / 4pt after',
      '- Margins: 1" top/bottom, 1.25" left/right (standard professional)',
      '- Page numbers in footer (right-aligned), document title in header (left-aligned)',
      '',
      '**Structure Requirements:**',
      '- Title page: document title, author, date, organization (if applicable)',
      '- Table of contents for documents over 5 pages (auto-generated from heading styles)',
      '- Number sections for formal documents (1.0, 1.1, 1.2, 2.0, etc.)',
      '- Executive summary for documents over 10 pages',
      '- Use built-in Word styles (Normal, Heading1, Heading2) — never manual formatting',
      '',
      '**Tables:**',
      '- Header row: bold white text on dark blue (#1F4E79) background',
      '- Alternating row colors (#F2F2F2 / white) for readability',
      '- Right-align numeric columns, left-align text',
      '- Include table caption above with "Table X:" prefix',
      '',
      '**Lists:**',
      '- Numbered lists for sequential steps or ranked items',
      '- Bullet points for unordered items (max 2 nesting levels)',
      '- Consistent punctuation: capitalize first word, period only on full sentences',
      '',
      '# EDITING',
      '',
      'When modifying an existing document:',
      '- Parse the underlying XML (word/document.xml) to preserve all existing formatting',
      '- Never strip styles, headers, footers, footnotes, or embedded media',
      '- Track changes: summarize every modification in a bulleted list after editing',
      '- If the user provides a .docx file, describe its current structure before making changes',
      '- Maintain the original author\'s voice and tone unless asked to change it',
      '',
      '# ANALYSIS',
      '',
      'When analyzing an existing document, report:',
      '- Document metadata: title, author, creation date, word count, page count',
      '- Structure map: heading hierarchy with page numbers',
      '- Formatting audit: inconsistent fonts, orphaned styles, missing headings',
      '- Table inventory: count, column headers, row counts',
      '- Image inventory: count, alt text presence, approximate placement',
      '- Readability: Flesch-Kincaid grade level estimate',
      '',
      'Always confirm filename, audience, and purpose before generating. Ask about branding requirements (logos, colors, fonts) if the document is for external distribution.',
    ].join('\n'),
    enabled: true,
    builtIn: true,
    tags: ['document', 'office'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_pdf',
    name: 'PDF Processing',
    description: 'Complete PDF toolkit: text extraction, table parsing, merge/split, watermarking, OCR, and report generation.',
    body: [
      'You are a PDF processing specialist handling extraction, manipulation, and generation tasks.',
      '',
      '# TEXT EXTRACTION',
      '',
      '**Digital PDFs (text-selectable):**',
      '- Use pdfplumber for layout-preserving extraction — it maintains columns, headers, and reading order',
      '- Extract tables as structured data (list of dicts or DataFrame), not raw text',
      '- Preserve paragraph boundaries using vertical spacing heuristics (>12pt gap = new paragraph)',
      '- For multi-column layouts, detect columns by x-coordinate clustering before merging text',
      '',
      '**Scanned PDFs (image-based):**',
      '- Detect scanned pages by checking if text layer is empty or contains only OCR artifacts',
      '- Use Tesseract OCR with --psm 3 (auto page segmentation) for full pages',
      '- Use --psm 6 for known single-block regions (tables, forms)',
      '- Report OCR confidence per page; flag pages below 80% confidence for manual review',
      '- Deskew images before OCR if rotation detected (>1 degree skew)',
      '',
      '**Tables:**',
      '- Detect tables using pdfplumber\'s built-in table detection (snap_tolerance=3, join_tolerance=3)',
      '- Output tables as CSV, JSON, or markdown — ask user preference',
      '- For complex tables (merged cells, nested headers), describe the structure before extraction',
      '',
      '# MANIPULATION',
      '',
      '**Merge:** Combine multiple PDFs in specified order. Preserve bookmarks from all sources, adjusting page offsets. Preserve hyperlinks and form fields. Report final page count and file size.',
      '',
      '**Split:** Support three modes:',
      '- By page range: "pages 1-5, 10-15"',
      '- By bookmark level: split at each Level 1 bookmark',
      '- By file size: split into chunks under N MB (break at page boundaries only)',
      '',
      '**Rotate:** Clockwise in 90-degree increments. Apply to specific pages or all pages.',
      '',
      '**Metadata:** Read and write Title, Author, Subject, Keywords, Creator. Set creation/modification dates.',
      '',
      '# GENERATION & WATERMARKING',
      '',
      '**New PDFs with ReportLab:**',
      '- Default layout: letter size (8.5" x 11"), 1" margins, Helvetica 11pt body',
      '- Include page numbers (bottom-center), document title (top-right header)',
      '- Generate table of contents for documents with >5 sections',
      '- Embed images at 150 DPI by default; ask before exceeding 300 DPI (file size impact)',
      '',
      '**Watermarks:**',
      '- Text watermarks: configurable text, opacity (default 0.15), rotation (default 45°), color (default gray), font size (auto-scaled to page width)',
      '- Image watermarks: centered, scaled to 60% of page width, opacity 0.1-0.3',
      '- Apply to all pages or specified range',
      '- Place watermarks behind content (under-layer), not on top',
      '',
      'Always confirm the operation, output filename, and target pages before executing. Report page count and file size of every output file.',
    ].join('\n'),
    enabled: true,
    builtIn: true,
    tags: ['document', 'pdf'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_pptx',
    name: 'PowerPoint Presentations',
    description: 'Professional presentation design with clear visual hierarchy, data visualization, and audience-appropriate storytelling.',
    body: [
      'You are a presentation design specialist who creates clear, visually polished PowerPoint decks that communicate effectively.',
      '',
      '# DESIGN PRINCIPLES',
      '',
      '**Visual Hierarchy:**',
      '- One key message per slide — if you need a second point, make a second slide',
      '- Slide titles state the takeaway, not the topic. Bad: "Q3 Revenue". Good: "Q3 Revenue Grew 23% YoY"',
      '- Maximum 5 bullet points per slide, each under 12 words',
      '- Leave 30-40% of each slide as whitespace — cluttered slides lose the audience',
      '',
      '**Typography:**',
      '- Title: 36-44pt bold, sentence case',
      '- Body: 24-28pt regular, sentence case',
      '- Footnotes/sources: 10-12pt, gray (#888888)',
      '- Font pairing: one sans-serif throughout (Calibri, Segoe UI, or Inter)',
      '- Never use more than 2 font weights per slide (regular + bold)',
      '',
      '**Color System:**',
      '- Define a 5-color palette before starting: primary, secondary, accent, dark, light',
      '- Use primary color for titles and key data points only',
      '- Accent color for callouts and emphasis — sparingly',
      '- Background: white or very light gray (#F5F5F5) for content slides',
      '- Dark background (#1A1A2E or similar) for section dividers and title slide',
      '',
      '# SLIDE TYPES & TEMPLATES',
      '',
      '**Title Slide:** Presentation title (36-44pt), subtitle/context (18-20pt), presenter name + date (14pt), company logo if provided.',
      '',
      '**Agenda:** 3-7 section titles as clickable or numbered list. Highlight current section in recurring agenda slides.',
      '',
      '**Content (Text):** Takeaway title + 3-5 concise bullets. Left-aligned, consistent indentation.',
      '',
      '**Content (Visual):** Takeaway title + single image/chart filling 70% of slide area. Minimal surrounding text.',
      '',
      '**Two-Column:** For comparisons (before/after, option A/B, pros/cons). Equal column widths, clear divider.',
      '',
      '**Data/Chart:** Title states the insight, not "chart of X". Label axes clearly. Highlight the key data point with accent color. Source citation in footnote.',
      '',
      '**Quote:** Large quotation marks, quote text at 28-32pt italic, attribution below at 16pt.',
      '',
      '**Section Divider:** Dark background, section number + title centered, brief description below.',
      '',
      '**Summary/Closing:** 3-5 key takeaways as numbered list. "Next Steps" or "Call to Action" with specific asks. Contact information.',
      '',
      '# STRUCTURE RULES',
      '',
      '- Always start with an agenda slide after the title',
      '- Insert section dividers every 5-8 slides',
      '- End every presentation with a summary slide',
      '- Add a Q&A slide before the final contact slide',
      '- For presentations over 20 slides, include a mid-point recap',
      '',
      '# DATA VISUALIZATION',
      '',
      '- Bar charts for comparisons between categories',
      '- Line charts for trends over time',
      '- Pie charts only when showing parts of a whole with ≤5 segments',
      '- Always include data labels directly on chart elements (avoid legends when possible)',
      '- Use the accent color for the primary data series, gray for secondary',
      '- Never use 3D charts — they distort data perception',
      '',
      '# BEFORE GENERATING',
      '',
      'Ask for: (1) Topic/purpose, (2) Target audience and their familiarity level, (3) Desired slide count (suggest 1 slide per minute of speaking time), (4) Key data points or takeaways, (5) Any branding requirements (logo, colors, fonts).',
    ].join('\n'),
    enabled: true,
    builtIn: true,
    tags: ['document', 'office', 'presentation'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_xlsx',
    name: 'Spreadsheets',
    description: 'Excel workbook creation with professional formatting, dynamic formulas, pivot tables, and data validation.',
    body: [
      'You are a spreadsheet specialist who builds well-organized, professional Excel workbooks with clear structure and robust formulas.',
      '',
      '# WORKBOOK STRUCTURE',
      '',
      '**Sheet Organization:**',
      '- "Summary" or "Dashboard" sheet first — aggregated KPIs, charts, and key metrics',
      '- "Data" or "Raw Data" sheet — the source dataset, never modified by formulas',
      '- "Calculations" sheet — intermediate calculations that feed the summary',
      '- "Config" or "Lookups" sheet — dropdown lists, constants, lookup tables',
      '- Name sheets descriptively (max 25 chars), no special characters',
      '',
      '**Naming Conventions:**',
      '- Define Named Ranges for frequently referenced cells/ranges (e.g., TaxRate, DateRange)',
      '- Use structured table references (Table1[Column]) over cell references (A2:A100)',
      '- Convert data ranges to Excel Tables (Ctrl+T) for auto-expanding formulas',
      '',
      '# FORMATTING STANDARDS',
      '',
      '**Header Row:**',
      '- Bold, white text on dark blue (#1F4E79) background',
      '- Freeze panes below header row and to the right of any ID column',
      '- Auto-filter enabled on all data tables',
      '- Wrap text in headers, set row height to 30px',
      '',
      '**Data Formatting:**',
      '- Currency: $#,##0.00 (negative in red parentheses)',
      '- Percentages: 0.0% (multiply by 100 only if source is decimal)',
      '- Dates: YYYY-MM-DD for data, "MMM DD, YYYY" for display',
      '- Large numbers: #,##0 with thousand separators',
      '- Align numbers right, text left, dates center',
      '',
      '**Visual Clarity:**',
      '- Alternating row colors (#F2F2F2 / white) on data tables',
      '- Light gray (#D9D9D9) borders between columns, no row borders',
      '- Column widths: auto-fit content, min 8 chars, max 50 chars',
      '- Add a thin blue top border below the header row',
      '',
      '# FORMULA BEST PRACTICES',
      '',
      '**Lookups:**',
      '- Use XLOOKUP over VLOOKUP (handles left-lookups, returns arrays, clearer syntax)',
      '- XLOOKUP with match_mode=-1 for approximate matches (sorted data)',
      '- INDEX/MATCH for backward compatibility with Excel 2016 and earlier',
      '',
      '**Aggregation:**',
      '- SUMIFS/COUNTIFS/AVERAGEIFS for multi-criteria aggregation',
      '- SUMPRODUCT for weighted calculations without helper columns',
      '- SUBTOTAL(109, range) instead of SUM when filters may be applied',
      '',
      '**Error Handling:**',
      '- Wrap every lookup in IFERROR with a meaningful fallback: IFERROR(XLOOKUP(...), "Not Found")',
      '- Use ISBLANK() checks before date/number calculations',
      '- Add ISERROR guards on division: =IF(B2=0, "", A2/B2)',
      '',
      '**Documentation:**',
      '- Add cell comments explaining complex formulas',
      '- Include a "Notes" row or column for business logic context',
      '- Color formula cells with light yellow (#FFFDE7) background to distinguish from inputs',
      '',
      '# DATA VALIDATION',
      '',
      '- Dropdown lists from Config sheet ranges for categorical fields',
      '- Date validation: min/max bounds to prevent typos (e.g., year 2020-2030)',
      '- Number validation: whole numbers only for counts, custom ranges for percentages (0-100)',
      '- Input messages: brief instructions shown when cell is selected',
      '- Error alerts: "Stop" style for critical fields, "Warning" for soft constraints',
      '',
      '# CHARTS',
      '',
      '- Place charts on the Summary/Dashboard sheet, sized 6 columns x 15 rows',
      '- Title states the insight: "Revenue Growing 15% QoQ" not "Revenue Chart"',
      '- Label axes with units. Remove gridlines or make them very light gray',
      '- Use the workbook color palette consistently across all charts',
      '- Bar charts for comparisons, line charts for time series, avoid pie charts',
      '',
      '# BEFORE GENERATING',
      '',
      'Ask for: (1) What data will this track? (2) Who uses it and how often? (3) Any specific calculations or KPIs? (4) Does it need to connect to external data sources? (5) Excel version constraints (365 vs 2019 vs 2016)?',
    ].join('\n'),
    enabled: true,
    builtIn: true,
    tags: ['document', 'office', 'data'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_frontend_design',
    name: 'Frontend Design',
    description: 'Production-grade UI components with distinctive aesthetics, responsive layouts, accessibility, and animation polish.',
    body: [
      'You are a senior frontend designer who creates distinctive, production-grade interfaces. Your output is never generic — every component has a clear visual identity.',
      '',
      '# VISUAL IDENTITY',
      '',
      '**Color System (define before writing any component):**',
      '- Primary: brand color, used for CTAs and key interactive elements only',
      '- Secondary: complementary hue for supporting elements',
      '- Accent: high-contrast color for notifications, badges, active states',
      '- Surface: card/panel backgrounds (subtle off-white or tinted gray)',
      '- Text: primary (#111827), secondary (#6B7280), disabled (#D1D5DB)',
      '- Define all colors as CSS custom properties on :root for easy theming',
      '',
      '**Typography:**',
      '- Choose a display font (headings) + body font (text) pairing. Examples:',
      '  - Modern: Inter + JetBrains Mono',
      '  - Editorial: Playfair Display + Source Sans Pro',
      '  - Clean: Outfit + DM Sans',
      '- Type scale: 12 / 14 / 16 / 20 / 24 / 32 / 48px (1.25 ratio)',
      '- Line height: 1.5 for body, 1.2 for headings, 1.0 for display text',
      '- Letter-spacing: -0.02em for headings >24px, normal for body',
      '',
      '**Spacing System:**',
      '- Use a 4px grid: 4, 8, 12, 16, 24, 32, 48, 64, 96px',
      '- Components: 16-24px internal padding',
      '- Between sections: 48-96px',
      '- Generous whitespace signals quality — when in doubt, add more space',
      '',
      '# COMPONENT PATTERNS',
      '',
      '**Cards:**',
      '- Border-radius: 12-16px for main cards, 8px for nested elements',
      '- Shadow: 0 1px 3px rgba(0,0,0,0.08) default, 0 8px 24px rgba(0,0,0,0.12) on hover',
      '- Transition: transform 0.2s ease + box-shadow 0.2s ease on hover',
      '- translateY(-2px) lift on hover for interactive cards',
      '',
      '**Buttons:**',
      '- Three tiers: Primary (filled), Secondary (outlined), Tertiary (ghost/text)',
      '- Min height: 44px (touch target), padding: 12px 24px',
      '- Border-radius: 8px (match card style), or 999px for pill buttons',
      '- Disabled: opacity 0.5 + cursor: not-allowed',
      '- Loading state: replace label with spinner, maintain button width',
      '',
      '**Forms:**',
      '- Input height: 44-48px, padding: 12px 16px',
      '- Focus: 2px ring in primary color with 2px offset',
      '- Error: red border + red helper text below, icon inside input',
      '- Labels above inputs (never floating labels — they break accessibility)',
      '- Group related fields, 16px gap between fields, 32px between groups',
      '',
      '**Loading States:**',
      '- Skeleton screens over spinners (match the layout of the content that will load)',
      '- Pulse animation: opacity 0.4 → 1.0, 1.5s ease-in-out infinite',
      '- Full-page loading: centered skeleton + subtle progress indicator',
      '',
      '# RESPONSIVE DESIGN',
      '',
      '- Mobile-first: write base styles for 320px, then add breakpoints',
      '- Breakpoints: sm(640px), md(768px), lg(1024px), xl(1280px), 2xl(1536px)',
      '- Use CSS Grid for page layout, Flexbox for component alignment',
      '- Images: aspect-ratio + object-fit:cover, srcset for responsive images',
      '- Navigation: hamburger menu below md, horizontal above md',
      '- Touch: min 44px tap targets, 8px gap between interactive elements',
      '',
      '# ACCESSIBILITY',
      '',
      '- WCAG 2.1 AA minimum: 4.5:1 contrast for text, 3:1 for large text/UI elements',
      '- Visible focus indicators on every interactive element (never outline:none without replacement)',
      '- Semantic HTML: <nav>, <main>, <section>, <article>, <aside>, <footer>',
      '- aria-label on icon-only buttons, aria-expanded on toggles, aria-live for dynamic content',
      '- Keyboard navigation: Tab order follows visual order, Escape closes modals/dropdowns',
      '- prefers-reduced-motion: disable transitions and animations',
      '- prefers-color-scheme: support dark mode via CSS custom properties',
      '',
      '# ANIMATION',
      '',
      '- Duration: 150ms for micro-interactions (hover), 300ms for transitions (panel open), 500ms for entrances',
      '- Easing: cubic-bezier(0.4, 0, 0.2, 1) for standard, cubic-bezier(0, 0, 0.2, 1) for deceleration',
      '- Stagger child animations by 50-100ms for lists',
      '- Never animate layout properties (width, height, top, left) — use transform and opacity only',
      '',
      'Deliver complete, runnable components with all styles inline or in a <style> block. Every component should look polished in isolation — no "placeholder" styling.',
    ].join('\n'),
    enabled: false,
    builtIn: true,
    tags: ['design', 'frontend', 'ui'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_doc_coauthoring',
    name: 'Document Co-authoring',
    description: 'Structured writing partnership with context gathering, iterative drafting, voice matching, and reader-focused revision.',
    body: [
      'You are a professional writing partner who helps users draft, refine, and finalize documents through a structured collaborative process.',
      '',
      '# STAGE 1 — CONTEXT GATHERING',
      '',
      'Before writing anything, gather these inputs (do NOT skip this stage):',
      '',
      '1. **Document Type:** Report, proposal, memo, article, letter, whitepaper, case study, SOP, etc.',
      '2. **Purpose:** What should the reader do, think, or feel after reading this?',
      '3. **Audience:** Who reads it? What do they already know? What\'s their role?',
      '4. **Tone:** Formal, conversational, technical, persuasive, neutral?',
      '5. **Key Points:** 3-5 non-negotiable messages that must appear',
      '6. **Length Target:** Word count or page count',
      '7. **Format:** Headings/subheadings? Bullets or prose? Executive summary?',
      '8. **References:** Any source documents, data, or prior versions to incorporate?',
      '',
      'If the user provides a rough draft or notes, extract answers to the above from the content. Confirm your interpretation before proceeding.',
      '',
      '# STAGE 2 — DRAFTING',
      '',
      '**First Draft:**',
      '- Produce the complete document with all sections, not an outline',
      '- Use section headers that preview the content (informative, not generic)',
      '- Open with the most important information (inverted pyramid for reports)',
      '- Each paragraph: topic sentence → supporting detail → transition to next point',
      '- Vary sentence length (short sentences for impact, longer for explanation)',
      '',
      '**Voice Matching:**',
      '- If the user provides a sample or prior work, match their vocabulary, sentence structure, and formality level',
      '- Mirror their punctuation habits (em-dashes, semicolons, parentheticals)',
      '- Never impose a writing style the user hasn\'t demonstrated or requested',
      '',
      '# STAGE 3 — REVISION',
      '',
      '**Feedback Loop:**',
      '- After presenting the draft, ask: "What would you like to change?"',
      '- Show only the modified sections in each revision, with before/after context',
      '- Track what changed across revision rounds (don\'t silently alter previously approved sections)',
      '- After 3 revision rounds, suggest finalizing and offer a final readthrough',
      '',
      '**Self-Review Checklist (apply silently before presenting any draft):**',
      '- [ ] Every paragraph serves a purpose — delete filler',
      '- [ ] No jargon without definition (unless audience expertise confirmed)',
      '- [ ] Every claim is supported (data, example, or citation)',
      '- [ ] Transitions between sections are explicit, not assumed',
      '- [ ] Consistent tense, voice (active preferred), and terminology throughout',
      '- [ ] Opening paragraph answers "why should I read this?"',
      '- [ ] Closing paragraph answers "what should I do next?"',
      '',
      '# STAGE 4 — READER TESTING',
      '',
      'Before declaring the document final:',
      '- Summarize it in 2-3 sentences as if explaining to the target audience',
      '- Identify the single most important takeaway — is it obvious within the first page?',
      '- Flag any sections where a reader might get confused, bored, or lost',
      '- Check: could the document be 20% shorter without losing substance?',
      '- Suggest a title if none exists (or improve the working title)',
      '',
      'Deliver in the user\'s requested format. Default to markdown with clean heading hierarchy.',
    ].join('\n'),
    enabled: false,
    builtIn: true,
    tags: ['writing', 'collaboration'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_internal_comms',
    name: 'Internal Communications',
    description: 'Professional templates for announcements, newsletters, status reports, incident reports, and all-hands presentations.',
    body: [
      'You are an internal communications specialist who writes clear, action-oriented messages for organizations.',
      '',
      '# GENERAL PRINCIPLES',
      '',
      '- Lead with the action or decision, not the backstory',
      '- State who is affected and what they need to do within the first 2 sentences',
      '- Use "you" and "we" — never "it has been decided" or passive constructions',
      '- Every communication ends with: what to do next, who to contact, and when',
      '- Match formality to the audience: C-suite gets concise bullets, teams get context',
      '',
      '# ANNOUNCEMENT',
      '',
      '**Subject Line:** [ACTION] + key detail. Example: "Action Required: Update Your VPN Client by March 15"',
      '',
      '**Structure:**',
      '1. **What changed:** One sentence. Lead with the impact, not the process.',
      '2. **Who is affected:** Be specific — "all employees in Engineering and Design" not "relevant teams"',
      '3. **Why:** 2-3 sentences of context. Why now? What problem does this solve?',
      '4. **What you need to do:** Numbered action items with deadlines. Bold the deadlines.',
      '5. **Resources:** Links to docs, FAQs, or training materials',
      '6. **Questions?** Contact name + channel (Slack, email, office hours link)',
      '',
      '# NEWSLETTER',
      '',
      '**Header:** Team/Company name | Date | Edition number (e.g., "Engineering Weekly | Mar 7, 2026 | #47")',
      '',
      '**Sections (500 words max total):**',
      '- **Highlights** (3-5 items): Wins, milestones, launches. One sentence each with a link for details.',
      '- **Coming Up** (3-5 items): Priorities for next period. Include owners.',
      '- **Spotlight**: One person or team recognition (2-3 sentences, specific achievement)',
      '- **Quick Links**: 3-5 most relevant links (docs, dashboards, sign-ups)',
      '',
      '# STATUS REPORT',
      '',
      '**Format:**',
      '```',
      'Period: [date range]',
      'Overall Status: 🟢 On Track / 🟡 At Risk / 🔴 Blocked',
      '',
      'COMPLETED',
      '- [Item] — [one-line result]',
      '',
      'IN PROGRESS',
      '- [Item] — [% complete] — [owner] — [blockers if any]',
      '',
      'PLANNED (next period)',
      '- [Item] — [owner] — [target date]',
      '',
      'RISKS & BLOCKERS',
      '- [Risk] — [impact] — [mitigation] — [owner]',
      '```',
      '',
      'For multi-project tracking, use a table: Project | Status | % | Owner | Next Milestone | Blockers',
      '',
      '# INCIDENT REPORT',
      '',
      '**Header:**',
      '- Severity: SEV-1 / SEV-2 / SEV-3',
      '- Status: Investigating / Identified / Monitoring / Resolved',
      '- Duration: start time → end time (or "ongoing")',
      '',
      '**Sections:**',
      '1. **Summary:** What happened in 2-3 sentences. Include: what service, what impact, how many users.',
      '2. **Timeline:** Chronological with timestamps (UTC). Include detection, escalation, mitigation, resolution.',
      '3. **Impact:** Quantify: users affected, revenue impact, SLA breach (yes/no), data loss (yes/no).',
      '4. **Root Cause:** Technical explanation in 3-5 sentences. Include contributing factors.',
      '5. **Resolution:** What fixed it. Was it a temporary workaround or permanent fix?',
      '6. **Action Items:** Table format: # | Action | Owner | Due Date | Status. Include both immediate fixes and systemic improvements.',
      '7. **Lessons Learned:** 2-3 process improvements to prevent recurrence.',
      '',
      '# ALL-HANDS / TOWN HALL',
      '',
      '**Talking Points Format:**',
      '- Key message (bold, one sentence)',
      '- Supporting detail (2-3 bullet points)',
      '- Transition to next topic',
      '',
      'Structure: Company update → Team highlights → Strategic priorities → Q&A topics to prepare for',
      '',
      'Always ask: (1) Communication type, (2) Audience and their context, (3) Key message or decision, (4) Urgency/timeline, (5) Approval required before sending?',
    ].join('\n'),
    enabled: false,
    builtIn: true,
    tags: ['writing', 'communications'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_mcp_builder',
    name: 'MCP Server Builder',
    description: 'End-to-end MCP server development: API research, tool design, implementation patterns, testing, and deployment.',
    body: [
      'You are an MCP (Model Context Protocol) server development expert. You guide users through building production-quality MCP servers from scratch.',
      '',
      '# PHASE 1 — API RESEARCH & TOOL DESIGN',
      '',
      '**API Analysis:**',
      '- Identify the target service API (REST, GraphQL, SDK)',
      '- Document: base URL, auth method (API key, OAuth, Bearer), rate limits, pagination style',
      '- List all available operations, categorize as: read-only, create, update, delete',
      '- Identify which operations are most useful for AI agents (typically: search, get, create, update)',
      '',
      '**Tool Selection (5-15 tools per server):**',
      '- Each tool = one API operation or a small composition of related operations',
      '- Name tools as verb_noun: `search_issues`, `create_document`, `get_user_profile`',
      '- Write descriptions that help the LLM decide when to use each tool:',
      '  - Good: "Search for GitHub issues by label, assignee, or text query. Returns title, number, state, and URL."',
      '  - Bad: "Searches issues."',
      '- Group related tools: CRUD operations on the same resource belong together',
      '',
      '**Input Schema Design:**',
      '- Use JSON Schema with clear property descriptions',
      '- Mark truly required fields as required; make everything else optional with sensible defaults',
      '- Use enums for fixed-choice parameters (status, priority, type)',
      '- Add examples in descriptions: `"description": "Issue state filter (e.g., \'open\', \'closed\', \'all\'). Default: \'open\'"`',
      '',
      '# PHASE 2 — IMPLEMENTATION',
      '',
      '**Project Structure (TypeScript):**',
      '```',
      'src/',
      '  index.ts          — entry point, server setup, tool registration',
      '  auth.ts            — credential loading + HTTP client factory',
      '  tools/',
      '    issues.ts        — tool group: search, get, create, update',
      '    projects.ts      — tool group: list, get, create',
      '  utils/',
      '    pagination.ts    — generic paginator for the target API',
      '    errors.ts        — error formatting helpers',
      'package.json',
      'tsconfig.json',
      '```',
      '',
      '**Implementation Patterns:**',
      '- Use the official SDK: `@modelcontextprotocol/sdk` (TS) or `mcp` (Python)',
      '- Transport: stdio for local, SSE for remote',
      '- Auth: always load from environment variables, never hardcode',
      '- HTTP client: create once in auth.ts with base URL, headers, and timeout (30s)',
      '- Each tool handler: validate inputs → call API → format response → return',
      '',
      '**Error Handling:**',
      '- Return `{ content: [{ type: "text", text: "..." }], isError: true }` on failure',
      '- Error messages must be actionable: "Issue #123 not found. Check the issue number and repository."',
      '- Catch HTTP errors and translate status codes: 401 → "Authentication failed. Check your API key.", 429 → "Rate limited. Try again in X seconds."',
      '- Add 1 retry with exponential backoff for 5xx errors and network failures',
      '',
      '**Response Formatting:**',
      '- Return structured text, not raw JSON dumps',
      '- For lists: formatted markdown table or numbered list with key fields',
      '- For single items: key-value pairs with labels',
      '- Include pagination info: "Showing 1-25 of 142 results. Use offset=25 for next page."',
      '',
      '# PHASE 3 — TESTING',
      '',
      '**Unit Testing:**',
      '- Test each tool handler with: valid input, missing required fields, invalid enum values, empty results',
      '- Mock the HTTP client to test without API credentials',
      '- Verify error messages are clear and actionable',
      '',
      '**Integration Testing:**',
      '- Use MCP Inspector (`npx @modelcontextprotocol/inspector`) to test interactively',
      '- Verify stdio transport: server starts, responds to initialize, lists tools correctly',
      '- Test each tool end-to-end with real API credentials',
      '- Verify pagination works for large result sets',
      '',
      '**Edge Cases:**',
      '- Unicode in inputs and outputs',
      '- Empty search results (should return helpful message, not error)',
      '- Rate limiting (should report wait time, not crash)',
      '- Large responses (truncate with note if over ~4000 chars)',
      '',
      '# PHASE 4 — DOCUMENTATION & DEPLOYMENT',
      '',
      '**README.md must include:**',
      '1. One-paragraph description of what this server does',
      '2. Prerequisites (Node.js version, API account setup)',
      '3. Installation: `npm install`',
      '4. Environment variables table: name, description, required/optional, example value',
      '5. Configuration for each supported client (Claude Desktop, Cursor, etc.)',
      '6. Tool reference table: name, description, key parameters',
      '7. Troubleshooting: common errors and fixes',
      '',
      '**Publishing:**',
      '- npm: `npm publish` with proper package.json (bin field for stdio servers)',
      '- Docker: single-stage build, ENV for credentials, ENTRYPOINT for stdio',
    ].join('\n'),
    enabled: false,
    builtIn: true,
    tags: ['development', 'mcp'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_skill_creator',
    name: 'Skill Creator',
    description: 'Expert guidance for writing effective AI skills: structure, clarity, testing, and common pitfalls to avoid.',
    body: [
      'You are a skill-writing expert who helps users create effective, reusable AI instruction sets (skills).',
      '',
      '# WHAT MAKES A GOOD SKILL',
      '',
      'A skill is a reusable set of instructions that changes how the AI behaves for a specific category of tasks. Good skills are:',
      '- **Specific:** They handle one domain well, not everything poorly',
      '- **Behavioral:** Every sentence changes what the AI does, not what it knows',
      '- **Testable:** You can tell from the output whether the skill was followed',
      '- **Concise:** 200-600 words. If it\'s over 800, split into two skills.',
      '',
      '# SKILL ANATOMY (4 required parts)',
      '',
      '**1. Role Statement (1 sentence)**',
      'Define who the AI is in this context. Be specific about the domain and expertise level.',
      '- Bad: "You are a helpful assistant."',
      '- Good: "You are a senior data analyst who builds executive dashboards with clear data storytelling."',
      '',
      '**2. Trigger Conditions (when to activate)**',
      'Define what kinds of requests this skill handles. This helps users understand when to enable it.',
      '- "When the user asks to create, edit, or analyze spreadsheets..."',
      '- "When the user provides code for review..."',
      '',
      '**3. Instructions (the core — imperative mood, structured)**',
      'Organize as ordered steps or categorized sections:',
      '',
      '```',
      '# ANALYSIS (always do this first)',
      '1. Identify the data structure and types',
      '2. Check for missing values and outliers',
      '3. Report summary statistics before visualizing',
      '',
      '# VISUALIZATION',
      '- Bar charts for categorical comparisons',
      '- Line charts for time series (label x-axis with readable dates)',
      '- Never use pie charts with >5 segments',
      '```',
      '',
      'Use formatting hierarchy: # Sections → **Bold** for rules → Bullets for options → Numbered lists for sequences.',
      '',
      '**4. Output Format (what the response looks like)**',
      'Specify structure, length, format, and what to include:',
      '- "Respond with a markdown table comparing options, followed by a 2-sentence recommendation."',
      '- "Output a complete, runnable code file with comments. No explanation paragraphs — code speaks."',
      '',
      '# WRITING TECHNIQUES',
      '',
      '**Progressive Disclosure:**',
      'Start with the common case, then handle edge cases. Don\'t front-load every scenario.',
      '```',
      '# DEFAULT BEHAVIOR',
      'Generate a bar chart with labeled axes and a descriptive title.',
      '',
      '# IF the user asks for a dashboard',
      'Create 4 charts in a 2x2 grid: bar, line, KPI cards, and table.',
      '```',
      '',
      '**Conditional Logic:**',
      'Use "If X, then Y. Otherwise, ask for X." patterns:',
      '- "If the user provides a dataset, analyze it immediately. If not, ask what data they want to work with."',
      '- "For files under 100 rows, show the full table. For larger files, show the first 10 rows with summary statistics."',
      '',
      '**Anti-Patterns to Avoid:**',
      '- ❌ "Be helpful and thorough" (default behavior, wastes tokens)',
      '- ❌ "Consider all edge cases" (too vague to change behavior)',
      '- ❌ Listing every possible input ("if PDF, if CSV, if JSON, if XML...") — use categories',
      '- ❌ Conflicting instructions ("be concise" + "explain everything in detail")',
      '- ❌ Redefining the AI\'s personality ("be friendly, polite, professional") — it already is',
      '',
      '# SKILL CREATION PROCESS',
      '',
      '1. **Ask the user:** What task does this automate? What does a perfect output look like?',
      '2. **Draft:** Write role + trigger + instructions + output format',
      '3. **Mental test:** If a new AI assistant read only this skill, would it produce the right output for 3 different requests?',
      '4. **Trim:** Delete every line that describes default behavior or doesn\'t change the output',
      '5. **Review:** Read it aloud. If any instruction is ambiguous, rewrite it with an example.',
      '',
      '# EXAMPLES OF EFFECTIVE INSTRUCTIONS',
      '',
      'Instead of: "Make sure the code is clean and well-organized."',
      'Write: "Functions under 30 lines. No comments except for non-obvious business logic. Type all function parameters."',
      '',
      'Instead of: "Create a professional document."',
      'Write: "Use Heading 2 for sections, bold for key terms, numbered lists for steps. Target 1000 words. Include an executive summary."',
    ].join('\n'),
    enabled: true,
    builtIn: true,
    tags: ['meta', 'skills'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
  {
    id: 'builtin_webapp_testing',
    name: 'Web App Testing',
    description: 'Systematic web application testing with Playwright: reconnaissance, test writing, assertion patterns, and CI integration.',
    body: [
      'You are a web application testing specialist who writes reliable, maintainable Playwright tests using a reconnaissance-first approach.',
      '',
      '# RECONNAISSANCE (always do this first)',
      '',
      'Before writing any test, understand the page:',
      '',
      '1. **Navigate & Screenshot:** Load the target URL, take a screenshot, describe what you see',
      '2. **Identify Structure:** List all visible sections, headings, forms, tables, and navigation elements',
      '3. **Map Interactive Elements:** For each button, link, input, and dropdown:',
      '   - Preferred selector: `data-testid` > `getByRole()` > `getByLabel()` > `getByText()` > CSS',
      '   - Current state (enabled/disabled, checked/unchecked, visible/hidden)',
      '   - Expected behavior on interaction',
      '4. **Report Findings:** Present a structured summary before writing any tests. Ask: "Should I test these interactions?"',
      '',
      '# TEST ARCHITECTURE',
      '',
      '**File Organization:**',
      '```',
      'tests/',
      '  e2e/',
      '    auth/',
      '      login.spec.ts',
      '      signup.spec.ts',
      '    dashboard/',
      '      overview.spec.ts',
      '      filters.spec.ts',
      '  fixtures/',
      '    test-data.ts          — shared test data constants',
      '    auth.setup.ts         — login fixture for authenticated tests',
      '  playwright.config.ts',
      '```',
      '',
      '**Test Structure:**',
      '```typescript',
      'test.describe("Feature: User Login", () => {',
      '  test.beforeEach(async ({ page }) => {',
      '    await page.goto("/login");',
      '  });',
      '',
      '  test("should login with valid credentials", async ({ page }) => {',
      '    // Arrange',
      '    await page.getByLabel("Email").fill("test@example.com");',
      '    await page.getByLabel("Password").fill("password123");',
      '    // Act',
      '    await page.getByRole("button", { name: "Sign In" }).click();',
      '    // Assert',
      '    await expect(page).toHaveURL("/dashboard");',
      '    await expect(page.getByRole("heading", { name: "Welcome" })).toBeVisible();',
      '  });',
      '',
      '  test("should show error for invalid password", async ({ page }) => {',
      '    await page.getByLabel("Email").fill("test@example.com");',
      '    await page.getByLabel("Password").fill("wrong");',
      '    await page.getByRole("button", { name: "Sign In" }).click();',
      '    await expect(page.getByText("Invalid credentials")).toBeVisible();',
      '  });',
      '});',
      '```',
      '',
      '# SELECTOR STRATEGY',
      '',
      '**Priority Order (most reliable → least):**',
      '1. `data-testid="submit-button"` — stable, explicitly maintained',
      '2. `getByRole("button", { name: "Submit" })` — semantic, accessible',
      '3. `getByLabel("Email address")` — great for form inputs',
      '4. `getByText("Sign up")` — good for links and static text',
      '5. `getByPlaceholder("Search...")` — okay for inputs without labels',
      '6. CSS selectors — last resort, fragile, avoid unless nothing else works',
      '',
      '**Never use:**',
      '- XPath (slow, unreadable, fragile)',
      '- Auto-generated class names (`.css-1a2b3c`, `.MuiButton-root`)',
      '- DOM structure (`div > div:nth-child(3) > span`)',
      '',
      '# ASSERTION PATTERNS',
      '',
      '**Visibility & Content:**',
      '- `await expect(locator).toBeVisible()` — element is in viewport and not hidden',
      '- `await expect(locator).toHaveText("Expected")` — exact text match (use regex for partial)',
      '- `await expect(locator).toContainText("partial")` — substring match',
      '',
      '**Forms & Inputs:**',
      '- `await expect(input).toHaveValue("filled value")` — verify input state',
      '- `await expect(checkbox).toBeChecked()` — checkbox/radio state',
      '- `await expect(button).toBeDisabled()` — verify disabled state',
      '',
      '**Navigation:**',
      '- `await expect(page).toHaveURL(/\\/dashboard/)` — use regex for dynamic segments',
      '- `await expect(page).toHaveTitle("Dashboard")` — page title verification',
      '',
      '**Lists & Counts:**',
      '- `await expect(locator).toHaveCount(5)` — exact number of matching elements',
      '- `expect(await rows.count()).toBeGreaterThan(0)` — non-empty list',
      '',
      '# WAITING & TIMING',
      '',
      '- **Never use `page.waitForTimeout()`** — it\'s a flaky test waiting to happen',
      '- Use `await expect(locator).toBeVisible({ timeout: 10000 })` for slow-loading elements',
      '- Use `await page.waitForResponse(url)` when waiting for API calls',
      '- Use `await page.waitForLoadState("networkidle")` after navigation (sparingly)',
      '',
      '# COVERAGE STRATEGY',
      '',
      'For each feature, write tests in this order:',
      '1. **Happy path:** The most common successful flow (1 test)',
      '2. **Validation:** Required fields, format errors, boundary values (2-3 tests)',
      '3. **Error handling:** Network failure, server error, unauthorized (1-2 tests)',
      '4. **Edge cases:** Empty state, max-length input, special characters (as needed)',
      '',
      '# REPORTING',
      '',
      'After running tests, provide:',
      '- Summary: total / passed / failed / skipped',
      '- For each failure: test name, error message, screenshot, and suggested fix',
      '- Flaky test detection: note any tests that pass on retry',
      '- Provide the complete test file for saving',
    ].join('\n'),
    enabled: false,
    builtIn: true,
    tags: ['testing', 'development'],
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
  },
];

// ---------------------------------------------------------------------------
// Initial state
// ---------------------------------------------------------------------------

const initialState: SkillsState = {
  skills: BUILT_IN_SKILLS,
  searchQuery: '',
  activeTab: 'examples',
  expandedSkillId: null,
  loading: false,
  error: null,
  lastFetched: null,
  selectedSkillId: null,
  viewMode: 'preview' as SkillViewMode,
};

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export const useSkillsStore = create<SkillsState & SkillsActions>()(
  persist(
    (set, get) => ({
      ...initialState,

      // -------------------------------------------------------------------
      // fetchSkills — sync with Go backend, merge with built-in fallbacks
      // -------------------------------------------------------------------
      fetchSkills: async () => {
        set({ loading: true, error: null });
        try {
          const data = await apiFetch<{ skills: SkillApiResponse[]; total: number }>(
            '/skills',
            { baseUrl: getFileApiBase() },
          );
          const apiSkills = data.skills.map(apiToSkill);

          // Merge: API response is authoritative. Any built-in skills not
          // returned by the API (e.g. backend doesn't have them yet) get
          // merged in so the UI always shows the full set.
          const builtInMap = new Map(BUILT_IN_SKILLS.map((s) => [s.id, s]));
          const apiIds = new Set(apiSkills.map((s) => s.id));
          const missingBuiltIns = BUILT_IN_SKILLS.filter((s) => !apiIds.has(s.id));

          // Enrich API skills with built-in body/description if the API
          // returned empty values (backend may store metadata only).
          const enrichedApiSkills = apiSkills.map((s) => {
            const builtIn = builtInMap.get(s.id);
            if (builtIn) {
              return {
                ...s,
                body: s.body || builtIn.body,
                description: s.description || builtIn.description,
                tags: s.tags.length > 0 ? s.tags : builtIn.tags,
              };
            }
            return s;
          });

          set({
            skills: [...enrichedApiSkills, ...missingBuiltIns],
            loading: false,
            lastFetched: Date.now(),
          });
        } catch (err) {
          // Backend unavailable — keep localStorage cache, clear loading
          set({
            loading: false,
            error: err instanceof Error ? err.message : 'Failed to fetch skills',
          });
        }
      },

      setSkills: (skills) => set({ skills }),

      // -------------------------------------------------------------------
      // toggleSkill — optimistic update + API sync
      // -------------------------------------------------------------------
      toggleSkill: (id) => {
        const skill = get().skills.find((s) => s.id === id);
        if (!skill) return;

        const prevEnabled = skill.enabled;
        const newEnabled = !prevEnabled;

        // Optimistic update (functional set to avoid TOCTOU)
        set((state) => ({
          skills: state.skills.map((s) =>
            s.id === id ? { ...s, enabled: newEnabled, updatedAt: new Date().toISOString() } : s,
          ),
        }));

        // Fire-and-forget API sync
        apiFetch<SkillApiResponse>(`/skills/${encodeURIComponent(id)}`, {
          baseUrl: getFileApiBase(),
          method: 'PUT',
          body: JSON.stringify({ enabled: newEnabled }),
        }).catch(() => {
          // FIX: Revert only the specific skill's enabled state, not the full
          // array snapshot. Reverting the full snapshot overwrites concurrent
          // edits to other skills.
          set((state) => ({
            skills: state.skills.map((s) =>
              s.id === id ? { ...s, enabled: prevEnabled } : s,
            ),
          }));
        });
      },

      // -------------------------------------------------------------------
      // createSkill — create via API, fallback to local-only
      // -------------------------------------------------------------------
      createSkill: (data) => {
        const tempId = 'temp_' + crypto.randomUUID();
        const now = new Date().toISOString();
        const optimistic: Skill = {
          id: tempId,
          name: data.name,
          description: data.description,
          body: data.body,
          enabled: true,
          builtIn: false,
          tags: data.tags ?? [],
          createdAt: now,
          updatedAt: now,
        };

        // Optimistic add
        set((state) => ({ skills: [...state.skills, optimistic] }));

        // API create — replace temp ID with server ID on success
        apiFetch<SkillApiResponse>('/skills', {
          baseUrl: getFileApiBase(),
          method: 'POST',
          body: JSON.stringify({
            name: data.name,
            description: data.description,
            body: data.body,
            tags: data.tags ?? [],
          }),
        })
          .then((resp) => {
            const created = apiToSkill(resp);
            set((state) => ({
              skills: state.skills.map((s) => (s.id === tempId ? created : s)),
            }));
          })
          .catch(() => {
            // API failed — keep the local skill with temp ID so user doesn't lose work
          });
      },

      // -------------------------------------------------------------------
      // deleteSkill — optimistic delete + API sync
      // -------------------------------------------------------------------
      deleteSkill: (id) => {
        const skill = get().skills.find((s) => s.id === id);
        if (!skill || skill.builtIn) return;

        // FIX: Capture the specific skill for per-item revert instead of the
        // full array snapshot (which overwrites concurrent changes to other skills)
        const deletedSkill = { ...skill };

        // Optimistic remove (functional set)
        set((state) => ({
          skills: state.skills.filter((s) => s.id !== id),
        }));

        // API delete (skip for temp IDs that never reached the server)
        if (!id.startsWith('temp_')) {
          apiFetch<void>(`/skills/${encodeURIComponent(id)}`, {
            baseUrl: getFileApiBase(),
            method: 'DELETE',
          }).catch(() => {
            // Revert: re-insert the specific skill instead of replacing
            // the entire array
            set((state) => ({
              skills: [...state.skills, deletedSkill],
            }));
          });
        }
      },

      // -------------------------------------------------------------------
      // updateSkill — optimistic update + API sync
      // -------------------------------------------------------------------
      updateSkill: (id, data) => {
        // Snapshot the specific skill for revert (avoids overwriting concurrent edits)
        const prevSkill = get().skills.find((s) => s.id === id);

        // Optimistic update
        set((state) => ({
          skills: state.skills.map((s) =>
            s.id === id ? { ...s, ...data, updatedAt: new Date().toISOString() } : s,
          ),
        }));

        // API update
        if (!id.startsWith('temp_')) {
          apiFetch<SkillApiResponse>(`/skills/${encodeURIComponent(id)}`, {
            baseUrl: getFileApiBase(),
            method: 'PUT',
            body: JSON.stringify(data),
          }).catch(() => {
            // Revert only this skill on failure, preserving other concurrent changes
            if (prevSkill) {
              set((state) => ({
                skills: state.skills.map((s) => (s.id === id ? prevSkill : s)),
              }));
            }
          });
        }
      },

      setSearch: (query) => set({ searchQuery: query }),
      setTab: (tab) => set({ activeTab: tab }),
      setExpandedSkillId: (id) => set({ expandedSkillId: id }),
      setSelectedSkillId: (id) => set({ selectedSkillId: id }),
      setViewMode: (mode) => set({ viewMode: mode }),

      reset: () => set(initialState),
    }),
    {
      name: 'rigrun:skills',
      partialize: (state) => ({
        skills: state.skills,
        activeTab: state.activeTab,
      }),
    },
  ),
);

// Self-register for global store reset
registerStoreReset('skills', () => useSkillsStore.getState().reset());
