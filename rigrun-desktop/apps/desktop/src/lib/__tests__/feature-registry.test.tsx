// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

const apiFetchMock = vi.fn();

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>();
  return {
    ...actual,
    apiFetch: (...args: unknown[]) => apiFetchMock(...args),
    getBackendUrl: () => 'http://127.0.0.1:8787',
    getFileApiBase: () => 'http://127.0.0.1:8787/api/v1',
    getBackendUrlAsync: async () => 'http://127.0.0.1:8787',
    apiFetchRaw: vi.fn(async () => {
      throw new Error('apiFetchRaw reached network without stub');
    }),
  };
});

import {
  FEATURE_REGISTRY,
  getFeature,
  getFeatureForSurface,
  readShowExperimentalFeatures,
  writeShowExperimentalFeatures,
} from '../feature-registry';
import registryJson from '../feature-registry.json';
import { FeatureTierTag } from '@/components/feature-tier-tag';
import { SettingsDialog } from '@/features/sidebar/settings-dialog';
import { SettingsCapabilitiesTab } from '@/features/sidebar/settings-capabilities-tab';
import { SettingsBackendTab } from '@/features/sidebar/settings-backend-tab';
import { SettingsAccountTab } from '@/features/sidebar/settings-account-tab';
import { SystemStatusCard } from '@/features/sidebar/system-status-card';
import { ToggleMenu } from '@/features/chat/components/toggle-menu';
import { OrchestratorPanel } from '@/features/orchestrator/OrchestratorPanel';
import { ProjectContextPanel } from '@/features/projects/project-context-panel';
import { useProjectStore } from '@/stores/projectStore';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(HERE, '..', '..', '..', '..', '..');
const REPO_ROOT = path.resolve(DESKTOP_ROOT, '..');

