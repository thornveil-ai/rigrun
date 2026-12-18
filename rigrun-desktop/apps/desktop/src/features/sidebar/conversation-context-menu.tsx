// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useFolderStore } from './folderStore';
import { useProjectStore } from '@/stores/projectStore';
import { useAuth } from '@/hooks/useAuth';
import { useModalEscape, useModalLayer } from '@/hooks/use-modal-layer';
import { useRovingMenuFocus } from '@/hooks/useRovingMenuFocus';
import { useTranslation } from '@/lib/use-translation';
import {
  canExport,
  canShare,
  canDelete,
  canUseAsTemplate,
  type UserPermissions,
  type UserRole,
} from '@/lib/classification-guard';

// ---------------------------------------------------------------------------
// ConversationContextMenu
//
// Right-click / three-dot context menu for a conversation item. Rendered via
// a portal to document.body so it can overflow the sidebar bounds. Supports
// Pin/Unpin, Archive, Rename, and Delete (with confirmation step).
// ---------------------------------------------------------------------------

export interface ContextMenuAction {
  type: 'pin' | 'unpin' | 'archive' | 'unarchive' | 'rename' | 'delete' | 'move-to-folder' | 'move-to-project' | 'export' | 'share' | 'use-as-template';
  folderId?: string;
  projectId?: string | null;
}

interface ConversationContextMenuProps {
  conversationId: string;
  isPinned: boolean;
  isArchived: boolean;
  position: { x: number; y: number };
  onAction: (action: ContextMenuAction) => void;
  onClose: () => void;
}

interface MenuItem {
  label: string;
  action: ContextMenuAction['type'];
  destructive?: boolean;
  icon: React.ReactNode;
  /**
   * The key that already does this, for the rows where one exists.
   *
   * `use-keyboard-navigation.ts` binds `s` to pin/unpin the focused
   * conversation and Delete/Backspace to the two-press delete. Both work,
   * both are tested, and until now nothing in the interface said so -- the
   * row menu is where a person goes to pin or delete with the mouse, and it
   * is where the keyboard way should be learnable.
   *
   * OPTIONAL, AND ONLY FOR THE KEYS THAT EXIST. Rename, Archive, Export,
   * Share and Use as template have no binding and therefore no hint. A menu
   * that advertises a key which does nothing is a control that renders and
   * does nothing wearing different clothes.
   */
  shortcut?: string;
}

