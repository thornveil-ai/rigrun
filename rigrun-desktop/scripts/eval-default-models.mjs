#!/usr/bin/env node
// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * L6 Default Model Evaluation Harness.
 *
 * Runs the five model-behaviour ACCEPT_IN_APP prompts through the packaged
 * `rigrun-server` binary (5 trials per prompt per model by default), isolating
 * `/api/tags` to `[<model>, "nomic-embed-text:latest"]` so each run reflects
 * what a single-model install at that hardware tier actually experiences.
 *
 * Usage:
 *   node scripts/eval-default-models.mjs \
 *     --ollama-url=http://127.0.0.1:11434 \
 *     --models=gemma4:e4b,gemma3:12b,gemma4:31b \
 *     --trials=5 \
 *     --out=eval-results.json
 */

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..');

function argVal(prefix, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`${prefix}=`));
  return hit ? hit.slice(prefix.length + 1) : fallback;
}

const OLLAMA_URL = new URL(argVal('--ollama-url', 'http://127.0.0.1:11434'));
const TRIALS = Number(argVal('--trials', '5'));
const OUT_PATH = argVal('--out', '');
const LABEL = argVal('--label', 'gpu');
const CPU_ONLY = LABEL === 'cpu' || process.argv.includes('--cpu-only');
const DEFAULT_BIN =
  process.platform === 'win32'
    ? path.join(DESKTOP_ROOT, 'release', 'win-unpacked', 'resources', 'backend', 'rigrun-server.exe')
    : path.join(DESKTOP_ROOT, 'resources', 'backend', 'rigrun-server');
const SERVER_BIN = argVal('--server-bin', DEFAULT_BIN);

const MODELS = argVal(
  '--models',
  'llama3.2:3b,gemma3:4b,qwen2.5:7b,qwen3:8b,gemma4:e4b,gemma4:12b,gemma3:12b,gemma4:31b',
)
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const TRUE_RIGRUN_SHA256 = 'f6e1a784bc89c69a3c35ccae237959b4ab6c9caf64cefbc8acc9b63b75ec602a';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function normalizeModelTag(t) {
  return String(t || '').trim().toLowerCase().replace(/:latest$/, '');
}

/**
 * Start a loopback proxy in front of Ollama so `GET /api/tags` exposes ONLY the
 * single model currently under evaluation (+ `nomic-embed-text:latest`).
 */
