// Launch Electron under Playwright and stream every console message +
// failed network request to stdout. One event per line so the outer
// Monitor can flag errors in real time.
//
// Usage (from repo root):
//   RIGRUN_SERVER_URL=... RIGRUN_BACKEND_BEARER_TOKEN=... \
//   RIGRUN_BACKEND_MODE=remote RIGRUN_ROLLING_MEMORY_MODE=custom \
//   RIGRUN_ROLLING_MEMORY_URL=... RIGRUN_BOOTSTRAP_OVERWRITE=1 \
//   node scripts/demo-console-watch.mjs
//
// Quits after 10 minutes or on Ctrl-C.
import { _electron as electron } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function now() {
  return new Date().toISOString().split('T')[1].slice(0, 12);
}
function emit(tag, msg) {
  process.stdout.write(`[${now()}] ${tag} ${msg}\n`);
}

const app = await electron.launch({
  args: ['.'],
  cwd: repoRoot,
  env: { ...process.env },
  timeout: 60_000,
});
emit('STARTUP', 'Electron launched via Playwright');

// Capture main-process stderr/stdout
app.process().stdout?.on('data', (buf) => {
  for (const line of buf.toString().split('\n')) {
    if (line.trim()) emit('MAIN', line);
  }
});
app.process().stderr?.on('data', (buf) => {
  for (const line of buf.toString().split('\n')) {
    if (line.trim()) emit('MAIN_ERR', line);
  }
});

// Attach to any app window that is or becomes the Next.js renderer
// (URL contains localhost:3456 or the file:// production shell). The
// first window Playwright hands us is often DevTools — skip that.
function wireWindow(win, label) {
  emit('ATTACH', `${label} ${win.url()}`);
  win.on('console', (msg) => {
    const type = msg.type().toUpperCase();
    const text = msg.text();
    const trimmed = text.length > 400 ? text.slice(0, 400) + '…' : text;
    emit('CONSOLE_' + type, trimmed.replace(/\n/g, ' ⏎ '));
  });
  win.on('pageerror', (err) => {
    emit('PAGE_ERROR', (err.message || String(err)).replace(/\n/g, ' ⏎ '));
  });
  win.on('requestfailed', (req) => {
    emit('REQ_FAILED', `${req.method()} ${req.url()} :: ${req.failure()?.errorText || '?'}`);
  });
  win.on('response', (resp) => {
    if (resp.status() >= 400) {
      emit('HTTP_' + resp.status(), `${resp.request().method()} ${resp.url()}`);
    }
  });
  win.on('close', () => emit('WIN_CLOSE', win.url()));
}

function isAppWindow(url) {
  return url.includes('localhost:3456') || url.startsWith('file:') || url.startsWith('app://');
}

// Wire any existing windows and any that open later
for (const w of app.windows()) {
  if (isAppWindow(w.url())) wireWindow(w, 'existing-app');
  else emit('SKIP', `not-app ${w.url()}`);
}
app.on('window', (w) => {
  const check = () => {
    const url = w.url();
    if (isAppWindow(url)) {
      wireWindow(w, 'new-app');
    } else {
      emit('SKIP', `non-app ${url}`);
      // Give it one more chance after navigation
      w.once('framenavigated', () => {
        if (isAppWindow(w.url())) wireWindow(w, 'navigated-app');
      });
    }
  };
  // The URL may be blank at open; wait for first navigation
  if (w.url() && w.url() !== 'about:blank') check();
  else w.once('framenavigated', check);
});

emit('STARTUP', 'Hooks wired. Streaming events.');

// Keep alive until the window or process closes, or 10 minutes pass
setTimeout(() => {
  emit('STARTUP', 'Timeout reached, closing.');
  app.close().catch(() => {});
  process.exit(0);
}, 10 * 60 * 1000);

app.process().on('exit', (code) => {
  emit('EXIT', `electron exited code=${code}`);
  process.exit(0);
});