export const ConversationContextMenu = React.memo(function ConversationContextMenu({
  conversationId,
  isPinned,
  isArchived,
  position,
  onAction,
  onClose,
}: ConversationContextMenuProps) {
  const { t } = useTranslation('sidebar');
  const menuRef = useRef<HTMLDivElement>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showFolderSubmenu, setShowFolderSubmenu] = useState(false);
  const [showProjectSubmenu, setShowProjectSubmenu] = useState(false);
  // A REF, not state: which item is active is a fact about the DOM (which
  // element holds focus and which carries tabIndex 0), and nothing renders
  // differently because of it. Holding it in state made three effects call
  // setState synchronously, which `react-hooks/set-state-in-effect` refuses
  // and which would have re-rendered the menu on every arrow key for no
  // visible change.

  // FINISH.md P0-270. This component declared `role="menu"` and had no
  // keyboard operation at all beyond Escape: no arrows, no roving tabindex,
  // and nothing ever moved focus into it. That last part is not only an
  // accessibility gap — it is why P3-435's fix to `use-keyboard-navigation.ts`
  // did NOT actually stop the sidebar claiming this menu's keys.
  //
  // MEASURED, not argued: the menu opens from `handleMenuButtonClick` on a
  // button that lives INSIDE the `role="option"` conversation row
  // (`conversation-item.tsx:369`, inside the row opened at :219). Clicking a
  // native button focuses it, so with the menu open `document.activeElement`
  // is that button, and the sidebar's ownership predicate —
  // `target.closest('[role="option"][data-conversation-id]')` — walks up from
  // the button and finds the ROW. It returns true. So ArrowDown still moved
  // the list behind the open menu, `s` still toggled a pin, and Delete still
  // armed a delete. P3-435 only fixed the case where focus was already inside
  // the menu, and nothing in the product ever put it there.
  //
  // Two independent guards, because they fail in different ways:
  //   1. the menu is a modal LAYER, so every window-level handler that asks
  //      `isModalOpen()` stands down while it is open (the precedent is
  //      `toggle-menu.tsx:129`, the composer's own menu);
  //   2. the menu takes real DOM FOCUS, so the focus-owner predicate is true
  //      about the DOM rather than true by luck.
  // Guard 1 alone would leave the menu unoperable; guard 2 alone would fail
  // any window handler that does not consult the focus owner.
  const modalLayer = useModalLayer(true);

  /**
   * FINISH.md P0-291. The roving tabindex, the invoker restore and the focus
   * rescue were written out here AND, separately, in
   * `features/chat/components/toggle-menu.tsx`. Two copies of one mechanism,
   * which is how a fix lands in one file and is believed of both ([[P3-435]]).
   *
   * They had already diverged when this was lifted: that menu selected
   * `[data-menu-item="<scope>"]` and excluded disabled rows, this one
   * selected `[role="menuitem"]` and excluded nothing. The selector stays
   * here because it is a fact about this menu's markup; the disabled filter
   * moved INTO the hook, which is a real behaviour change for this menu and
   * the right one -- focusing an inert row is a dead end with no way to act.
   */

  const folders = useFolderStore((s) => s.folders);
  // Subscribe to the raw Map reference (stable) then derive the filtered list
  // via useMemo. Selecting `Array.from(...).filter(...)` directly returns a
  // new array on every render, which trips Zustand's "snapshot changed"
  // detector and causes an infinite re-render. Got me a Maximum update depth
  // exceeded crash trapped only by the ErrorBoundary in production.
  const projectsMap = useProjectStore((s) => s.projects);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);
  const projects = useMemo(
    () => Array.from(projectsMap.values()).filter((p) => !p.archived_at),
    [projectsMap],
  );
  const { focusItem, handleKeyDown: handleMenuKeyDown } = useRovingMenuFocus({
    containerRef: menuRef,
    itemSelector: () => '[role="menuitem"]',
    itemSetKeys: [showFolderSubmenu, showProjectSubmenu, folders.length, projects.length],
    onDismiss: onClose,
  });
  // Lazy-fetch on mount: the project store is otherwise only populated when
  // the user explicitly opens the Projects dashboard. Without this, the
  // "Move to Project" submenu silently never appears for anyone who hasn't
  // visited that tab — the conditional `projects.length > 0` evaluates
  // against an empty Map. Fire-and-forget; idempotent on the store side.
  useEffect(() => {
    if (projectsMap.size === 0) {
      fetchProjects().catch(() => {});
    }
  }, [projectsMap.size, fetchProjects]);

  // W5-ExportShare: SIDE-H01 -- RBAC-based menu item filtering
  const { session } = useAuth();
  const userPermissions = useMemo((): UserPermissions => ({
    // FINISH.md P3-125 (5). This defaulted to 'admin', so RBAC on this menu
    // could not fail: an ABSENT session resolved to the highest role in the
    // system, and the `-no-auth` launcher resolved to it as well, which meant
    // both reachable branches returned true and every gate below was a
    // decoration. A missing role is not a grant.
    //
    // 'user' rather than 'viewer' because that is what this machine's owner
    // actually is when no session exists, and it is BEHAVIOUR-PRESERVING for
    // that case: canExport/canShare/canDelete/canUseAsTemplate are all called
    // here with no owner id, and 'user' answers true for every one of them on
    // its own content. What changes is only the case the old default got
    // wrong -- a role nobody established no longer claims administrator.
    role: (session?.role as UserRole) ?? 'user',
    userId: session?.userId ?? '',
    clearance: undefined,
  }), [session]);

  // Close on click outside
  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose();
      }
    }

    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [onClose]);

  // Escape: close the open submenu first, then the menu.
  //
  // This used to be a bare `document` keydown listener that called
  // `preventDefault()` on EVERY Escape it saw, which is the pattern the modal
  // layer registry exists to retire (P3-148/P3-169): a dialog opened above
  // this menu would have had its Escape answered here first. Scoped to the
  // topmost layer now, like every other dismissable surface in the app.
  const handleEscape = useCallback(() => {
    if (showFolderSubmenu) {
      setShowFolderSubmenu(false);
    } else if (showProjectSubmenu) {
      setShowProjectSubmenu(false);
    } else {
      onClose();
    }
  }, [showFolderSubmenu, showProjectSubmenu, onClose]);

  useModalEscape(true, handleEscape, modalLayer);





  // Adjust position to stay within viewport
  useEffect(() => {
    if (!menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;

    if (rect.right > viewportW) {
      menuRef.current.style.left = `${viewportW - rect.width - 8}px`;
    }
    if (rect.bottom > viewportH) {
      menuRef.current.style.top = `${viewportH - rect.height - 8}px`;
    }
  }, [position]);

  const handleItemClick = useCallback(
    (action: ContextMenuAction['type']) => {
      if (action === 'delete' && !confirmDelete) {
        setConfirmDelete(true);
        return;
      }
      onAction({ type: action });
      onClose();
    },
    [confirmDelete, onAction, onClose],
  );

  const handleMoveToFolder = useCallback(
    (folderId: string) => {
      onAction({ type: 'move-to-folder', folderId });
      onClose();
    },
    [onAction, onClose],
  );

  const handleMoveToProject = useCallback(
    (projectId: string | null) => {
      onAction({ type: 'move-to-project', projectId });
      onClose();
    },
    [onAction, onClose],
  );

  const allItems: MenuItem[] = [
    {
      label: isPinned ? t('contextMenu.unpin') : t('contextMenu.pin'),
      action: isPinned ? 'unpin' : 'pin',
      // use-keyboard-navigation.ts: `s` or `S` on the focused row.
      shortcut: 'S',
      icon: (
        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d={isPinned
              ? 'M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728L5.636 5.636m12.728 12.728L5.636 5.636'
              : 'M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z'
            }
          />
        </svg>
      ),
    },
    {
      label: isArchived ? t('contextMenu.unarchive') : t('contextMenu.archive'),
      action: isArchived ? 'unarchive' : 'archive',
      icon: (
        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4"
          />
        </svg>
      ),
    },
    {
      label: t('contextMenu.rename'),
      action: 'rename',
      icon: (
        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
          />
        </svg>
      ),
    },
    {
      label: t('contextMenu.export'),
      action: 'export',
      icon: (
        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
          />
        </svg>
      ),
    },
    {
      label: t('contextMenu.share'),
      action: 'share',
      icon: (
        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M8.684 13.342C8.886 12.938 9 12.482 9 12c0-.482-.114-.938-.316-1.342m0 2.684a3 3 0 110-2.684m0 2.684l6.632 3.316m-6.632-6l6.632-3.316m0 0a3 3 0 105.367-2.684 3 3 0 00-5.367 2.684zm0 9.316a3 3 0 105.368 2.684 3 3 0 00-5.368-2.684z"
          />
        </svg>
      ),
    },
    {
      label: t('contextMenu.useAsTemplate'),
      action: 'use-as-template',
      icon: (
        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M4 5a1 1 0 011-1h14a1 1 0 011 1v2a1 1 0 01-1 1H5a1 1 0 01-1-1V5zM4 13a1 1 0 011-1h6a1 1 0 011 1v6a1 1 0 01-1 1H5a1 1 0 01-1-1v-6zM16 13a1 1 0 011-1h2a1 1 0 011 1v6a1 1 0 01-1 1h-2a1 1 0 01-1-1v-6z"
          />
        </svg>
      ),
    },
    {
      label: confirmDelete ? t('contextMenu.confirmDelete') : t('contextMenu.delete'),
      action: 'delete',
      destructive: true,
      // use-keyboard-navigation.ts: Delete or Backspace, twice within two
      // seconds. The hint names the key, not the confirmation -- P0-283
      // already announces the armed window in a live region naming the
      // conversation, which is where an explanation belongs.
      shortcut: 'Del',
      icon: (
        <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
          />
        </svg>
      ),
    },
  ];

  const items = useMemo(() => {
    return allItems.filter((item) => {
      switch (item.action) {
        case 'export':
          return canExport(userPermissions);
        case 'share':
          return canShare(userPermissions);
        case 'delete':
          return canDelete(userPermissions);
        case 'use-as-template':
          return canUseAsTemplate(userPermissions);
        case 'pin':
        case 'unpin':
        case 'archive':
        case 'unarchive':
        case 'rename':
          return userPermissions.role !== 'viewer' || item.action === 'pin' || item.action === 'unpin';
        default:
          return true;
      }
    });
  }, [allItems, userPermissions]);

  const menu = (
    <div
      ref={menuRef}
      className="dropdown-enter fixed z-[9999] min-w-[180px] overflow-hidden rounded-lg py-1 shadow-large"
      style={{
        left: position.x,
        top: position.y,
        backgroundColor: 'var(--c-bg-surface)',
        border: '1px solid var(--c-border)',
      }}
      role="menu"
      aria-label={t('contextMenu.conversationActions')}
      data-conversation-id={conversationId}
      onKeyDown={handleMenuKeyDown}
    >
      {/* Move to Folder (submenu) */}
      {folders.length > 0 && (
        <div className="relative">
          <button
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={showFolderSubmenu}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors focus-visible:outline-none rr-hover-bg"
            style={{ color: 'var(--c-text-primary)' }}
            onClick={() => {
              setShowFolderSubmenu(!showFolderSubmenu);
              setShowProjectSubmenu(false);
            }}
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"
              />
            </svg>
            <span>{t('contextMenu.moveToFolder')}</span>
            <svg
              className={`ml-auto h-3 w-3 transition-transform ${showFolderSubmenu ? 'rotate-90' : ''}`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
          </button>

          {showFolderSubmenu && (
            <div
              className="py-1"
              style={{ backgroundColor: 'var(--c-bg-primary)' }}
              role="menu"
              aria-label={t('contextMenu.selectFolder')}
            >
              {folders.map((folder) => (
                <button
                  key={folder.id}
                  type="button"
                  role="menuitem"
                  className="flex w-full items-center gap-2 px-5 py-1.5 text-xs transition-colors focus-visible:outline-none rr-hover-bg"
                  style={{ color: 'var(--c-text-primary)' }}
                  onClick={() => handleMoveToFolder(folder.id)}
                >
                  <div
                    className="h-2.5 w-2.5 rounded"
                    style={{ backgroundColor: folder.color }}
                  />
                  <span className="truncate">{folder.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Move to Project (submenu) */}
      {projects.length > 0 && (
        <div className="relative">
          <button
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={showProjectSubmenu}
            className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors focus-visible:outline-none rr-hover-bg"
            style={{ color: 'var(--c-text-primary)' }}
            onClick={() => {
              setShowProjectSubmenu(!showProjectSubmenu);
              setShowFolderSubmenu(false);
            }}
          >
            <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
                d="M4 6a1 1 0 011-1h4a1 1 0 011 1v2a1 1 0 01-1 1H5a1 1 0 01-1-1V6zM4 16a1 1 0 011-1h4a1 1 0 011 1v2a1 1 0 01-1 1H5a1 1 0 01-1-1v-2zM4 10a1 1 0 011-1h4a1 1 0 011 1v2a1 1 0 01-1 1H5a1 1 0 01-1-1v-2z"
              />
            </svg>
            <span>{t('contextMenu.moveToProject')}</span>
            <svg
              className={`ml-auto h-3 w-3 transition-transform ${showProjectSubmenu ? 'rotate-90' : ''}`}
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
            </svg>
          </button>

          {showProjectSubmenu && (
            <div
              className="py-1"
              style={{ backgroundColor: 'var(--c-bg-primary)' }}
              role="menu"
              aria-label={t('contextMenu.selectProject')}
            >
              <button
                type="button"
                role="menuitem"
                className="flex w-full items-center gap-2 px-5 py-1.5 text-xs transition-colors focus-visible:outline-none rr-hover-bg"
                style={{ color: 'var(--c-text-primary)' }}
                onClick={() => handleMoveToProject(null)}
              >
                <span className="italic opacity-70">{t('contextMenu.noProject')}</span>
              </button>
              {projects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  role="menuitem"
                  className="flex w-full items-center gap-2 px-5 py-1.5 text-xs transition-colors focus-visible:outline-none rr-hover-bg"
                  style={{ color: 'var(--c-text-primary)' }}
                  onClick={() => handleMoveToProject(project.id)}
                >
                  <div
                    className="h-2.5 w-2.5 rounded-full"
                    style={{ backgroundColor: project.color }}
                  />
                  <span className="truncate">{project.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* DUMB-USER I1: visual separator before standard items when one of
          the Move-to-* submenus was rendered, and another before the
          destructive Delete entry so it can't be hit by accident. */}
      {(folders.length > 0 || projects.length > 0) && (
        <div
          role="separator"
          className="my-1"
          style={{ borderTop: '1px solid var(--c-border)' }}
        />
      )}

      {/* Standard menu items */}
      {items.map((item, idx) => {
        const prev = items[idx - 1];
        const needsSeparatorBefore = item.destructive && prev && !prev.destructive;
        return (
          <React.Fragment key={item.action}>
            {needsSeparatorBefore && (
              <div
                role="separator"
                className="my-1"
                style={{ borderTop: '1px solid var(--c-border)' }}
              />
            )}
            <button
              type="button"
              role="menuitem"
              className="flex w-full items-center gap-2 px-3 py-1.5 text-xs transition-colors focus-visible:outline-none"
              style={{
                color: item.destructive ? 'var(--c-danger)' : 'var(--c-text-primary)',
              }}
              onClick={() => handleItemClick(item.action)}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = item.destructive
                  ? 'color-mix(in srgb, var(--c-danger) 12%, transparent)'
                  : 'var(--c-bg-hover)';
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = 'transparent';
              }}
            >
              {item.icon}
              <span>{item.label}</span>
              {item.shortcut && (
                // `aria-hidden`: the key is already in the button's own
                // accessible name for anyone navigating by keyboard, and a
                // screen reader reading "Pin S" as two words is noise. This
                // is a visual affordance for someone using the mouse who
                // would rather not be.
                <span
                  aria-hidden="true"
                  className="ml-auto pl-3 text-[10px] font-medium tabular-nums"
                  style={{ color: 'var(--c-text-secondary)', opacity: 0.8 }}
                >
                  {item.shortcut}
                </span>
              )}
            </button>
          </React.Fragment>
        );
      })}
    </div>
  );

  return createPortal(menu, document.body);
});