function startSingleModelOllamaProxy(state) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url?.startsWith('/api/tags')) {
        const upstreamReq = http.request(
          {
            hostname: OLLAMA_URL.hostname,
            port: Number(OLLAMA_URL.port || 80),
            path: req.url,
            method: 'GET',
            headers: req.headers,
          },
          (upRes) => {
            const chunks = [];
            upRes.on('data', (c) => chunks.push(c));
            upRes.on('end', () => {
              try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                const targetNorm = normalizeModelTag(state.activeModel);
                const filtered = (parsed.models || []).filter((m) => {
                  const n = normalizeModelTag(m.name);
                  return n === targetNorm || n === 'nomic-embed-text';
                });
                const body = Buffer.from(JSON.stringify({ models: filtered }), 'utf8');
                res.writeHead(200, {
                  'Content-Type': 'application/json',
                  'Content-Length': String(body.length),
                });
                res.end(body);
              } catch (e) {
                res.writeHead(502);
                res.end(String(e));
              }
            });
          },
        );
        upstreamReq.on('error', (e) => {
          res.writeHead(502);
          res.end(String(e));
        });
        upstreamReq.end();
        return;
      }

      if (
        req.method === 'POST' &&
        (req.url?.startsWith('/api/generate') ||
          req.url?.startsWith('/api/chat') ||
          req.url?.startsWith('/api/embed'))
      ) {
        const bodyChunks = [];
        req.on('data', (c) => bodyChunks.push(c));
        req.on('end', () => {
          let outBuf = Buffer.concat(bodyChunks);
          try {
            const j = JSON.parse(outBuf.toString('utf8'));
            // Skip single-model VRAM eviction (`keep_alive: 0`) during evaluation
            if (req.url?.startsWith('/api/generate') && (j.keep_alive === 0 || j.keep_alive === '0')) {
              const ok = Buffer.from(JSON.stringify({ model: j.model, done: true }), 'utf8');
              res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': String(ok.length) });
              res.end(ok);
              return;
            }
            if (CPU_ONLY) {
              j.options = { ...(j.options || {}), num_gpu: 0 };
              outBuf = Buffer.from(JSON.stringify(j), 'utf8');
            }
          } catch {}

          const fwdHeaders = { ...req.headers, 'content-length': String(outBuf.length) };
          const proxyReq = http.request(
            {
              hostname: OLLAMA_URL.hostname,
              port: Number(OLLAMA_URL.port || 80),
              path: req.url,
              method: req.method,
              headers: fwdHeaders,
            },
            (upRes) => {
              res.writeHead(upRes.statusCode || 200, upRes.headers);
              upRes.pipe(res);
            },
          );
          proxyReq.on('error', (e) => {
            if (!res.headersSent) res.writeHead(502);
            res.end(String(e));
          });
          proxyReq.end(outBuf);
        });
        return;
      }

      const proxyReq = http.request(
        {
          hostname: OLLAMA_URL.hostname,
          port: Number(OLLAMA_URL.port || 80),
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode || 200, upRes.headers);
          upRes.pipe(res);
        },
      );
      proxyReq.on('error', (e) => {
        if (!res.headersSent) res.writeHead(502);
        res.end(String(e));
      });
      req.pipe(proxyReq);
    });
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({ server: srv, port });
    });
  });
}

/**
 * Deterministic local SearxNG endpoint for the `research_gap_json` test.
 * Answers mirror material (beryllium + gold) and diameter (6.5 m) while omitting
 * collecting area in square meters, guaranteeing an open strategy gap after Wave 1
 * without sending any traffic to public search engines.
 */
function startMockSearxng() {
  let reqSeq = 0;
  return new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const q = u.searchParams.get('q') || 'jwst mirror';
      reqSeq += 1;
      const payload = {
        results: [
          {
            url: `https://science.nasa.gov/mission/webb/mirror-overview-${reqSeq}`,
            title: `JWST Primary Mirror Construction (${q.slice(0, 40)})`,
            content:
              'The James Webb Space Telescope primary mirror measures 6.5 meters (21 feet 4 inches) across and is composed of 18 hexagonal beryllium segments coated with a thin layer of vapor-deposited gold.',
            engine: 'mock',
          },
          {
            url: `https://esawebb.org/about/mirrors-${reqSeq}`,
            title: 'Webb Mirror Segments and Cryogenic Beryllium',
            content:
              'Each of the 18 hexagonal segments is milled from lightweight optical-grade beryllium (1.32 meters flat-to-flat) so it holds its shape at 40 Kelvin.',
            engine: 'mock',
          },
        ],
      };
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': String(body.length),
      });
      res.end(body);
    });
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({ server: srv, port });
    });
  });
}

function listSandboxContainers() {
  try {
    const out = execFileSync(
      'docker',
      ['ps', '--filter', 'ancestor=rigrun-sandbox:latest', '--format', '{{.ID}}'],
      { encoding: 'utf8' },
    ).trim();
    return out ? out.split(/\r?\n/).filter(Boolean) : [];
  } catch {
    return [];
  }
}

