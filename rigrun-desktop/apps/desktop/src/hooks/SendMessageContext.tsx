// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { createContext, useContext, type ReactNode } from 'react';
import { useSendMessage, type UseSendMessageReturn } from './useSendMessage';
export { buildProvisionalTitle, markProvisionalTitle } from './useSendMessage';

// ---------------------------------------------------------------------------
// SendMessageContext
//
// Provides a single, stable useSendMessage() instance to the entire component
// tree. This prevents individual MessageBubble components from owning their
// own streaming infrastructure (useStreamingChat → SSEClient), which would be
// destroyed when bubbles unmount during message-list re-renders (e.g. on
// regeneration). BUG-015 fix.
// ---------------------------------------------------------------------------

const SendMessageContext = createContext<UseSendMessageReturn | null>(null);

export function SendMessageProvider({ children }: { children: ReactNode }) {
  const value = useSendMessage();
  return (
    <SendMessageContext.Provider value={value}>
      {children}
    </SendMessageContext.Provider>
  );
}

export function useSendMessageContext(): UseSendMessageReturn {
  const ctx = useContext(SendMessageContext);
  if (!ctx) {
    throw new Error(
      'useSendMessageContext must be used within a <SendMessageProvider>',
    );
  }
  return ctx;
}
