// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

/** True when the app is built with NEXT_PUBLIC_DEMO_MODE=true (GitHub Pages demo). */
export const DEMO_MODE = process.env.NEXT_PUBLIC_DEMO_MODE === 'true';
