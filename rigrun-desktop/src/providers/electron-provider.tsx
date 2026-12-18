// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
// FINISH.md P3-109. The native menu, the tray and the `rigrun://` protocol all
// send into the renderer and nothing listened. This provider is the host
// because it is the one component rendered on EVERY route whose subject is
// already the Electron bridge -- `layout.tsx` renders it around `{children}`,
// so a menu item works on `/artifacts` as well as on the chat surface.
import { MenuNavigation } from '@/components/menu-navigation';

interface ElectronContextType {
  isElectron: boolean;
  platform: string;
}

const ElectronContext = createContext<ElectronContextType>({
  isElectron: false,
  platform: 'web',
});

export function ElectronProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<ElectronContextType>({
    isElectron: false,
    platform: 'web',
  });

  useEffect(() => {
    const isElectron = typeof window !== 'undefined' && 'rigrun' in window;
    setState({
      isElectron,
      platform: isElectron ? window.rigrun!.platform : 'web',
    });
  }, []);

  return (
    <ElectronContext.Provider value={state}>
      <MenuNavigation />
      {children}
    </ElectronContext.Provider>
  );
}

export function useElectronContext() {
  return useContext(ElectronContext);
}