beforeEach(() => {
  localStorage.clear();
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: (q: string) => ({
      matches: false,
      media: q,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
  apiFetchMock.mockImplementation(async (route: unknown) => {
    const p = String(route);
    if (p.includes('/voice/config')) {
      return {
        enabled: false,
        ready: false,
        can_enable: false,
        can_enable_reason: 'No speech engine detected.',
        reason: 'No speech engine detected.',
        engine: 'whisper.cpp',
        model: 'base.en',
        detected: { binary_path: '', models: [] },
      };
    }
    if (p.includes('/auth/sessions')) return [];
    if (p.includes('/apikeys')) return [];
    if (p.includes('/orchestrator/stack')) {
      return { ready: false, complete: false, roles: [], architect_configured: false };
    }
    if (p.includes('/orchestrator/readiness')) {
      return { capabilities: [], languages: [], gaps: [], silently_degraded: 0 };
    }
    return {};
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});

describe('L7 (1) — feature registry covers every entry the UI can show', () => {
  it('declares Core, Preview, and Experimental tiers with valid starting files on disk', () => {
    const core = FEATURE_REGISTRY.filter((f) => f.tier === 'core');
    const preview = FEATURE_REGISTRY.filter((f) => f.tier === 'preview');
    const experimental = FEATURE_REGISTRY.filter((f) => f.tier === 'experimental');

    expect(core.length).toBe(24);
    expect(preview.length).toBe(6);
    expect(experimental.length).toBeGreaterThanOrEqual(11);

    for (const entry of FEATURE_REGISTRY) {
      const fullPath = path.join(REPO_ROOT, entry.startingFile);
      expect(
        fs.existsSync(fullPath),
        `startingFile does not exist for ${entry.id}: ${entry.startingFile}`,
      ).toBe(true);

      if (entry.tier === 'preview' || entry.tier === 'experimental') {
        expect(entry.limit.trim().length, `${entry.id} must state a one-line limit`).toBeGreaterThan(10);
        expect(entry.openWork, `${entry.id} must link to an OPEN-WORK row`).not.toBeNull();
        expect(entry.openWorkLink).toMatch(/^docs\/OPEN-WORK\.md#open-work-\d+-/);
      }
    }
  });

  it('covers every Settings tab, ToggleMenu item, onboarding mode, research depth, and conversation action', () => {
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="general" />);
    const flatList = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[role="tablist"][aria-label="Settings sections"][aria-orientation="horizontal"] [role="tab"]',
      ),
    );
    expect(flatList.length).toBe(14);
    for (const tab of flatList) {
      const key = tab.dataset.tabKey;
      expect(key).toBeTruthy();
      expect(
        getFeatureForSurface(`settings-tab:${key}`),
        `Settings tab "${key}" has no entry in FEATURE_REGISTRY`,
      ).toBeDefined();
    }
    cleanup();

    render(
      <ToggleMenu
        anchorRect={new DOMRect(0, 0, 200, 40)}
        onFileUpload={() => {}}
        folders={[{ id: 'f1', name: 'Work' }]}
        onAddToFolder={() => {}}
        webSearchEnabled={false}
        onToggleWebSearch={() => {}}
        researchMode={false}
        onToggleResearch={() => {}}
        buildMode={false}
        onToggleBuild={() => {}}
        toolsEnabled={false}
        onToggleTools={() => {}}
        imageGenEnabled={false}
        onToggleImageGen={() => {}}
        codeModeEnabled={false}
        onToggleCodeMode={() => {}}
        stylePresetId="normal"
        onSelectStyle={() => {}}
        onClose={() => {}}
      />,
    );
    const labelToSurface: Record<string, string> = {
      'Add files or photos': 'toggle-menu:add-files',
      'Add to folder': 'toggle-menu:add-to-folder',
      'Build (agentic)': 'toggle-menu:build',
      Research: 'toggle-menu:research',
      'Web search': 'toggle-menu:web-search',
      Tools: 'toggle-menu:tools',
      'Image Gen': 'toggle-menu:image-gen',
      'Code Mode': 'toggle-menu:code-mode',
      'Use style': 'toggle-menu:use-style',
    };
    const menuItems = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Toggle menu"] [data-menu-item="root"]'),
    );
    expect(menuItems.length).toBe(9);
    for (const item of menuItems) {
      const label = (item.textContent ?? '').trim().split('\n')[0];
      const surface = labelToSurface[label];
      expect(surface, `Unmapped ToggleMenu row "${label}"`).toBeTruthy();
      expect(getFeatureForSurface(surface), `Surface "${surface}" missing from registry`).toBeDefined();
    }

    const requiredSurfaces = [
      'onboarding:local',
      'onboarding:remote',
      'onboarding:shared',
      'onboarding:routing:local',
      'onboarding:routing:cloud',
      'onboarding:routing:auto',
      'composer:research-depth:quick',
      'composer:research-depth:standard',
      'composer:research-depth:deep',
      'sidebar:new-chat',
      'sidebar:search',
      'sidebar:projects',
      'sidebar:artifacts',
      'sidebar:customize',
      'header:share',
      'context-menu:share',
      'header:export',
      'context-menu:export',
    ];
    for (const s of requiredSurfaces) {
      expect(getFeatureForSurface(s), `Required UI surface "${s}" missing from registry`).toBeDefined();
    }
  });
});

describe('L7 (2) — tags state limits and "Show experimental features" hides only Experimental', () => {
  it('clicking Preview shows its limit; clicking Experimental shows its limit and "Help finish this"', () => {
    render(
      <div>
        <FeatureTierTag featureId="chat-local" />
        <FeatureTierTag featureId="build-agentic" />
        <FeatureTierTag featureId="elite-pool-training" />
      </div>,
    );

    expect(screen.queryByTestId('feature-tag-chat-local')).toBeNull();

    const previewBtn = screen.getByTestId('feature-tag-build-agentic');
    expect(previewBtn.textContent).toBe('Preview');
    fireEvent.click(previewBtn);
    const previewPopover = screen.getByTestId('feature-popover-build-agentic');
    expect(previewPopover.textContent).toContain(getFeature('build-agentic')!.limit);
    expect(screen.queryByTestId('feature-help-link-build-agentic')).toBeNull();

    const expBtn = screen.getByTestId('feature-tag-elite-pool-training');
    expect(expBtn.textContent).toBe('Experimental');
    fireEvent.click(expBtn);
    const expPopover = screen.getByTestId('feature-popover-elite-pool-training');
    expect(expPopover.textContent).toContain(getFeature('elite-pool-training')!.limit);
    const helpLink = screen.getByTestId('feature-help-link-elite-pool-training') as HTMLAnchorElement;
    expect(helpLink.textContent).toBe('Help finish this');
    expect(helpLink.href).toContain('docs/OPEN-WORK.md#open-work-7-elite-pool-training');
  });

  it('defaults "Show experimental features" to ON in Settings > Capabilities and hides exactly Experimental when turned OFF', () => {
    expect(readShowExperimentalFeatures()).toBe(true);

    render(<SettingsCapabilitiesTab />);
    expect(
      screen.getByText(
        /Features marked Experimental exist in the code but nobody has finished proving they work/i,
      ),
    ).toBeTruthy();
    const expSwitch = screen.getByRole('switch', { name: /Show experimental features/i });
    expect(expSwitch.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(expSwitch);
    expect(readShowExperimentalFeatures()).toBe(false);
    expect(expSwitch.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText(/Voice input/i)).toBeNull();
    expect(screen.getByText('Manage skills')).toBeTruthy();
    expect(screen.getByText('Code execution and file creation')).toBeTruthy();
    cleanup();

    render(<SettingsDialog isOpen onClose={() => {}} initialTab="elite" />);
    const visibleTabs = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[role="tablist"][aria-label="Settings sections"][aria-orientation="horizontal"] [role="tab"]',
      ),
    ).map((el) => el.dataset.tabKey);
    expect(visibleTabs).not.toContain('connectors');
    expect(visibleTabs).not.toContain('discovery');
    expect(visibleTabs).not.toContain('elite');
    expect(visibleTabs).toEqual([
      'general',
      'capabilities',
      'skills',
      'backend',
      'models',
      'routing',
      'agentic',
      'account',
      'privacy',
      'usage',
      'about',
    ]);
    cleanup();

    render(
      <ToggleMenu
        anchorRect={new DOMRect(0, 0, 200, 40)}
        onFileUpload={() => {}}
        webSearchEnabled={false}
        onToggleWebSearch={() => {}}
        researchMode={false}
        onToggleResearch={() => {}}
        buildMode={false}
        onToggleBuild={() => {}}
        toolsEnabled={false}
        onToggleTools={() => {}}
        imageGenEnabled={false}
        onToggleImageGen={() => {}}
        codeModeEnabled={false}
        onToggleCodeMode={() => {}}
        stylePresetId="normal"
        onSelectStyle={() => {}}
        onClose={() => {}}
      />,
    );
    const toggleLabels = Array.from(
      document.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Toggle menu"] [data-menu-item="root"]'),
    ).map((el) => (el.textContent ?? '').trim().split('\n')[0]);
    expect(toggleLabels).not.toContain('Image Gen');
    expect(toggleLabels).toContain('Build (agentic)');
    expect(toggleLabels).toContain('Code Mode');
    expect(toggleLabels).toContain('Research');
    expect(toggleLabels).toContain('Tools');
    cleanup();

    render(<SettingsBackendTab />);
    expect(screen.getByDisplayValue('local')).toBeTruthy();
    expect(screen.queryByDisplayValue('remote')).toBeNull();
    expect(screen.queryByDisplayValue('shared')).toBeNull();
    expect(screen.queryByText('Check for updates automatically')).toBeNull();
    cleanup();

    render(<OrchestratorPanel />);
    expect(screen.getByText('Agentic build stack')).toBeTruthy();
    expect(screen.queryByText('Check an interface')).toBeNull();
    cleanup();

    render(<SettingsAccountTab />);
    expect(screen.queryByText(/Create API Key/i)).toBeNull();
    expect(screen.getByText(/Delete all conversations/i)).toBeTruthy();
    cleanup();

    useProjectStore.setState({
      projects: new Map([
        [
          'proj_1',
          {
            id: 'proj_1',
            name: 'Demo Project',
            description: '',
            icon: 'folder',
            color: '#4DACB0',
            classification_floor: 'UNCLASSIFIED',
            custom_instructions: '',
            system_prompt_prefix: '',
            settings: {},
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
            archived_at: null,
          },
        ],
      ]),
      documents: new Map([['proj_1', []]]),
    });
    render(<ProjectContextPanel projectId="proj_1" />);
    expect(screen.queryByText(/Documents \(/i)).toBeNull();
    expect(screen.queryByLabelText('Upload context documents')).toBeNull();
    expect(screen.getByText('Instructions')).toBeTruthy();
    cleanup();

    writeShowExperimentalFeatures(true);
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="general" />);
    const restoredTabs = Array.from(
      document.querySelectorAll<HTMLElement>(
        '[role="tablist"][aria-label="Settings sections"][aria-orientation="horizontal"] [role="tab"]',
      ),
    ).map((el) => el.dataset.tabKey);
    expect(restoredTabs).toContain('connectors');
    expect(restoredTabs).toContain('discovery');
    expect(restoredTabs).toContain('elite');
  });
});

