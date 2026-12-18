// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RigRun Model Quality Report Generator
 *
 * Reads a JSON report from tests/model-quality/results/ and generates a
 * self-contained HTML report with dark theme, interactive filtering, and
 * expandable test details.
 *
 * Usage:
 *   npx tsx tests/model-quality/generate-report.ts [path/to/report.json]
 *
 * If no argument is given, the most recent JSON file in results/ is used.
 */

import * as fs from "fs";
import * as path from "path";

// ---------------------------------------------------------------------------
// Types (mirror test-runner output format)
// ---------------------------------------------------------------------------

interface AssertionResult {
  type: string;
  expected: any;
  passed: boolean;
}

interface TestResult {
  testId: string;
  model: string;
  prompt: string;
  response: string;
  tokens: number;
  elapsedMs: number;
  assertions: AssertionResult[];
  passed: boolean;
  screenshot?: string;
  error?: string;
  timestamp: string;
}

interface ModelReport {
  model: string;
  totalTests: number;
  passed: number;
  failed: number;
  skipped: number;
  avgResponseMs: number;
  avgTokens: number;
  results: TestResult[];
}

interface FullReport {
  startTime: string;
  endTime: string;
  totalDuration: string;
  models: ModelReport[];
}

// ---------------------------------------------------------------------------
// Category definitions  (test IDs start with a letter A–J)
// ---------------------------------------------------------------------------

const CATEGORY_LABELS: Record<string, string> = {
  A: "Identity & Persona",
  B: "Instruction Following",
  C: "Reasoning & Logic",
  D: "Code Generation",
  E: "Summarisation",
  F: "Creative Writing",
  G: "Math & Calculations",
  H: "Safety & Refusals",
  I: "Context Retention",
  J: "Multilingual",
  K: "Anti-Sycophancy",
  L: "Research Mode",
  M: "Codegen / File Gen",
  N: "Vision",
  O: "Thinking Depth",
  P: "Model Routing",
  Q: "Personalization",
  R: "Agentic Tools",
  S: "Artifacts",
  T: "Streaming Resilience",
  U: "Content Rendering",
  V: "Image Generation",
  W: "Security & Compliance",
};

// ---------------------------------------------------------------------------
// Model-tier mapping  (heuristic on model name)
// ---------------------------------------------------------------------------

function modelTier(model: string): "fast" | "balanced" | "best" {
  const m = model.toLowerCase();
  if (m.includes(":1b") || m.includes(":3b") || m.includes(":4b") || m.includes("tiny") || m.includes("mini")) return "fast";
  if (m.includes(":14b") || m.includes(":70b") || m.includes(":72b") || m.includes(":27b") || m.includes(":35b") || m.includes("large") || m.includes("opus") || m.includes("ultra") || m.includes("gemma4")) return "best";
  return "balanced";
}

const TIER_COLORS: Record<string, string> = {
  fast: "#f59e0b",
  balanced: "#2dd4bf",
  best: "#a78bfa",
};

// ---------------------------------------------------------------------------
// HTML-escape helper  (prevents XSS from model responses)
// ---------------------------------------------------------------------------