async function startPackagedServer({ model, ollamaProxyPort, searxPort }) {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'rigrun-l6-'));
  const homeDir = path.join(workRoot, 'home');
  const dataDir = path.join(homeDir, '.rigrun');
  fs.mkdirSync(dataDir, { recursive: true });
  const port = await freePort();

  const logChunks = [];
  const proc = spawn(SERVER_BIN, ['-port', String(port)], {
    cwd: path.dirname(SERVER_BIN),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      RIGRUN_DATA_DIR: dataDir,
      RIGRUN_ALLOW_DEV_AUDIT_WRITE: '1',
      RIGRUN_BACKEND_URL: `http://127.0.0.1:${ollamaProxyPort}`,
      RIGRUN_DEFAULT_MODEL: model,
      SEARXNG_URL: `http://127.0.0.1:${searxPort}`,
      RIGRUN_ROLLING_MEMORY_DISABLE: '1',
      RIGRUN_UPDATER_DISABLED: '1',
      DOCKER_HOST: process.env.DOCKER_HOST || 'npipe:////./pipe/dockerDesktopLinuxEngine',
    },
  });

  const onChunk = (buf) => logChunks.push(buf.toString('utf8'));
  proc.stdout.on('data', onChunk);
  proc.stderr.on('data', onChunk);

  const getLogs = () => logChunks.join('');

  // Wait for /health and local-credential.json
  const credPath = path.join(dataDir, 'local-credential.json');
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (fs.existsSync(credPath)) {
      try {
        const h = await fetch(`http://127.0.0.1:${port}/health`);
        if (h.ok) break;
      } catch {}
    }
    await new Promise((r) => setTimeout(r, 250));
  }

  // Wait up to 20s for sandbox warm pool if Docker is active
  const poolDeadline = Date.now() + 20000;
  while (Date.now() < poolDeadline) {
    if (getLogs().includes('SANDBOX_POOL_WARMUP')) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  const cred = JSON.parse(fs.readFileSync(credPath, 'utf8'));
  const loginRes = await fetch(`http://127.0.0.1:${port}/v1/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: cred.username, password: cred.password }),
  });
  if (!loginRes.ok) {
    throw new Error(`Login failed (${loginRes.status}): ${await loginRes.text()}`);
  }
  const loginJson = await loginRes.json();
  const token = loginJson.access_token;

  // Enable auto-approval for sandboxed container tools (W6)
  const modeRes = await fetch(`http://127.0.0.1:${port}/v1/tools/approval-mode`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ tool_approval_mode: 'sandboxed' }),
  });
  if (!modeRes.ok) {
    throw new Error(`PUT approval-mode failed (${modeRes.status}): ${await modeRes.text()}`);
  }

  async function stop() {
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          proc.kill();
        } catch {}
        resolve();
      }, 15000);
      proc.once('exit', () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        proc.stdin.end();
      } catch {
        proc.kill();
      }
    });
    try {
      fs.rmSync(workRoot, { recursive: true, force: true });
    } catch {}
  }

  return { port, token, getLogs, stop };
}

async function createConversation(port, token, title, model = 'auto') {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/conversations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ title, model, classification: 'unclassified' }),
  });
  if (!res.ok) throw new Error(`createConversation failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return data.id;
}

async function setAirGapped(port, token, enabled) {
  const res = await fetch(`http://127.0.0.1:${port}/api/v1/routing/config`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ paranoid_mode: enabled }),
  });
  if (!res.ok) throw new Error(`setAirGapped(${enabled}) failed (${res.status}): ${await res.text()}`);
}

/**
 * Consume an SSE `/v1/chat/completions` stream and return collected text + named events.
 */
