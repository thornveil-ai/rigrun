// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { DEMO_MODE } from '@/lib/demo-mode';
import { useModalEscape, useModalLayer } from '@/hooks/use-modal-layer';
import {
  isWebGPUSupported,
  initWebLLM,
  onWebLLMProgress,
  getWebLLMStatus,
} from '@/lib/demo-webllm';

type Phase = 'welcome' | 'loading' | 'ready' | 'unsupported';

export function DemoWelcomeModal() {
  if (!DEMO_MODE) return null;
  return <DemoWelcomeModalInner />;
}

function DemoWelcomeModalInner() {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>('welcome');
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState('');

  // Show modal on mount (slight delay so the app paints first)
  useEffect(() => {
    const t = setTimeout(() => setOpen(true), 300);
    return () => clearTimeout(t);
  }, []);

  // Subscribe to WebLLM progress
  useEffect(() => {
    const unsub = onWebLLMProgress((info) => {
      if (info.status === 'loading') {
        setPhase('loading');
        setProgress(info.progress);
        setMessage(info.message);
      } else if (info.status === 'ready') {
        setPhase('ready');
        setProgress(1);
      } else if (info.status === 'unsupported') {
        setPhase('unsupported');
      }
    });
    return unsub;
  }, []);

  // Check WebGPU on mount
  useEffect(() => {
    if (!isWebGPUSupported()) {
      setPhase('unsupported');
    }
    // If already loading/ready (e.g. cached), reflect that
    const current = getWebLLMStatus();
    if (current.status === 'ready') setPhase('ready');
    else if (current.status === 'loading') setPhase('loading');
  }, []);

  const handleLoadModel = useCallback(() => {
    setPhase('loading');
    initWebLLM();
  }, []);

  const handleDismiss = useCallback(() => {
    setOpen(false);
  }, []);

  const dialogRef = useRef<HTMLDivElement>(null);

  // FINISH.md P3-180. This was a raw `document.addEventListener('keydown')`
  // that answered Escape whenever `open` was true, with no idea whether
  // anything was stacked above it -- the shape [[P0-91]], [[P3-148]] and
  // [[P3-49]] are three coats of. `useModalLayer` registers this dialog in the
  // one stack every global handler consults, and `useModalEscape` answers
  // Escape only while this is the TOP of it, so a dialog opened over this one
  // takes the key and this one keeps its state.
  //
  // `useModalLayer` rather than `useFocusTrap`: this modal focuses its own
  // container and has no trap, and registering twice would put it at two
  // depths in the stack. One modal, one layer.
  const modalLayer = useModalLayer(open);
  useModalEscape(open, handleDismiss, modalLayer);

  // Auto-focus the dialog container when it opens
  useEffect(() => {
    if (open && dialogRef.current) {
      dialogRef.current.focus();
    }
  }, [open]);

  if (!open) return null;

  const pct = Math.round(progress * 100);

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 10000,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: 'rgba(0, 0, 0, 0.6)',
        backdropFilter: 'blur(6px)',
        animation: 'fadeIn 0.3s ease',
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) handleDismiss();
      }}
      role="dialog"
      aria-modal="true"
      aria-label="Welcome to RigRun"
    >
      <style>{`
        @keyframes fadeIn { from { opacity: 0; } to { opacity: 1; } }
        @keyframes slideUp { from { opacity: 0; transform: translateY(20px); } to { opacity: 1; transform: translateY(0); } }
        @keyframes shimmer { 0% { transform: translateX(-100%); } 100% { transform: translateX(100%); } }
      `}</style>

      <div
        ref={dialogRef}
        tabIndex={-1}
        style={{
          width: '100%',
          maxWidth: 480,
          margin: '0 16px',
          borderRadius: 16,
          backgroundColor: 'var(--c-bg-secondary, #1a1a2e)',
          border: '1px solid var(--c-border, rgba(255,255,255,0.1))',
          boxShadow: '0 24px 80px rgba(0,0,0,0.5)',
          padding: '32px 28px 24px',
          animation: 'slideUp 0.4s ease',
          overflow: 'hidden',
          outline: 'none',
        }}
      >
        {/* Logo / brand mark */}
        <div style={{ textAlign: 'center', marginBottom: 20 }}>
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 56,
              height: 56,
              borderRadius: 14,
              background: 'linear-gradient(135deg, var(--c-accent, #6366f1), #8b5cf6)',
              marginBottom: 12,
              fontSize: 28,
              fontWeight: 700,
              color: '#fff',
              letterSpacing: '-0.02em',
            }}
          >
            R
          </div>
          <h2
            style={{
              margin: 0,
              fontSize: 22,
              fontWeight: 700,
              color: 'var(--c-text-primary, #fff)',
              letterSpacing: '-0.01em',
            }}
          >
            Welcome to RigRun
          </h2>
          <p
            style={{
              margin: '8px 0 0',
              fontSize: 14,
              color: 'var(--c-text-secondary, rgba(255,255,255,0.6))',
              lineHeight: 1.5,
            }}
          >
            A secure, local-first AI assistant with intelligent model routing,
            artifacts, research tools, and full customization.
          </p>
        </div>

        {/* Feature highlights */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: 8,
            marginBottom: 20,
          }}
        >
          {[
            ['Multi-model routing', 'Auto-selects the best model for each query'],
            ['Rich artifacts', 'Code, diagrams, HTML — rendered live'],
            ['Deep research', 'Web search with cited, structured reports'],
            ['Fully local', 'Your data stays on your machine'],
          ].map(([title, desc]) => (
            <div
              key={title}
              style={{
                padding: '10px 12px',
                borderRadius: 10,
                backgroundColor: 'var(--c-bg-tertiary, rgba(255,255,255,0.04))',
                border: '1px solid var(--c-border, rgba(255,255,255,0.06))',
              }}
            >
              <div
                style={{
                  fontSize: 12,
                  fontWeight: 600,
                  color: 'var(--c-text-primary, #fff)',
                  marginBottom: 2,
                }}
              >
                {title}
              </div>
              <div
                style={{
                  fontSize: 11,
                  color: 'var(--c-text-secondary, rgba(255,255,255,0.5))',
                  lineHeight: 1.4,
                }}
              >
                {desc}
              </div>
            </div>
          ))}
        </div>

        {/* Divider */}
        <div
          style={{
            height: 1,
            backgroundColor: 'var(--c-border, rgba(255,255,255,0.08))',
            margin: '0 -28px 20px',
          }}
        />

        {/* WebLLM section */}
        {phase === 'welcome' && (
          <div style={{ textAlign: 'center' }}>
            <p
              style={{
                margin: '0 0 16px',
                fontSize: 13,
                color: 'var(--c-text-secondary, rgba(255,255,255,0.6))',
                lineHeight: 1.5,
              }}
            >
              This demo can run a real AI model (Qwen3 0.6B) directly in your
              browser via WebGPU. Download is ~370 MB and cached for future
              visits.
            </p>
            <div style={{ display: 'flex', gap: 10, justifyContent: 'center' }}>
              <button
                onClick={handleLoadModel}
                style={{
                  padding: '10px 20px',
                  borderRadius: 10,
                  border: 'none',
                  background: 'linear-gradient(135deg, var(--c-accent, #6366f1), #8b5cf6)',
                  color: '#fff',
                  fontSize: 14,
                  fontWeight: 600,
                  cursor: 'pointer',
                  transition: 'transform 0.15s, box-shadow 0.15s',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.transform = 'translateY(-1px)';
                  e.currentTarget.style.boxShadow = '0 4px 20px rgba(99,102,241,0.4)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.transform = '';
                  e.currentTarget.style.boxShadow = '';
                }}
              >
                Load AI Model
              </button>
              <button
                onClick={handleDismiss}
                style={{
                  padding: '10px 20px',
                  borderRadius: 10,
                  border: '1px solid var(--c-border, rgba(255,255,255,0.15))',
                  background: 'transparent',
                  color: 'var(--c-text-secondary, rgba(255,255,255,0.6))',
                  fontSize: 14,
                  fontWeight: 500,
                  cursor: 'pointer',
                  transition: 'background-color 0.15s',
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.05)';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = 'transparent';
                }}
              >
                Skip for now
              </button>
            </div>
            <p
              style={{
                margin: '12px 0 0',
                fontSize: 11,
                color: 'var(--c-text-tertiary, rgba(255,255,255,0.35))',
              }}
            >
              Without the model, you&apos;ll explore pre-built conversations with
              scripted responses.
            </p>
          </div>
        )}

        {phase === 'loading' && (
          <div style={{ textAlign: 'center' }}>
            <p
              style={{
                margin: '0 0 12px',
                fontSize: 14,
                fontWeight: 600,
                color: 'var(--c-text-primary, #fff)',
              }}
            >
              Downloading AI Model... {pct}%
            </p>
            {/* Progress bar */}
            <div
              style={{
                height: 6,
                borderRadius: 3,
                backgroundColor: 'var(--c-bg-tertiary, rgba(255,255,255,0.08))',
                overflow: 'hidden',
                marginBottom: 10,
              }}
            >
              <div
                style={{
                  height: '100%',
                  width: `${pct}%`,
                  borderRadius: 3,
                  background: 'linear-gradient(90deg, var(--c-accent, #6366f1), #8b5cf6)',
                  transition: 'width 0.3s ease',
                  position: 'relative',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    background: 'linear-gradient(90deg, transparent, rgba(255,255,255,0.3), transparent)',
                    animation: 'shimmer 1.5s infinite',
                  }}
                />
              </div>
            </div>
            <p
              style={{
                margin: '0 0 16px',
                fontSize: 11,
                color: 'var(--c-text-tertiary, rgba(255,255,255,0.4))',
                maxWidth: 360,
                marginLeft: 'auto',
                marginRight: 'auto',
                lineHeight: 1.4,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {message || 'Fetching model weights...'}
            </p>
            <button
              onClick={handleDismiss}
              style={{
                padding: '8px 20px',
                borderRadius: 10,
                border: '1px solid var(--c-border, rgba(255,255,255,0.15))',
                background: 'transparent',
                color: 'var(--c-text-secondary, rgba(255,255,255,0.6))',
                fontSize: 13,
                fontWeight: 500,
                cursor: 'pointer',
                transition: 'background-color 0.15s',
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = 'rgba(255,255,255,0.05)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = 'transparent';
              }}
            >
              Continue to demo — download continues in background
            </button>
          </div>
        )}

        {phase === 'ready' && (
          <div style={{ textAlign: 'center' }}>
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 8,
                padding: '8px 16px',
                borderRadius: 10,
                backgroundColor: 'rgba(16, 185, 129, 0.1)',
                border: '1px solid rgba(16, 185, 129, 0.2)',
                marginBottom: 16,
              }}
            >
              <div
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: '50%',
                  backgroundColor: '#10b981',
                }}
              />
              <span
                style={{
                  fontSize: 13,
                  fontWeight: 600,
                  color: '#10b981',
                }}
              >
                AI Model Ready
              </span>
            </div>
            <p
              style={{
                margin: '0 0 16px',
                fontSize: 13,
                color: 'var(--c-text-secondary, rgba(255,255,255,0.6))',
                lineHeight: 1.5,
              }}
            >
              Qwen3 0.6B is loaded and running in your browser. All messages
              will be processed by the real AI model — no server needed.
            </p>
            <button
              onClick={handleDismiss}
              style={{
                padding: '10px 24px',
                borderRadius: 10,
                border: 'none',
                background: 'linear-gradient(135deg, #10b981, #059669)',
                color: '#fff',
                fontSize: 14,
                fontWeight: 600,
                cursor: 'pointer',
                transition: 'transform 0.15s, box-shadow 0.15s',
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.transform = 'translateY(-1px)';
                e.currentTarget.style.boxShadow = '0 4px 20px rgba(16,185,129,0.4)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.transform = '';
                e.currentTarget.style.boxShadow = '';
              }}
            >
              Start Chatting
            </button>
          </div>
        )}

        {phase === 'unsupported' && (
          <div style={{ textAlign: 'center' }}>
            <p
              style={{
                margin: '0 0 8px',
                fontSize: 13,
                color: 'var(--c-text-secondary, rgba(255,255,255,0.6))',
                lineHeight: 1.5,
              }}
            >
              Your browser doesn&apos;t support WebGPU, so the in-browser AI
              model isn&apos;t available. You can still explore all of
              RigRun&apos;s features with our pre-built demo conversations.
            </p>
            <p
              style={{
                margin: '0 0 16px',
                fontSize: 11,
                color: 'var(--c-text-tertiary, rgba(255,255,255,0.35))',
              }}
            >
              WebGPU is supported in Chrome 113+, Edge 113+, and Firefox 141+.
            </p>
            <button
              onClick={handleDismiss}
              style={{
                padding: '10px 24px',
                borderRadius: 10,
                border: 'none',
                background: 'linear-gradient(135deg, var(--c-accent, #6366f1), #8b5cf6)',
                color: '#fff',
                fontSize: 14,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Explore Demo
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