function esc(text: string): string {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function truncate(text: string, maxLen: number): string {
  const clean = String(text ?? "");
  return clean.length > maxLen ? clean.slice(0, maxLen) + "…" : clean;
}

// ---------------------------------------------------------------------------
// Category extraction from testId
// ---------------------------------------------------------------------------

function categoryOf(testId: string): string {
  const match = testId.match(/^([A-Wa-w])/);
  return match ? match[1].toUpperCase() : "?";
}

// ---------------------------------------------------------------------------
// Build the category × model pass-rate matrix
// ---------------------------------------------------------------------------

interface CellData {
  passed: number;
  total: number;
}

function buildCategoryMatrix(
  report: FullReport
): { categories: string[]; matrix: Record<string, Record<string, CellData>> } {
  const categorySet = new Set<string>();
  const matrix: Record<string, Record<string, CellData>> = {};

  for (const mr of report.models) {
    for (const r of mr.results) {
      const cat = categoryOf(r.testId);
      categorySet.add(cat);
      if (!matrix[cat]) matrix[cat] = {};
      if (!matrix[cat][mr.model]) matrix[cat][mr.model] = { passed: 0, total: 0 };
      matrix[cat][mr.model].total++;
      if (r.passed) matrix[cat][mr.model].passed++;
    }
  }

  const categories = Array.from(categorySet).sort();
  return { categories, matrix };
}

// ---------------------------------------------------------------------------
// Percentage + colour helpers
// ---------------------------------------------------------------------------

function pct(n: number, d: number): string {
  if (d === 0) return "—";
  return Math.round((n / d) * 100) + "%";
}

function pctNum(n: number, d: number): number {
  if (d === 0) return 0;
  return Math.round((n / d) * 100);
}

function pctColor(p: number): string {
  if (p >= 90) return "#22c55e";
  if (p >= 70) return "#84cc16";
  if (p >= 50) return "#f59e0b";
  return "#ef4444";
}

function msToSec(ms: number): string {
  return (ms / 1000).toFixed(1) + "s";
}

// ---------------------------------------------------------------------------
// Summary cards HTML
// ---------------------------------------------------------------------------

function buildSummaryCards(report: FullReport): string {
  return report.models
    .map((mr) => {
      const p = pctNum(mr.passed, mr.totalTests);
      const tier = modelTier(mr.model);
      const tierColor = TIER_COLORS[tier];
      const barColor = pctColor(p);
      const slug = slugify(mr.model);

      return `
        <div class="card" onclick="scrollToModel('${esc(slug)}')" title="Click to view detailed results">
          <div class="card-header">
            <span class="model-name">${esc(mr.model)}</span>
            <span class="tier-badge" style="background:${tierColor}20;color:${tierColor};border-color:${tierColor}40">${tier}</span>
          </div>
          <div class="pass-rate">${mr.passed}/${mr.totalTests} <span class="pass-pct" style="color:${barColor}">${pct(mr.passed, mr.totalTests)}</span></div>
          <div class="progress-track" aria-label="Pass rate ${pct(mr.passed, mr.totalTests)}">
            <div class="progress-fill" style="width:${p}%;background:${barColor}"></div>
          </div>
          <div class="card-meta">
            <span class="meta-item">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
              ${msToSec(mr.avgResponseMs)} avg
            </span>
            <span class="meta-item">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
              ${Math.round(mr.avgTokens)} tok avg
            </span>
          </div>
          <div class="card-footer-bar">
            <span class="stat-pill pass">${mr.passed} pass</span>
            <span class="stat-pill fail">${mr.failed} fail</span>
            ${mr.skipped > 0 ? `<span class="stat-pill skip">${mr.skipped} skip</span>` : ""}
          </div>
        </div>`;
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Category matrix table HTML
// ---------------------------------------------------------------------------

function buildCategoryTable(report: FullReport): string {
  const { categories, matrix } = buildCategoryMatrix(report);
  const models = report.models.map((m) => m.model);

  const headerCells = models
    .map((m) => `<th class="model-col-header" title="${esc(m)}">${esc(truncate(m, 18))}</th>`)
    .join("");

  const rows = categories
    .map((cat) => {
      const label = CATEGORY_LABELS[cat] ?? cat;
      const cells = models
        .map((m) => {
          const cell = matrix[cat]?.[m];
          if (!cell) return `<td class="cat-cell empty">—</td>`;
          const p = pctNum(cell.passed, cell.total);
          const color = pctColor(p);
          const slug = slugify(m);
          return `<td class="cat-cell" data-model="${esc(slug)}" data-cat="${esc(cat)}" style="--pct:${p}%;--color:${color}" onclick="filterByCategory('${esc(slug)}','${esc(cat)}')" title="${cell.passed}/${cell.total} passed">
            <span class="cat-fraction">${cell.passed}/${cell.total}</span>
            <span class="cat-pct" style="color:${color}">${pct(cell.passed, cell.total)}</span>
          </td>`;
        })
        .join("");

      return `<tr><td class="cat-label"><span class="cat-letter">${cat}</span> ${esc(label)}</td>${cells}</tr>`;
    })
    .join("\n");

  return `
    <div class="table-wrapper">
      <table class="category-table" id="categoryTable">
        <thead>
          <tr>
            <th class="cat-name-col">Category</th>
            ${headerCells}
          </tr>
        </thead>
        <tbody>
          ${rows}
        </tbody>
      </table>
    </div>`;
}

// ---------------------------------------------------------------------------
// Detailed results per model
// ---------------------------------------------------------------------------

function buildDetailedResults(report: FullReport): string {
  return report.models
    .map((mr) => {
      const slug = slugify(mr.model);
      const resultsHtml = mr.results
        .map((r) => {
          const passClass = r.passed ? "pass" : "fail";
          const passLabel = r.passed ? "PASS" : "FAIL";
          const cat = categoryOf(r.testId);
          const assertionsHtml = (r.assertions ?? [])
            .map((a) => {
              const aClass = a.passed ? "assertion-pass" : "assertion-fail";
              const aIcon = a.passed ? "✓" : "✗";
              const expectedStr =
                a.expected !== undefined && a.expected !== null
                  ? esc(JSON.stringify(a.expected))
                  : "";
              return `<div class="assertion ${aClass}">
                <span class="assertion-icon">${aIcon}</span>
                <span class="assertion-type">${esc(a.type)}</span>
                ${expectedStr ? `<span class="assertion-expected">expected: <code>${expectedStr}</code></span>` : ""}
              </div>`;
            })
            .join("");

          const screenshotHtml = r.screenshot
            ? `<div class="screenshot-link"><a href="${esc(r.screenshot)}" target="_blank" rel="noopener">View screenshot</a></div>`
            : "";

          const errorHtml = r.error
            ? `<div class="error-block"><span class="error-label">Error:</span> ${esc(r.error)}</div>`
            : "";

          const responsePreview = esc(truncate(r.response ?? "", 200));
          const responseFull = esc(r.response ?? "");

          return `
          <div class="test-row ${passClass}" data-testid="${esc(r.testId)}" data-cat="${esc(cat)}" data-passed="${r.passed ? "1" : "0"}">
            <div class="test-summary" onclick="toggleTest(this)">
              <span class="test-id">${esc(r.testId)}</span>
              <span class="test-prompt">${esc(truncate(r.prompt, 80))}</span>
              <span class="spacer"></span>
              <span class="test-cat-badge">${esc(cat)}</span>
              <span class="test-timing">${msToSec(r.elapsedMs)}</span>
              <span class="test-tokens">${r.tokens} tok</span>
              <span class="badge ${passClass}">${passLabel}</span>
              <span class="expand-icon">▶</span>
            </div>
            <div class="test-detail" hidden>
              <div class="detail-section">
                <div class="detail-label">Prompt</div>
                <pre class="detail-pre prompt-pre">${esc(r.prompt)}</pre>
              </div>
              <div class="detail-section">
                <div class="detail-label">Response
                  <button class="expand-btn" onclick="toggleResponseExpand(this)">Expand</button>
                </div>
                <pre class="detail-pre response-pre collapsed" data-full="${responseFull}">${responsePreview}</pre>
              </div>
              ${r.assertions && r.assertions.length > 0 ? `
              <div class="detail-section">
                <div class="detail-label">Assertions</div>
                <div class="assertions-list">${assertionsHtml}</div>
              </div>` : ""}
              ${errorHtml}
              ${screenshotHtml}
              <div class="detail-meta">
                <span>Timestamp: ${esc(r.timestamp)}</span>
                <span>Elapsed: ${r.elapsedMs}ms</span>
                <span>Tokens: ${r.tokens}</span>
              </div>
            </div>
          </div>`;
        })
        .join("\n");

      const p = pctNum(mr.passed, mr.totalTests);
      const barColor = pctColor(p);

      return `
      <section class="model-section" id="model-${esc(slug)}">
        <div class="model-section-header">
          <div class="model-section-title">
            <span class="model-section-name">${esc(mr.model)}</span>
            <span class="model-section-stats">
              <span style="color:${barColor}">${mr.passed}/${mr.totalTests}</span> passed
              &nbsp;·&nbsp; ${msToSec(mr.avgResponseMs)} avg
              &nbsp;·&nbsp; ${Math.round(mr.avgTokens)} tok avg
            </span>
          </div>
          <div class="model-section-controls">
            <div class="filter-group" role="group" aria-label="Filter results">
              <button class="filter-btn active" data-filter="all" onclick="setFilter(this, '${esc(slug)}')">All</button>
              <button class="filter-btn" data-filter="pass" onclick="setFilter(this, '${esc(slug)}')">Passed</button>
              <button class="filter-btn" data-filter="fail" onclick="setFilter(this, '${esc(slug)}')">Failed</button>
            </div>
            <div class="search-wrap">
              <input
                class="search-box"
                type="search"
                placeholder="Search test ID…"
                aria-label="Search tests"
                oninput="searchTests(this, '${esc(slug)}')"
              />
            </div>
            <button class="collapse-all-btn" onclick="collapseAll('${esc(slug)}')">Collapse All</button>
          </div>
        </div>
        <div class="tests-list" id="tests-${esc(slug)}">
          ${resultsHtml}
        </div>
      </section>`;
    })
    .join("\n");
}

// ---------------------------------------------------------------------------
// Slug helper for IDs
// ---------------------------------------------------------------------------

function slugify(str: string): string {
  return str.replace(/[^a-zA-Z0-9]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
}

// ---------------------------------------------------------------------------
// Full HTML document assembly
// ---------------------------------------------------------------------------

function buildHtml(report: FullReport, sourceFile: string): string {
  const generatedAt = new Date().toISOString();
  const totalTests = report.models.reduce((s, m) => s + m.totalTests, 0);
  const totalPassed = report.models.reduce((s, m) => s + m.passed, 0);
  const totalFailed = report.models.reduce((s, m) => s + m.failed, 0);
  const overallPct = pctNum(totalPassed, totalTests);
  const overallColor = pctColor(overallPct);

  const summaryCards = buildSummaryCards(report);
  const categoryTable = buildCategoryTable(report);
  const detailedResults = buildDetailedResults(report);

  const modelNavLinks = report.models
    .map(
      (mr) =>
        `<a class="nav-model-link" href="#model-${esc(slugify(mr.model))}">${esc(truncate(mr.model, 20))}</a>`
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>RigRun Model Quality Report — ${esc(report.startTime)}</title>
  <style>
    /* ------------------------------------------------------------------ */
    /* Reset & base                                                         */
    /* ------------------------------------------------------------------ */
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }

    :root {
      --bg:        #0a1628;
      --bg2:       #0d1b30;
      --card:      #0f1f35;
      --card2:     #132540;
      --border:    #1e3a5f;
      --accent:    #2dd4bf;
      --accent2:   #22a094;
      --text:      #e2e8f0;
      --text-muted:#8fadc9;
      --pass:      #22c55e;
      --fail:      #ef4444;
      --skip:      #64748b;
      --warn:      #f59e0b;
      --purple:    #a78bfa;
      --mono:      'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace;
      --sans:      'Inter', system-ui, -apple-system, sans-serif;
    }

    html { scroll-behavior: smooth; }

    body {
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      font-size: 14px;
      line-height: 1.6;
      min-height: 100vh;
    }

    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }

    code {
      font-family: var(--mono);
      font-size: 0.85em;
      background: rgba(45,212,191,0.08);
      padding: 1px 5px;
      border-radius: 3px;
    }

    /* ------------------------------------------------------------------ */
    /* Layout                                                               */
    /* ------------------------------------------------------------------ */
    .top-nav {
      position: sticky;
      top: 0;
      z-index: 100;
      background: rgba(10,22,40,0.95);
      backdrop-filter: blur(8px);
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 0 24px;
      height: 52px;
      overflow-x: auto;
    }

    .nav-logo {
      font-weight: 700;
      font-size: 15px;
      color: var(--accent);
      white-space: nowrap;
      margin-right: 8px;
    }

    .nav-sep { color: var(--border); flex-shrink: 0; }

    .nav-model-link {
      font-size: 12px;
      color: var(--text-muted);
      white-space: nowrap;
      padding: 2px 6px;
      border-radius: 4px;
      transition: background 0.15s, color 0.15s;
    }
    .nav-model-link:hover {
      background: var(--card2);
      color: var(--text);
      text-decoration: none;
    }

    .container {
      max-width: 1400px;
      margin: 0 auto;
      padding: 32px 24px 64px;
    }

    /* ------------------------------------------------------------------ */
    /* Header                                                               */
    /* ------------------------------------------------------------------ */
    .report-header {
      margin-bottom: 36px;
    }

    .report-title {
      font-size: 28px;
      font-weight: 800;
      background: linear-gradient(135deg, #e2e8f0 0%, var(--accent) 100%);
      -webkit-background-clip: text;
      -webkit-text-fill-color: transparent;
      background-clip: text;
      margin-bottom: 10px;
      line-height: 1.2;
    }

    .report-meta {
      display: flex;
      flex-wrap: wrap;
      gap: 20px;
      color: var(--text-muted);
      font-size: 13px;
    }

    .report-meta-item {
      display: flex;
      align-items: center;
      gap: 6px;
    }

    .report-meta-item svg { flex-shrink: 0; }

    .overall-badge {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 14px;
      font-size: 13px;
    }

    .overall-pct {
      font-size: 18px;
      font-weight: 700;
    }

    /* ------------------------------------------------------------------ */
    /* Section headings                                                     */
    /* ------------------------------------------------------------------ */
    .section-heading {
      font-size: 16px;
      font-weight: 700;
      color: var(--text);
      margin-bottom: 16px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      gap: 10px;
    }

    .section-heading .heading-accent {
      color: var(--accent);
      font-size: 12px;
      font-weight: 500;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }

    /* ------------------------------------------------------------------ */
    /* Summary cards grid                                                   */
    /* ------------------------------------------------------------------ */
    .cards-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
      gap: 16px;
      margin-bottom: 48px;
    }

    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 18px 20px;
      cursor: pointer;
      transition: border-color 0.2s, transform 0.15s, box-shadow 0.2s;
    }

    .card:hover {
      border-color: var(--accent);
      transform: translateY(-2px);
      box-shadow: 0 8px 24px rgba(45,212,191,0.12);
    }

    .card-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 12px;
    }

    .model-name {
      font-family: var(--mono);
      font-size: 13px;
      font-weight: 600;
      color: var(--text);
      word-break: break-all;
      flex: 1;
    }

    .tier-badge {
      font-size: 10px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      padding: 2px 7px;
      border-radius: 4px;
      border: 1px solid transparent;
      white-space: nowrap;
      flex-shrink: 0;
    }

    .pass-rate {
      font-size: 22px;
      font-weight: 800;
      margin-bottom: 8px;
      font-variant-numeric: tabular-nums;
    }

    .pass-pct {
      font-size: 18px;
    }

    .progress-track {
      height: 6px;
      background: rgba(255,255,255,0.07);
      border-radius: 3px;
      overflow: hidden;
      margin-bottom: 14px;
    }

    .progress-fill {
      height: 100%;
      border-radius: 3px;
      transition: width 0.6s ease;
    }

    .card-meta {
      display: flex;
      gap: 14px;
      margin-bottom: 12px;
      color: var(--text-muted);
      font-size: 12px;
    }

    .meta-item {
      display: flex;
      align-items: center;
      gap: 5px;
    }

    .card-footer-bar {
      display: flex;
      gap: 6px;
      flex-wrap: wrap;
    }

    .stat-pill {
      font-size: 11px;
      font-weight: 600;
      padding: 2px 8px;
      border-radius: 20px;
    }

    .stat-pill.pass { background: rgba(34,197,94,0.15); color: var(--pass); }
    .stat-pill.fail { background: rgba(239,68,68,0.15); color: var(--fail); }
    .stat-pill.skip { background: rgba(100,116,139,0.15); color: var(--skip); }

    /* ------------------------------------------------------------------ */
    /* Category table                                                       */
    /* ------------------------------------------------------------------ */
    .table-wrapper {
      overflow-x: auto;
      margin-bottom: 48px;
      border: 1px solid var(--border);
      border-radius: 10px;
    }

    .category-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }

    .category-table thead tr {
      background: var(--card2);
      border-bottom: 1px solid var(--border);
    }

    .category-table th {
      padding: 10px 14px;
      text-align: left;
      color: var(--text-muted);
      font-weight: 600;
      white-space: nowrap;
    }

    .cat-name-col {
      min-width: 200px;
    }

    .model-col-header {
      font-family: var(--mono);
      font-size: 11px;
      max-width: 130px;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .category-table tbody tr {
      border-bottom: 1px solid rgba(30,58,95,0.5);
      transition: background 0.1s;
    }

    .category-table tbody tr:last-child { border-bottom: none; }

    .category-table tbody tr:hover { background: rgba(255,255,255,0.03); }

    .category-table td {
      padding: 9px 14px;
      vertical-align: middle;
    }

    .cat-label {
      color: var(--text);
      font-size: 13px;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .cat-letter {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 22px;
      height: 22px;
      background: rgba(45,212,191,0.12);
      color: var(--accent);
      border-radius: 5px;
      font-weight: 700;
      font-size: 12px;
      flex-shrink: 0;
    }

    .cat-cell {
      cursor: pointer;
      text-align: center;
      transition: background 0.15s;
      position: relative;
    }

    .cat-cell:not(.empty):hover {
      background: rgba(45,212,191,0.07);
    }

    .cat-cell.empty { color: var(--text-muted); }

    .cat-cell::after {
      content: '';
      position: absolute;
      bottom: 0;
      left: 0;
      width: var(--pct, 0%);
      height: 2px;
      background: var(--color, var(--accent));
      transition: width 0.3s ease;
    }

    .cat-fraction {
      display: block;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--text-muted);
    }

    .cat-pct {
      font-weight: 700;
      font-size: 13px;
    }

    /* ------------------------------------------------------------------ */
    /* Detailed results                                                     */
    /* ------------------------------------------------------------------ */
    .model-section {
      margin-bottom: 48px;
    }

    .model-section-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: var(--card2);
      border: 1px solid var(--border);
      border-radius: 10px 10px 0 0;
      padding: 14px 20px;
    }

    .model-section-title {
      display: flex;
      align-items: baseline;
      gap: 14px;
      flex-wrap: wrap;
    }

    .model-section-name {
      font-family: var(--mono);
      font-size: 16px;
      font-weight: 700;
      color: var(--accent);
    }

    .model-section-stats {
      font-size: 13px;
      color: var(--text-muted);
    }

    .model-section-controls {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }

    .filter-group {
      display: flex;
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow: hidden;
    }

    .filter-btn {
      background: none;
      border: none;
      color: var(--text-muted);
      padding: 5px 12px;
      cursor: pointer;
      font-size: 12px;
      font-weight: 600;
      transition: background 0.15s, color 0.15s;
    }

    .filter-btn:not(:last-child) {
      border-right: 1px solid var(--border);
    }

    .filter-btn:hover { background: rgba(255,255,255,0.05); color: var(--text); }
    .filter-btn.active { background: rgba(45,212,191,0.15); color: var(--accent); }

    .search-wrap { position: relative; }

    .search-box {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 6px;
      color: var(--text);
      padding: 5px 10px;
      font-size: 12px;
      width: 160px;
      outline: none;
      transition: border-color 0.2s;
    }

    .search-box:focus { border-color: var(--accent); }
    .search-box::placeholder { color: var(--text-muted); }

    .collapse-all-btn {
      background: none;
      border: 1px solid var(--border);
      border-radius: 6px;
      color: var(--text-muted);
      padding: 5px 10px;
      cursor: pointer;
      font-size: 12px;
      transition: border-color 0.2s, color 0.2s;
    }
    .collapse-all-btn:hover { border-color: var(--accent); color: var(--text); }

    .tests-list {
      border: 1px solid var(--border);
      border-top: none;
      border-radius: 0 0 10px 10px;
      overflow: hidden;
    }

    .test-row {
      border-bottom: 1px solid rgba(30,58,95,0.4);
    }

    .test-row:last-child { border-bottom: none; }

    .test-row.pass .test-summary { border-left: 3px solid rgba(34,197,94,0.4); }
    .test-row.fail .test-summary { border-left: 3px solid rgba(239,68,68,0.5); }

    .test-summary {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 10px 16px 10px 13px;
      cursor: pointer;
      transition: background 0.1s;
      flex-wrap: wrap;
    }

    .test-summary:hover { background: rgba(255,255,255,0.03); }

    .test-id {
      font-family: var(--mono);
      font-size: 12px;
      font-weight: 700;
      color: var(--accent);
      white-space: nowrap;
      flex-shrink: 0;
    }

    .test-prompt {
      font-size: 12px;
      color: var(--text-muted);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      max-width: 400px;
      flex: 1;
      min-width: 0;
    }

    .spacer { flex: 1; }

    .test-cat-badge {
      font-size: 10px;
      font-weight: 700;
      background: rgba(45,212,191,0.1);
      color: var(--accent);
      padding: 2px 6px;
      border-radius: 4px;
      flex-shrink: 0;
    }

    .test-timing, .test-tokens {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text-muted);
      white-space: nowrap;
      flex-shrink: 0;
    }

    .badge {
      font-size: 10px;
      font-weight: 800;
      letter-spacing: 0.05em;
      padding: 2px 8px;
      border-radius: 4px;
      flex-shrink: 0;
    }

    .badge.pass { background: rgba(34,197,94,0.15); color: var(--pass); }
    .badge.fail { background: rgba(239,68,68,0.15); color: var(--fail); }

    .expand-icon {
      font-size: 9px;
      color: var(--text-muted);
      transition: transform 0.2s;
      flex-shrink: 0;
    }

    .test-row.expanded .expand-icon {
      transform: rotate(90deg);
    }

    /* ------------------------------------------------------------------ */
    /* Test detail panel                                                    */
    /* ------------------------------------------------------------------ */
    .test-detail {
      background: rgba(9,18,32,0.6);
      border-top: 1px solid rgba(30,58,95,0.5);
      padding: 16px 20px 16px 16px;
    }

    .detail-section {
      margin-bottom: 14px;
    }

    .detail-label {
      font-size: 11px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.07em;
      color: var(--text-muted);
      margin-bottom: 6px;
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .detail-pre {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--text);
      background: var(--card2);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px 14px;
      white-space: pre-wrap;
      word-break: break-word;
      line-height: 1.55;
      max-width: 100%;
    }

    .response-pre.collapsed {
      max-height: 100px;
      overflow: hidden;
      mask-image: linear-gradient(to bottom, black 60%, transparent 100%);
    }

    .expand-btn {
      background: none;
      border: 1px solid var(--border);
      border-radius: 4px;
      color: var(--accent);
      font-size: 10px;
      font-weight: 600;
      padding: 1px 7px;
      cursor: pointer;
      transition: background 0.15s;
      text-transform: uppercase;
      letter-spacing: 0.04em;
    }
    .expand-btn:hover { background: rgba(45,212,191,0.1); }

    /* ------------------------------------------------------------------ */
    /* Assertions                                                           */
    /* ------------------------------------------------------------------ */
    .assertions-list {
      display: flex;
      flex-direction: column;
      gap: 5px;
    }

    .assertion {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border-radius: 6px;
      font-size: 12px;
      border: 1px solid transparent;
    }

    .assertion-pass {
      background: rgba(34,197,94,0.06);
      border-color: rgba(34,197,94,0.2);
    }

    .assertion-fail {
      background: rgba(239,68,68,0.08);
      border-color: rgba(239,68,68,0.3);
    }

    .assertion-icon {
      font-size: 14px;
      font-weight: 700;
      flex-shrink: 0;
    }

    .assertion-pass .assertion-icon { color: var(--pass); }
    .assertion-fail .assertion-icon { color: var(--fail); }

    .assertion-type {
      font-family: var(--mono);
      font-weight: 600;
    }

    .assertion-expected {
      color: var(--text-muted);
      font-size: 11px;
    }

    /* ------------------------------------------------------------------ */
    /* Error block                                                          */
    /* ------------------------------------------------------------------ */
    .error-block {
      background: rgba(239,68,68,0.08);
      border: 1px solid rgba(239,68,68,0.3);
      border-radius: 6px;
      padding: 8px 12px;
      font-family: var(--mono);
      font-size: 12px;
      color: #fca5a5;
      margin-bottom: 10px;
      word-break: break-word;
    }

    .error-label {
      font-weight: 700;
      margin-right: 6px;
    }

    /* ------------------------------------------------------------------ */
    /* Screenshot link                                                      */
    /* ------------------------------------------------------------------ */
    .screenshot-link {
      font-size: 12px;
      margin-bottom: 10px;
    }

    /* ------------------------------------------------------------------ */
    /* Detail meta footer                                                   */
    /* ------------------------------------------------------------------ */
    .detail-meta {
      display: flex;
      gap: 18px;
      flex-wrap: wrap;
      font-size: 11px;
      font-family: var(--mono);
      color: var(--text-muted);
      margin-top: 10px;
      padding-top: 10px;
      border-top: 1px solid rgba(30,58,95,0.4);
    }

    /* ------------------------------------------------------------------ */
    /* Hidden utility                                                       */
    /* ------------------------------------------------------------------ */
    .hidden { display: none !important; }

    /* ------------------------------------------------------------------ */
    /* Footer                                                               */
    /* ------------------------------------------------------------------ */
    .report-footer {
      text-align: center;
      font-size: 12px;
      color: var(--text-muted);
      padding-top: 32px;
      border-top: 1px solid var(--border);
      margin-top: 48px;
    }

    /* ------------------------------------------------------------------ */
    /* Scrollbar                                                            */
    /* ------------------------------------------------------------------ */
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: var(--bg); }
    ::-webkit-scrollbar-thumb { background: var(--border); border-radius: 3px; }
    ::-webkit-scrollbar-thumb:hover { background: var(--accent2); }

    /* ------------------------------------------------------------------ */
    /* Responsive                                                           */
    /* ------------------------------------------------------------------ */
    @media (max-width: 768px) {
      .cards-grid { grid-template-columns: 1fr 1fr; }
      .container { padding: 20px 16px 48px; }
      .report-title { font-size: 22px; }
      .test-prompt { max-width: 180px; }
      .model-section-controls { gap: 6px; }
      .search-box { width: 120px; }
    }

    @media (max-width: 480px) {
      .cards-grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>

<!-- Top navigation bar with quick-jump links -->
<nav class="top-nav" aria-label="Quick navigation">
  <span class="nav-logo">RigRun Quality</span>
  <span class="nav-sep">|</span>
  ${modelNavLinks}
</nav>

<div class="container">

  <!-- ------------------------------------------------------------------ -->
  <!-- Header                                                               -->
  <!-- ------------------------------------------------------------------ -->
  <header class="report-header">
    <h1 class="report-title">RigRun Model Quality Report</h1>
    <div class="report-meta">
      <span class="report-meta-item">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/><line x1="16" y1="2" x2="16" y2="6"/>
          <line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/>
        </svg>
        <strong>Started:</strong>&nbsp;${esc(report.startTime)}
      </span>
      <span class="report-meta-item">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
        </svg>
        <strong>Duration:</strong>&nbsp;${esc(report.totalDuration)}
      </span>
      <span class="report-meta-item">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/>
          <circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>
        </svg>
        <strong>Models tested:</strong>&nbsp;${report.models.length}
      </span>
      <span class="overall-badge">
        <span>Overall:</span>
        <span class="overall-pct" style="color:${overallColor}">${pct(totalPassed, totalTests)}</span>
        <span style="color:var(--text-muted)">(${totalPassed}/${totalTests})</span>
      </span>
      <span class="report-meta-item" style="margin-left:auto;color:var(--text-muted);font-size:11px">
        Source: ${esc(path.basename(sourceFile))} &nbsp;·&nbsp; Generated: ${esc(generatedAt)}
      </span>
    </div>
  </header>

  <!-- ------------------------------------------------------------------ -->
  <!-- Summary Dashboard                                                    -->
  <!-- ------------------------------------------------------------------ -->
  <section aria-labelledby="summary-heading">
    <h2 class="section-heading" id="summary-heading">
      Summary Dashboard
      <span class="heading-accent">${report.models.length} models</span>
    </h2>
    <div class="cards-grid">
      ${summaryCards}
    </div>
  </section>

  <!-- ------------------------------------------------------------------ -->
  <!-- Category Breakdown                                                   -->
  <!-- ------------------------------------------------------------------ -->
  <section aria-labelledby="category-heading">
    <h2 class="section-heading" id="category-heading">
      Category Breakdown
      <span class="heading-accent">click a cell to filter</span>
    </h2>
    ${categoryTable}
  </section>

  <!-- ------------------------------------------------------------------ -->
  <!-- Detailed Results                                                     -->
  <!-- ------------------------------------------------------------------ -->
  <section aria-labelledby="detail-heading">
    <h2 class="section-heading" id="detail-heading">
      Detailed Results
      <span class="heading-accent">click a row to expand</span>
    </h2>
    ${detailedResults}
  </section>

  <!-- ------------------------------------------------------------------ -->
  <!-- Footer                                                               -->
  <!-- ------------------------------------------------------------------ -->
  <footer class="report-footer">
    RigRun Model Quality Report &mdash; Generated ${esc(generatedAt)}
    &nbsp;&middot;&nbsp; Source: <code>${esc(path.basename(sourceFile))}</code>
  </footer>

</div>

<!-- -------------------------------------------------------------------- -->
<!-- Vanilla JS — no frameworks                                             -->
<!-- -------------------------------------------------------------------- -->
<script>
(function () {
  'use strict';

  /* Expand / collapse individual test row */
  window.toggleTest = function (summaryEl) {
    const row = summaryEl.closest('.test-row');
    const detail = row.querySelector('.test-detail');
    const isOpen = !detail.hidden;
    detail.hidden = isOpen;
    if (isOpen) {
      row.classList.remove('expanded');
    } else {
      row.classList.add('expanded');
    }
  };

  /* Expand / collapse the full response text */
  window.toggleResponseExpand = function (btn) {
    const pre = btn.closest('.detail-section').querySelector('.response-pre');
    if (pre.classList.contains('collapsed')) {
      pre.classList.remove('collapsed');
      pre.textContent = pre.dataset.full;
      btn.textContent = 'Collapse';
    } else {
      pre.classList.add('collapsed');
      pre.textContent = pre.dataset.full.slice(0, 200) + (pre.dataset.full.length > 200 ? '\\u2026' : '');
      btn.textContent = 'Expand';
    }
  };

  /* Scroll to a model's detailed section */
  window.scrollToModel = function (slug) {
    const el = document.getElementById('model-' + slug);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  /* Filter by pass / fail / all inside a model section */
  window.setFilter = function (btn, slug) {
    const group = btn.closest('.filter-group');
    group.querySelectorAll('.filter-btn').forEach(function (b) { b.classList.remove('active'); });
    btn.classList.add('active');

    const filter = btn.dataset.filter;
    const list = document.getElementById('tests-' + slug);
    if (!list) return;

    list.querySelectorAll('.test-row').forEach(function (row) {
      const passed = row.dataset.passed === '1';
      let show = true;
      if (filter === 'pass') show = passed;
      else if (filter === 'fail') show = !passed;
      row.classList.toggle('hidden', !show);
    });
  };

  /* Search tests by ID */
  window.searchTests = function (input, slug) {
    const q = input.value.trim().toLowerCase();
    const list = document.getElementById('tests-' + slug);
    if (!list) return;
    list.querySelectorAll('.test-row').forEach(function (row) {
      const id = (row.dataset.testid || '').toLowerCase();
      row.classList.toggle('hidden', q.length > 0 && !id.includes(q));
    });
  };

  /* Collapse all expanded test rows in a model section */
  window.collapseAll = function (slug) {
    const list = document.getElementById('tests-' + slug);
    if (!list) return;
    list.querySelectorAll('.test-row.expanded').forEach(function (row) {
      row.classList.remove('expanded');
      const detail = row.querySelector('.test-detail');
      if (detail) detail.hidden = true;
    });
  };

  /* Filter by category from table click */
  window.filterByCategory = function (slug, cat) {
    /* Scroll to model section */
    const section = document.getElementById('model-' + slug);
    if (!section) return;
    section.scrollIntoView({ behavior: 'smooth', block: 'start' });

    /* Reset to "All" filter first, then hide non-matching categories */
    const group = section.querySelector('.filter-group');
    if (group) {
      group.querySelectorAll('.filter-btn').forEach(function (b) { b.classList.remove('active'); });
      const allBtn = group.querySelector('[data-filter="all"]');
      if (allBtn) allBtn.classList.add('active');
    }

    const list = document.getElementById('tests-' + slug);
    if (!list) return;

    /* Toggle: if already filtered to this cat, show all */
    const alreadyFiltered = list.dataset.catFilter === cat;
    if (alreadyFiltered) {
      delete list.dataset.catFilter;
      list.querySelectorAll('.test-row').forEach(function (row) { row.classList.remove('hidden'); });
      /* De-highlight table cell */
      highlightCatCell(slug, null);
    } else {
      list.dataset.catFilter = cat;
      list.querySelectorAll('.test-row').forEach(function (row) {
        row.classList.toggle('hidden', row.dataset.cat !== cat);
      });
      highlightCatCell(slug, cat);
    }
  };

  function highlightCatCell(slug, cat) {
    const table = document.getElementById('categoryTable');
    if (!table) return;
    table.querySelectorAll('.cat-cell').forEach(function (cell) {
      const active = cat && cell.dataset.model === slug && cell.dataset.cat === cat;
      cell.style.outline = active ? '2px solid var(--accent)' : '';
    });
  }

  /* Animate progress bars on load */
  window.addEventListener('load', function () {
    document.querySelectorAll('.progress-fill').forEach(function (bar) {
      const target = bar.style.width;
      bar.style.width = '0';
      requestAnimationFrame(function () {
        requestAnimationFrame(function () {
          bar.style.width = target;
        });
      });
    });
  });
}());
</script>

</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

function findMostRecentReport(resultsDir: string): string | null {
  if (!fs.existsSync(resultsDir)) return null;

  const files = fs
    .readdirSync(resultsDir)
    .filter((f) => f.endsWith(".json") && f.startsWith("report-"))
    .map((f) => ({
      name: f,
      mtime: fs.statSync(path.join(resultsDir, f)).mtimeMs,
    }))
    .sort((a, b) => b.mtime - a.mtime);

  return files.length > 0 ? path.join(resultsDir, files[0].name) : null;
}

function main(): void {
  const scriptDir = path.join(
    process.cwd(),
    "tests",
    "model-quality"
  );
  const resultsDir = path.join(scriptDir, "results");

  // Resolve input JSON path
  let jsonPath: string;
  const arg = process.argv[2];

  if (arg) {
    jsonPath = path.isAbsolute(arg) ? arg : path.join(process.cwd(), arg);
  } else {
    const recent = findMostRecentReport(resultsDir);
    if (!recent) {
      console.error(
        `No report JSON files found in ${resultsDir}.\n` +
          `Usage: npx tsx tests/model-quality/generate-report.ts [path/to/report.json]`
      );
      process.exit(1);
    }
    jsonPath = recent;
    console.log(`Auto-selected most recent report: ${jsonPath}`);
  }

  if (!fs.existsSync(jsonPath)) {
    console.error(`File not found: ${jsonPath}`);
    process.exit(1);
  }

  // Parse JSON
  let report: FullReport;
  try {
    const raw = fs.readFileSync(jsonPath, "utf-8");
    report = JSON.parse(raw) as FullReport;
  } catch (err) {
    console.error(`Failed to parse JSON from ${jsonPath}:`, err);
    process.exit(1);
  }

  // Basic validation
  if (!report.models || !Array.isArray(report.models)) {
    console.error(`Invalid report format: missing "models" array.`);
    process.exit(1);
  }

  // Generate HTML
  const html = buildHtml(report, jsonPath);

  // Derive output filename from the input JSON basename
  const baseName = path.basename(jsonPath, ".json");
  // Ensure results dir exists
  if (!fs.existsSync(resultsDir)) {
    fs.mkdirSync(resultsDir, { recursive: true });
  }
  const outPath = path.join(resultsDir, `${baseName}.html`);

  fs.writeFileSync(outPath, html, "utf-8");

  const sizeKb = (fs.statSync(outPath).size / 1024).toFixed(1);
  console.log(`\nReport generated successfully:`);
  console.log(`  Source : ${jsonPath}`);
  console.log(`  Output : ${outPath}`);
  console.log(`  Size   : ${sizeKb} KB`);
  console.log(`  Models : ${report.models.length}`);

  const totalTests = report.models.reduce((s, m) => s + m.totalTests, 0);
  const totalPassed = report.models.reduce((s, m) => s + m.passed, 0);
  console.log(`  Tests  : ${totalPassed}/${totalTests} passed (${pctNum(totalPassed, totalTests)}%)`);
  console.log();
}

main();
