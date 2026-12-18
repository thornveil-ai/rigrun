// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';

// ---------------------------------------------------------------------------
// Animated Dialog Primitives
//
// Reusable building blocks for dialog/modal animations:
//   - AnimatedOverlay:       Backdrop that fades in/out (150ms)
//   - AnimatedDialogContent: Dialog panel that scales from 0.97->1.0 with
//                             opacity 0->1 using a 150ms spring transition
//
// Both respect `prefers-reduced-motion`: when the user has requested reduced
// motion, children render immediately without animation.
// ---------------------------------------------------------------------------

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);

  useEffect(() => {
    const mql = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(mql.matches);
    const handler = (e: MediaQueryListEvent) => setReduced(e.matches);
    mql.addEventListener('change', handler);
    return () => mql.removeEventListener('change', handler);
  }, []);

  return reduced;
}

// ---------------------------------------------------------------------------
// AnimatedOverlay
// ---------------------------------------------------------------------------

interface AnimatedOverlayProps {
  children?: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  onClick?: (e: React.MouseEvent) => void;
  /** aria-hidden for the backdrop element */
  ariaHidden?: boolean;
}

export const AnimatedOverlay = React.memo(function AnimatedOverlay({
  children,
  className,
  style,
  onClick,
  ariaHidden = true,
}: AnimatedOverlayProps) {
  const reducedMotion = useReducedMotion();

  if (reducedMotion) {
    return (
      <div className={className} style={style} onClick={onClick} aria-hidden={ariaHidden}>
        {children}
      </div>
    );
  }

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.15 }}
      className={className}
      style={style}
      onClick={onClick}
      aria-hidden={ariaHidden}
    >
      {children}
    </motion.div>
  );
});

// ---------------------------------------------------------------------------
// AnimatedDialogContent
// ---------------------------------------------------------------------------

interface AnimatedDialogContentProps {
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  /** Forwarded ref for focus trap, etc. */
  dialogRef?: React.Ref<HTMLDivElement>;
  role?: string;
  ariaModal?: boolean;
  ariaLabel?: string;
  tabIndex?: number;
}

export const AnimatedDialogContent = React.memo(function AnimatedDialogContent({
  children,
  className,
  style,
  dialogRef,
  role,
  ariaModal,
  ariaLabel,
  tabIndex,
}: AnimatedDialogContentProps) {
  const reducedMotion = useReducedMotion();

  if (reducedMotion) {
    return (
      <div
        ref={dialogRef}
        className={className}
        style={style}
        role={role}
        aria-modal={ariaModal}
        aria-label={ariaLabel}
        tabIndex={tabIndex}
      >
        {children}
      </div>
    );
  }

  return (
    <motion.div
      ref={dialogRef}
      initial={{ opacity: 0, scale: 0.97 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.97 }}
      transition={{ type: 'spring', duration: 0.15, bounce: 0 }}
      className={className}
      style={style}
      role={role}
      aria-modal={ariaModal}
      aria-label={ariaLabel}
      tabIndex={tabIndex}
    >
      {children}
    </motion.div>
  );
});

// ---------------------------------------------------------------------------
// AnimatedDialogWrapper
//
// Convenience wrapper that combines AnimatePresence with show/hide logic.
// Use this when you want to conditionally render a dialog with enter/exit
// animations. Pass `show` prop to control visibility.
// ---------------------------------------------------------------------------

interface AnimatedDialogWrapperProps {
  show: boolean;
  children: React.ReactNode;
}

export const AnimatedDialogWrapper = React.memo(function AnimatedDialogWrapper({
  show,
  children,
}: AnimatedDialogWrapperProps) {
  return <AnimatePresence>{show && children}</AnimatePresence>;
});
