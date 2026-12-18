'use client';

// Demo mount points.
//
// layout.tsx renders these three unconditionally, and each one is a no-op
// unless NEXT_PUBLIC_DEMO_MODE is set.
//
// This file used to be three functions returning null, above a comment saying
// the GitHub Pages demo build "regenerates this file" and that it was
// gitignored. Neither was true: the file is tracked, no generator exists
// anywhere in the repo, and .github/workflows/deploy-demo.yml simply runs
// `next build` with NEXT_PUBLIC_DEMO_MODE=true. So the published demo shipped
// with no badge, no welcome modal, and — because nothing imported
// app/demo-init at all — no fetch interceptor either, which means it was
// calling a backend that does not exist for a visitor.
//
// The imports are static and unconditional on purpose. DEMO_MODE is a
// compile-time constant, so a normal build renders null here, but the modules
// stay part of the graph in every build and the reachability crawl can see
// them. Wiring that only exists in one build configuration is wiring nobody
// checks.
import { DEMO_MODE } from '@/lib/demo-mode';
import { DemoInit } from '@/app/demo-init';
import { DemoBadge } from '@/components/demo-badge';
import { DemoWelcomeModal } from '@/components/demo-welcome-modal';

export function DemoInitMount() {
  return DEMO_MODE ? <DemoInit /> : null;
}

export function DemoBadgeMount() {
  return DEMO_MODE ? <DemoBadge /> : null;
}

export function DemoWelcomeModalMount() {
  return DEMO_MODE ? <DemoWelcomeModal /> : null;
}