describe('L7 (3) / L8 — docs/OPEN-WORK.md matches the feature registry', () => {
  it('matches every non-core / open-work entry in feature-registry.json 1:1', async () => {
    const openWorkPath = path.join(REPO_ROOT, 'docs', 'OPEN-WORK.md');
    expect(fs.existsSync(openWorkPath)).toBe(true);
    const actualDoc = fs.readFileSync(openWorkPath, 'utf8').replace(/\r\n/g, '\n');

    const { renderOpenWorkMarkdown } = await import(
      path.join(DESKTOP_ROOT, 'scripts', 'sync-open-work.mjs')
    );
    const expectedDoc = renderOpenWorkMarkdown(registryJson);
    expect(actualDoc).toBe(expectedDoc);

    const openEntries = FEATURE_REGISTRY.filter((f) => f.openWork !== null);
    for (const entry of openEntries) {
      expect(actualDoc).toContain(`id="${entry.openWork!.anchor}"`);
      expect(actualDoc).toContain(`**${entry.name}**`);
      expect(actualDoc).toContain(`\`${entry.startingFile}\``);
    }
  });

  it('M2: README aligns platforms, model engines, and no-container host fallback with the registry', () => {
    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    const macosLinux = FEATURE_REGISTRY.find((f) => f.id === 'macos-linux-builds');
    expect(macosLinux?.tier).toBe('experimental');

    // Platforms must match registry: Windows driven; Linux & macOS untested build scripts.
    expect(readme).toContain('Windows 10/11 x64, driven');
    expect(readme).toMatch(/Linux and macOS:\s*build scripts,\s*untested/i);
    expect(readme).toContain('OPEN-WORK');
    expect(readme).not.toContain('RigRun-0.3.0-linux-x64.AppImage');
    expect(readme).not.toContain('rigrun-server-darwin-arm64');
    // Do not present llama.cpp / vLLM as shipping beside Ollama without calling them untested.
    expect(readme).not.toMatch(/on top of \[Ollama\]\([^)]+\),\s*`llama\.cpp`,\s*or\s*`vLLM`/);

    // Promise 2 must state the no-container host fallback and that the approval dialog says so.
    expect(readme).toMatch(/no container runtime[\s\S]*runs on (?:the|your) host[\s\S]*approval dialog says so/i);
  });

  it('M7: Settings navigation tags open the same popover as the panel header tag without adding tab stops', () => {
    render(<SettingsDialog isOpen onClose={() => {}} initialTab="elite" />);

    const navTag = screen.getByTestId('settings-nav-tag-elite');
    expect(navTag.tagName).toBe('BUTTON');
    expect(navTag.getAttribute('tabindex')).toBe('-1');
    fireEvent.click(navTag);
    const navPopover = screen.getByTestId('feature-popover-elite-pool-training');
    expect(navPopover.textContent).toContain(getFeature('elite-pool-training')!.limit);

    // Close via second click on the nav tag, then confirm the panel header tag also opens it.
    fireEvent.click(navTag);
    expect(screen.queryByTestId('feature-popover-elite-pool-training')).toBeNull();

    const headerTag = screen.getByTestId('feature-tag-elite-pool-training');
    fireEvent.click(headerTag);
    expect(screen.getByTestId('feature-popover-elite-pool-training')).toBeInTheDocument();
  });

  it('M8: "Help finish this" derives its URL from one constant and stays offline in Air-gapped mode', async () => {
    const { RIGRUN_PUBLIC_REPO_URL, openWorkUrl } = await import('../public-repo');
    const tagSrc = fs.readFileSync(
      path.join(DESKTOP_ROOT, 'apps', 'desktop', 'src', 'components', 'feature-tier-tag.tsx'),
      'utf8',
    );
    expect(tagSrc).not.toContain('github.com/');
    expect(tagSrc).toContain('openWorkUrl');
    expect(openWorkUrl('docs/OPEN-WORK.md#open-work-7-elite-pool-training')).toBe(
      `${RIGRUN_PUBLIC_REPO_URL}/blob/main/docs/OPEN-WORK.md#open-work-7-elite-pool-training`,
    );

    apiFetchMock.mockImplementation(async (route: unknown) => {
      if (String(route).includes('/health')) return { air_gapped: true };
      return {};
    });

    render(<FeatureTierTag featureId="elite-pool-training" />);
    fireEvent.click(screen.getByTestId('feature-tag-elite-pool-training'));

    const offlineNotice = await screen.findByTestId('feature-help-offline-elite-pool-training');
    expect(offlineNotice.textContent).toMatch(/Air-gapped mode is on/i);
    expect(screen.queryByTestId('feature-help-link-elite-pool-training')).toBeNull();
  });

  it('M9: gates the System Status FIPS row under compliance-toolkit Experimental', async () => {
    expect(getFeatureForSurface('settings:capabilities:fips-status')?.id).toBe('compliance-toolkit');

    const win = window as unknown as { rigrun?: unknown };
    const prevRigrun = win.rigrun;
    win.rigrun = {
      backend: {
        getHealth: async () => ({
          status: 'ok',
          ollamaStatus: 'ok',
          cloudStatus: 'not_configured',
          version: '0.2.0',
          fipsMode: false,
          fipsAvailable: false,
        }),
      },
      setup: { listModels: async () => ({ models: [] }) },
    };

    try {
      // With Experimental ON (default): FIPS row renders with compliance-toolkit tag.
      writeShowExperimentalFeatures(true);
      render(<SystemStatusCard />);
      expect(await screen.findByText('Not available on this platform')).toBeInTheDocument();
      expect(screen.getByTestId('feature-tag-compliance-toolkit')).toHaveTextContent('Experimental');
      cleanup();

      // With Experimental OFF: FIPS row is hidden completely.
      writeShowExperimentalFeatures(false);
      render(<SystemStatusCard />);
      await screen.findByText('System Status');
      expect(screen.queryByText('FIPS mode')).toBeNull();
      expect(screen.queryByText('Not available on this platform')).toBeNull();
    } finally {
      win.rigrun = prevRigrun;
      writeShowExperimentalFeatures(true);
    }
  });

  it('V5: encrypted-chat-files states that memory/vectors.json and uploaded files are stored in plain text in registry, OPEN-WORK, and release notes', () => {
    const enc = getFeature('encrypted-chat-files');
    expect(enc).toBeDefined();
    expect(enc?.tier).toBe('core');
    expect(enc?.limit).toMatch(/chat\/\*\.json/i);
    expect(enc?.limit).toMatch(/memory\/vectors\.json/i);
    expect(enc?.limit).toMatch(/plain text/i);
    expect(enc?.openWork).not.toBeNull();
    expect(enc?.openWork?.anchor).toMatch(/^open-work-\d+-/);

    const openWork = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'OPEN-WORK.md'), 'utf8');
    expect(openWork).toContain(enc!.openWork!.anchor);
    expect(openWork).toContain('memory/vectors.json');
    expect(openWork).toContain('Core (known limit)');

    const notes = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'RELEASE-NOTES-0.3.0.md'), 'utf8');
    expect(notes).toContain('memory/vectors.json');
    expect(notes).toMatch(/plain text/i);
  });
});