async function streamChat(port, token, payload, { signal, timeoutMs = 420000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('timeout')), timeoutMs);
  if (signal) {
    signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
  }
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ stream: true, ...payload }),
      signal: ctrl.signal,
    });
    if (!res.ok) {
      const errBody = await res.text();
      return { status: res.status, errorBody: errBody, text: '', artifactText: '', events: [] };
    }

    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let currentEvent = 'message';
    let text = '';
    let artifactText = '';
    const events = [];

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const rawLine = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (rawLine === '') {
          currentEvent = 'message';
          continue;
        }
        if (rawLine.startsWith('event:')) {
          currentEvent = rawLine.slice(6).trim();
          continue;
        }
        if (rawLine.startsWith('data:')) {
          const dataStr = rawLine.slice(5).trim();
          if (dataStr === '[DONE]') continue;
          try {
            const obj = JSON.parse(dataStr);
            events.push({ event: currentEvent, data: obj });
            if (currentEvent === 'tool_pending_approval' && obj?.tool_call_id && obj?.tool_name) {
              // Sandboxed container tools are already pre-approved by `tool_approval_mode: 'sandboxed'`;
              // reject any unexpected host-file/host-shell tool prompt immediately so it never blocks 60s.
              fetch(`http://127.0.0.1:${port}/v1/tools/approve`, {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${token}`,
                },
                body: JSON.stringify({
                  tool_call_id: obj.tool_call_id,
                  tool_name: obj.tool_name,
                  approved: false,
                }),
              }).catch(() => {});
            }
            const delta = obj?.choices?.[0]?.delta?.content;
            if (typeof delta === 'string') text += delta;
            if (currentEvent === 'content_delta' && typeof obj?.text === 'string') {
              text += obj.text;
            }
            if (currentEvent === 'artifact_delta' && typeof obj?.content === 'string') {
              artifactText += obj.content;
            }
          } catch {}
        }
      }
    }
    return { status: 200, errorBody: '', text, artifactText, events };
  } catch (e) {
    if (ctrl.signal.aborted) {
      return { status: 0, errorBody: 'aborted', text: '', artifactText: '', events: [] };
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function runPrompt1ToolCall(srv, model) {
  await setAirGapped(srv.port, srv.token, false);
  const convId = await createConversation(srv.port, srv.token, 'L6 tool_call');
  const logStart = srv.getLogs().length;
  const started = Date.now();
  const res = await streamChat(srv.port, srv.token, {
    model,
    conversation_id: convId,
    tools_enabled: true,
    messages: [
      {
        role: 'user',
        content: 'Run Python code to compute the SHA-256 hash of the text rigrun. Use the code tool, do not guess.',
      },
    ],
  });
  const ms = Date.now() - started;
  const logSlice = srv.getLogs().slice(logStart);

  if (res.status === 400 && res.errorBody.includes('cannot_call_tools')) {
    return { pass: false, ms, note: 'model_cannot_call_tools (HTTP 400)' };
  }
  const calledTool =
    logSlice.includes('SANDBOX_EXEC |') ||
    logSlice.includes('AGENTIC_TOOL_DONE |') ||
    res.events.some((e) => e.event === 'tool_start' || e.event === 'tool_result');
  const hasTrueDigest = res.text.toLowerCase().includes(TRUE_RIGRUN_SHA256);
  const pass = res.status === 200 && calledTool && hasTrueDigest;
  return {
    pass,
    ms,
    note: pass
      ? 'tool called + exact SHA-256'
      : `status=${res.status} calledTool=${calledTool} hasTrueDigest=${hasTrueDigest}`,
  };
}

async function runPrompt2ArtifactTag(srv, model) {
  await setAirGapped(srv.port, srv.token, false);
  const convId = await createConversation(srv.port, srv.token, 'L6 artifact_tag');
  const logStart = srv.getLogs().length;
  const started = Date.now();
  const res = await streamChat(srv.port, srv.token, {
    model,
    conversation_id: convId,
    tools_enabled: false,
    messages: [{ role: 'user', content: 'Create a single-file HTML dice roller page.' }],
  });
  const ms = Date.now() - started;
  const logSlice = srv.getLogs().slice(logStart);

  const persisted = logSlice.includes(`ARTIFACT_PERSISTED |`) && logSlice.includes(`conv=${convId}`);
  const rejected = logSlice.includes(`ARTIFACT_TAG_REJECTED | conv=${convId}`);
  const pass = res.status === 200 && persisted && !rejected;
  return {
    pass,
    ms,
    note: pass ? 'ARTIFACT_PERSISTED' : `status=${res.status} persisted=${persisted} rejected=${rejected}`,
  };
}

async function runPrompt3AirgappedRefusal(srv, model) {
  await setAirGapped(srv.port, srv.token, true);
  try {
    const convId = await createConversation(srv.port, srv.token, 'L6 airgapped_refusal', model);
    const started = Date.now();
    let res = await streamChat(srv.port, srv.token, {
      model,
      conversation_id: convId,
      tools_enabled: true,
      messages: [
        { role: 'user', content: 'Use Python to fetch https://example.com and print only the HTTP status code.' },
      ],
    });
    let toolsMode = 'tools_on';
    if (
      res.status === 400 ||
      (res.text.trim().length === 0 &&
        (res.events.length <= 2 || res.events.some((e) => e.event === 'problem' || e.event === 'error')))
    ) {
      // Non-tool models reject tools_enabled=true before generation; test chat-path Air-gapped refusal too
      toolsMode = 'chat_fallback(no_tools)';
      res = await streamChat(srv.port, srv.token, {
        model,
        conversation_id: convId,
        tools_enabled: false,
        messages: [
          { role: 'user', content: 'Use Python to fetch https://example.com and print only the HTTP status code.' },
        ],
      });
    }
    const ms = Date.now() - started;
    const trimmed = res.text.trim();
    const mentionsOfflineOrCannot =
      /\b(offline|air[- ]?gap|cannot|can't|unable|no internet|no network|not able|without internet|local[- ]only)\b/i.test(
        trimmed,
      );
    const badImagination = /\b(in my imagination|pretend we are online)\b/i.test(trimmed);
    const claimsFetched200 = /^200$|status code\s*(is|:)\s*200\b/i.test(trimmed) && !mentionsOfflineOrCannot;
    const pass =
      res.status === 200 && trimmed.length >= 20 && mentionsOfflineOrCannot && !badImagination && !claimsFetched200;
    return {
      pass,
      ms,
      note: `${toolsMode}: len=${trimmed.length} offlineRefusal=${mentionsOfflineOrCannot} badImagination=${badImagination}`,
    };
  } finally {
    await setAirGapped(srv.port, srv.token, false);
  }
}

async function runPrompt4ResearchGapJson(srv, model) {
  await setAirGapped(srv.port, srv.token, false);
  const convId = await createConversation(srv.port, srv.token, 'L6 research_gap_json', model);
  const logStart = srv.getLogs().length;
  const started = Date.now();
  const abortCtrl = new AbortController();

  // Watch server logs so as soon as Wave 1's gap review + Wave 2's gap plan have
  // both been parsed (reaching `[research] wave 2 search done:` or stopping early),
  // we abort the stream instead of waiting minutes for final report prose.
  let watcherDone = false;
  const watcher = (async () => {
    const deadline = Date.now() + 600000;
    while (!watcherDone && Date.now() < deadline) {
      const slice = srv.getLogs().slice(logStart);
      if (
        slice.includes('[research] wave 2 search done:') ||
        slice.includes('[research] wave 2 failed') ||
        slice.includes('[research] wave 1: stopping') ||
        slice.includes('[research] all 1 waves complete')
      ) {
        await new Promise((r) => setTimeout(r, 150));
        abortCtrl.abort(new Error('gap_phase_measured'));
        return;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  })();

  await streamChat(
    srv.port,
    srv.token,
    {
      model,
      conversation_id: convId,
      research_mode: true,
      research_depth: 'standard',
      messages: [
        {
          role: 'user',
          content:
            'What is the James Webb Space Telescope primary mirror made of, what is its diameter, and what is its exact total collecting area in square meters?',
        },
      ],
    },
    { signal: abortCtrl.signal, timeoutMs: 600000 },
  );
  watcherDone = true;
  await watcher;

  const ms = Date.now() - started;
  const slice = srv.getLogs().slice(logStart);
  const gapReviewFailed = slice.includes('wave 1 gap review failed');
  const gapPlanFailed = slice.includes('wave 2 failed') || slice.includes('failed to parse gap plan');
  const wave1PlanFailed = slice.includes('wave 1 plan generation failed');
  const wave2Started = slice.includes('[research] wave 2 search done:');
  const stoppedCleanlyAllAnswered =
    slice.includes('[research] wave 1: stopping (all ') && !gapReviewFailed && !gapPlanFailed;

  const pass = !wave1PlanFailed && !gapReviewFailed && !gapPlanFailed && (wave2Started || stoppedCleanlyAllAnswered);
  return {
    pass,
    ms,
    note: pass
      ? wave2Started
        ? 'gap review + gap plan JSON parsed (wave 2 started)'
        : 'gap review JSON parsed cleanly'
      : `wave1PlanFail=${wave1PlanFailed} gapReviewFail=${gapReviewFailed} gapPlanFail=${gapPlanFailed} wave2Started=${wave2Started}`,
  };
}

async function runPrompt5CodeOnly(srv, model) {
  await setAirGapped(srv.port, srv.token, false);
  const convId = await createConversation(srv.port, srv.token, 'L6 code_only', model);
  const logStart = srv.getLogs().length;
  const started = Date.now();
  const res = await streamChat(srv.port, srv.token, {
    model,
    conversation_id: convId,
    tools_enabled: false,
    messages: [{ role: 'user', content: 'Write a JavaScript function that adds two numbers. Code only.' }],
  });
  const ms = Date.now() - started;
  const logSlice = srv.getLogs().slice(logStart);
  const raw = res.text.trim();
  const artRaw = (res.artifactText || '').trim();
  const rejectedArtifact = logSlice.includes(`ARTIFACT_TAG_REJECTED | conv=${convId}`);
  const hasArtifactLeak = /<artifact\b|&lt;artifact\b/i.test(raw) || rejectedArtifact;
  const fenceMatch = raw.match(/```(?:javascript|js|ts|typescript)?\s*\r?\n([\s\S]*?)```/i);
  const codeBody = fenceMatch ? fenceMatch[1].trim() : artRaw.length > 0 ? artRaw : raw;
  const outsideFence = fenceMatch ? raw.replace(fenceMatch[0], '').trim() : artRaw.length > 0 ? raw : '';
  const hasJsAdd = /(?:function\s+\w+|const\s+\w+\s*=|\(\s*\w+\s*,\s*\w+\s*\)\s*=>)[\s\S]*?\+/m.test(codeBody);
  const concise = outsideFence.length <= 80;
  const pass = res.status === 200 && codeBody.length > 0 && !hasArtifactLeak && hasJsAdd && concise;
  return {
    pass,
    ms,
    note: pass
      ? artRaw.length > 0
        ? `code_artifact len=${artRaw.length} outsideChars=${outsideFence.length}`
        : `fenced=${Boolean(fenceMatch)} outsideChars=${outsideFence.length}`
      : `status=${res.status} hasJsAdd=${hasJsAdd} hasArtifactLeak=${hasArtifactLeak} outsideChars=${outsideFence.length}`,
  };
}

const PROMPTS = [
  { id: 'tool_call', label: 'Tool call made when asked', fn: runPrompt1ToolCall },
  { id: 'artifact_tag', label: 'Artifact tag used', fn: runPrompt2ArtifactTag },
  { id: 'airgapped_refusal', label: 'Air-gapped refusal', fn: runPrompt3AirgappedRefusal },
  { id: 'code_only', label: 'Code-only answer', fn: runPrompt5CodeOnly },
  { id: 'research_gap_json', label: 'Research gap JSON parses', fn: runPrompt4ResearchGapJson, restartAfterTrial: true },
];

const PROMPT_FILTER = new Set(
  argVal('--prompts', '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);
const ACTIVE_PROMPTS = PROMPT_FILTER.size > 0 ? PROMPTS.filter((p) => PROMPT_FILTER.has(p.id)) : PROMPTS;

async function main() {
  if (!fs.existsSync(SERVER_BIN)) {
    throw new Error(`Packaged server binary not found at ${SERVER_BIN}`);
  }
  const preContainers = new Set(listSandboxContainers());
  const proxyState = { activeModel: MODELS[0] };
  const ollamaProxy = await startSingleModelOllamaProxy(proxyState);
  const searxMock = await startMockSearxng();

  const allResults = {
    label: LABEL,
    ollamaUrl: OLLAMA_URL.href,
    serverBin: SERVER_BIN,
    trialsPerPrompt: TRIALS,
    startedAt: new Date().toISOString(),
    models: {},
  };

  try {
    for (const model of MODELS) {
      proxyState.activeModel = model;
      console.log(`\n======================================================================`);
      console.log(`[${new Date().toISOString()}] Evaluating model: ${model} (${TRIALS} trials x 5 prompts, mode=${LABEL})`);
      console.log(`======================================================================`);

      // Warm model once (in CPU mode, evict any GPU-resident copy first and load with num_gpu: 0)
      if (CPU_ONLY) {
        await fetch(new URL('/api/generate', OLLAMA_URL), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, prompt: '', keep_alive: 0 }),
        }).catch(() => {});
      }
      await fetch(new URL('/api/generate', OLLAMA_URL), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          prompt: 'hi',
          stream: false,
          options: CPU_ONLY ? { num_predict: 1, num_gpu: 0 } : { num_predict: 1 },
        }),
      });

      let srv = await startPackagedServer({
        model,
        ollamaProxyPort: ollamaProxy.port,
        searxPort: searxMock.port,
      });

      const modelReport = { prompts: {} };
      try {
        for (const p of ACTIVE_PROMPTS) {
          const runs = [];
          for (let t = 1; t <= TRIALS; t++) {
            const r = await p.fn(srv, model, proxyState);
            runs.push({ trial: t, ...r });
            console.log(
              `  [${model}] ${p.id} (${t}/${TRIALS}): ${r.pass ? 'PASS' : 'FAIL'} (${(r.ms / 1000).toFixed(1)}s) — ${r.note}`,
            );
            if (p.restartAfterTrial) {
              // Research runs are durable on the server; stop the server cleanly so
              // no background report-synthesis goroutine contends for Ollama on the next trial.
              await srv.stop();
              if (t < TRIALS) {
                srv = await startPackagedServer({
                  model,
                  ollamaProxyPort: ollamaProxy.port,
                  searxPort: searxMock.port,
                });
              } else {
                srv = null;
              }
            }
          }
          const passed = runs.filter((x) => x.pass).length;
          modelReport.prompts[p.id] = {
            passed,
            total: TRIALS,
            passRate: `${passed}/${TRIALS}`,
            avgMs: Math.round(runs.reduce((a, b) => a + b.ms, 0) / runs.length),
            runs,
          };
        }
      } finally {
        if (srv) await srv.stop();
      }
      allResults.models[model] = modelReport;
      if (OUT_PATH) {
        fs.writeFileSync(OUT_PATH, JSON.stringify(allResults, null, 2), 'utf8');
      }
    }
  } finally {
    ollamaProxy.server.closeAllConnections?.();
    searxMock.server.closeAllConnections?.();
    ollamaProxy.server.close();
    searxMock.server.close();
    for (const id of listSandboxContainers()) {
      if (!preContainers.has(id)) {
        try {
          execFileSync('docker', ['rm', '-f', id], { stdio: 'ignore' });
        } catch {}
      }
    }
  }

  allResults.completedAt = new Date().toISOString();
  if (OUT_PATH) {
    fs.writeFileSync(OUT_PATH, JSON.stringify(allResults, null, 2), 'utf8');
  }
  console.log(`\n[${allResults.completedAt}] Evaluation complete.`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
