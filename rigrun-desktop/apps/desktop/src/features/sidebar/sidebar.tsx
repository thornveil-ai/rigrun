// Copyright (c) 2024-2026 Jesse Morgan
// SPDX-License-Identifier: AGPL-3.0-or-later

'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { useSidebarStore, COLLAPSED_WIDTH } from '@/stores/sidebarStore';
import { useConversationStore, isEmptyConversation } from '@/stores/conversationStore';
import { useMemorySearchStore } from '@/stores/memorySearchStore';
import { useToastStore } from '@/stores/toastStore';
import { apiFetch } from '@/lib/api';
import type { Conversation } from '@rigrun/chat-engine';
import { ResizeHandle } from './resize-handle';
import { isSettingsShortcut } from './settings-shortcut';
import { SidebarHeader } from './sidebar-header';
import { SidebarNav } from './sidebar-nav';
import type { NavItem } from './sidebar-nav';
import { useProjectStore } from '@/stores/projectStore';
import { ProjectDashboard } from '@/features/projects/project-dashboard';
import { SidebarFooter } from './sidebar-footer';
import { useAuth } from '@/hooks/useAuth';
import { PinnedSection } from './pinned-section';
import { ArchivedSection } from './archived-section';
import { ConversationList } from './conversation-list';
import { SemanticSearchResults, ModeToggle } from '@/features/conversations/components/semantic-search-results';
import { CommandPalette } from './command-palette';
import { ExportDialog } from './export-dialog';
import { BulkExportDialog } from './bulk-export-dialog';
import { ImportDialog } from './import-dialog';
import { ShareDialog } from './share-dialog';
import { useShareDialogStore } from './shareDialogStore';
import { SettingsDialog } from './settings-dialog';
import { useKeyboardNavigation } from './use-keyboard-navigation';
import { useUndoDelete } from './use-undo-delete';
import { FolderTree } from './folder-tree';
import { FolderCreateDialog } from './folder-create-dialog';
import { BulkActionBar } from './bulk-action-bar';
import { useBulkSelectionStore } from './bulkSelectionStore';
import { TemplatePicker } from './template-picker';
import { ConversationSearch } from '@/features/chat/components/ConversationSearch';
import { ConversationSort } from '@/features/chat/components/ConversationSort';
import { useFolderStore } from './folderStore';
import { useTemplateStore } from './templateStore';
import { useTranslation } from '@/lib/use-translation';
import { sanitizeTextInput, stripHtmlTags } from '@rigrun/shared/sanitize';
import type { ContextMenuAction } from './conversation-context-menu';
import type { SortOption } from '@/features/chat/components/ConversationSort';

/**
 * SIDE-C03 FIX: Proper title sanitizer that strips all HTML tags, bidi/control
 * chars, zero-width characters, and limits length to 200 chars.
 * Applied at API ingestion boundary (rename commit).
 */
function sanitizeTitle(raw: string): string {
  // 1. Strip all HTML tags
  const noHtml = stripHtmlTags(raw);
  // 2. Strip control chars, bidi overrides, zero-width chars, null bytes
  const sanitized = sanitizeTextInput(noHtml);
  // 3. Limit to 200 chars
  return sanitized.slice(0, 200).trim();
}

// ---------------------------------------------------------------------------
// Sidebar
//
// Main sidebar container. Collapsible via Cmd+B, resizable via drag handle
// (200-400px), persists width to localStorage. Contains three sections:
// header, pinned conversations, and a scrollable conversation list.
// Collapsed state shows only icons at 48px width.
// ---------------------------------------------------------------------------

export const Sidebar = React.memo(function Sidebar() {
  // P0-981: the sign-out that actually ends the session, on both sides.
  const { signOut } = useAuth();
  const { t } = useTranslation('sidebar');
  const width = useSidebarStore((s) => s.width);
  const isCollapsed = useSidebarStore((s) => s.isCollapsed);
  const focusedIndex = useSidebarStore((s) => s.focusedIndex);
  const searchQuery = useSidebarStore((s) => s.searchQuery);
  const sortBy = useSidebarStore((s) => s.sortBy);
  const sortDirection = useSidebarStore((s) => s.sortDirection);

  const conversations = useConversationStore((s) => s.conversations);
  const conversationsLoading = useConversationStore((s) => s.isLoading);
  const activeConversationId = useConversationStore((s) => s.activeConversationId);
  const setActiveConversation = useConversationStore((s) => s.setActiveConversation);
  const updateConversation = useConversationStore((s) => s.updateConversation);

  const memorySearchMode = useMemorySearchStore((s) => s.searchMode);
  const setMemorySearchMode = useMemorySearchStore((s) => s.setSearchMode);
  const performSearch = useMemorySearchStore((s) => s.performSearch);
  const setMemorySearchQuery = useMemorySearchStore((s) => s.setSearchQuery);
  const clearMemorySearch = useMemorySearchStore((s) => s.clearSearch);

  // Debounced semantic search: trigger 300ms after the user stops typing
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (memorySearchMode !== 'semantic') return;

    if (debounceRef.current) clearTimeout(debounceRef.current);

    if (!searchQuery.trim()) {
      clearMemorySearch();
      return;
    }

    setMemorySearchQuery(searchQuery);
    debounceRef.current = setTimeout(() => {
      performSearch(searchQuery).catch((e) => {
        console.warn('Search failed:', e);
      });
    }, 300);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [searchQuery, memorySearchMode, performSearch, setMemorySearchQuery, clearMemorySearch]);

  // Whether to show semantic results instead of the regular conversation list
  const showSemanticResults = memorySearchMode === 'semantic' && searchQuery.trim().length > 0;

  const [isCommandPaletteOpen, setIsCommandPaletteOpen] = useState(false);
  const isSettingsOpen = useSidebarStore((s) => s.settingsOpen);
  const settingsTab = useSidebarStore((s) => s.settingsTab);
  const openSettings = useSidebarStore((s) => s.openSettings);
  const closeSettings = useSidebarStore((s) => s.closeSettings);

  // Ctrl+Shift+, opens Settings
  useEffect(() => {
    function handleSettingsShortcut(e: KeyboardEvent) {
      if (isSettingsShortcut(e)) {
        e.preventDefault();
        if (isSettingsOpen) {
          closeSettings();
        } else {
          openSettings();
        }
      }
    }
    document.addEventListener('keydown', handleSettingsShortcut);
    return () => document.removeEventListener('keydown', handleSettingsShortcut);
  }, [isSettingsOpen, openSettings, closeSettings]);

  // Folder create dialog state
  const [isFolderCreateOpen, setIsFolderCreateOpen] = useState(false);
  const [createFolderParentId, setCreateFolderParentId] = useState<string | null>(null);

  // Template picker state
  const [isTemplatePickerOpen, setIsTemplatePickerOpen] = useState(false);

  // There is no `activeNav` state. Which view is showing is already answered
  // by the sidebar store's flags, and the nav highlight is derived from them
  // at the render site below. A second copy of that answer, written on every
  // click and read by nothing, is exactly the kind of half-wired state this
  // audit keeps turning up -- it was here, and it is gone.
  const activeProjectId = useProjectStore((s) => s.activeProjectId);
  const projectsMap = useProjectStore((s) => s.projects);
  const activeProject = activeProjectId ? projectsMap.get(activeProjectId) : null;

  const openProjects = useSidebarStore((s) => s.openProjects);
  const closeProjects = useSidebarStore((s) => s.closeProjects);
  const projectsOpen = useSidebarStore((s) => s.projectsOpen);
  const artifactsOpen = useSidebarStore((s) => s.artifactsOpen);
  const openArtifacts = useSidebarStore((s) => s.openArtifacts);
  const closeArtifacts = useSidebarStore((s) => s.closeArtifacts);

  const handleNavChange = useCallback((item: NavItem) => {
    if (item === 'customize') {
      // PARITY 7.5 / 7.6. This used to raise a full-screen overlay of its
      // own. Skills is a Settings tab now, so the nav item is a shortcut
      // into the one modal rather than a door to a second one.
      openSettings('skills');
      return;
    }
    // PARITY 6.8. This used to be `window.location.assign(artifactsPath(...))`
    // -- a hard navigation out of the shell, taking the entire left rail with
    // it. Opening Artifacts cost the user the conversation list, search,
    // Projects, Customize and the account footer, and left one back-link as
    // the only exit.
    //
    // Two workarounds existed only because of that hop and are now gone with
    // it: P1-18 chose a hard load over router.push because the static export
    // emits no RSC payload for the route, and P3-1028 had to smuggle the open
    // conversation id through the URL so the gallery could find its way back.
    // Nothing leaves the shell now, so nothing has to be carried across.
    //
    // /artifacts still exists and still works for bookmarks and deep links;
    // it hosts the same component.
    // PARITY 5.1 / 6.8. Projects and Artifacts both render in the MAIN PANE,
    // so the nav only raises a flag and page.tsx owns the pane. Leaving
    // either one is that view's own close button, clearing the same flag.
    //
    // Every branch says what happens to BOTH flags. Setting one and leaving
    // the other alone is how a nav ends up with two panes claiming the slot,
    // and 'chats' -- which raises neither -- has to lower both or it cannot
    // get back to the conversation.
    if (item === 'projects') {
      openProjects();
    } else if (item === 'artifacts') {
      openArtifacts();
    } else {
      closeProjects();
      closeArtifacts();
    }
  }, [openSettings, openProjects, closeProjects, openArtifacts, closeArtifacts]);


  // Bulk selection
  const isSelecting = useBulkSelectionStore((s) => s.isSelecting);
  const toggleSelecting = useBulkSelectionStore((s) => s.toggleSelecting);

  // F-58: Inline rename state (replaces window.prompt)
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');

  // Dialog state for export, bulk export, import, share, and use-as-template.
  //
  // P3-149: share is NOT local state any more. The chat header has a Share
  // button that never rendered because nothing passed `onShareConversation`,
  // and the fix has to leave both entry points opening ONE dialog rather than
  // giving the chat view a second copy of it. See shareDialogStore.
  const [exportDialogConvId, setExportDialogConvId] = useState<string | null>(null);
  const [bulkExportIds, setBulkExportIds] = useState<string[] | null>(null);
  const [isImportOpen, setIsImportOpen] = useState(false);
  const shareDialogConvId = useShareDialogStore((s) => s.conversationId);
  const shareDialogTitle = useShareDialogStore((s) => s.conversationTitle);
  const shareDialogOpen = useShareDialogStore((s) => s.isOpen);
  const openShareDialog = useShareDialogStore((s) => s.open);
  const closeShareDialog = useShareDialogStore((s) => s.close);

  const moveConversationToFolder = useFolderStore((s) => s.moveConversationToFolder);
  const selectedFolderId = useFolderStore((s) => s.selectedFolderId);
  const createTemplate = useTemplateStore((s) => s.createTemplate);

  const {
    deleteConversation: softDelete,
    undoDelete,
    pendingDeletes,
    isPendingDelete,
  } = useUndoDelete();

  // Filter conversations: hide archived, hide empty/orphaned (except active),
  // then apply project and folder filters.
  const filtered = useMemo(() => {
    const visible = conversations.filter(
      (c) =>
        !c.archived &&
        // ORPHAN-FIX: Hide empty conversations from sidebar unless they are
        // the currently active one (so the user can still type in it).
        (!isEmptyConversation(c) || c.id === activeConversationId),
    );
    // Project filter: when a project is active, only show conversations
    // belonging to that project (or the currently active conversation).
    const projectFiltered = activeProjectId
      ? visible.filter(
          (c) => c.project_id === activeProjectId || c.id === activeConversationId,
        )
      : visible;
    return selectedFolderId
      ? projectFiltered.filter((c) => c.folder_id === selectedFolderId)
      : projectFiltered;
  }, [conversations, activeConversationId, activeProjectId, selectedFolderId]);

  // Sort conversations
  const sorted = useMemo(() => {
    const items = [...filtered];
    items.sort((a, b) => {
      let cmp = 0;
      switch (sortBy) {
        case 'updated':
          cmp = new Date(a.updated_at).getTime() - new Date(b.updated_at).getTime();
          break;
        case 'created':
          cmp = new Date(a.created_at).getTime() - new Date(b.created_at).getTime();
          break;
        case 'title':
          cmp = a.title.localeCompare(b.title);
          break;
        case 'messageCount':
          cmp = (a.message_count ?? 0) - (b.message_count ?? 0);
          break;
        case 'cost':
          cmp = (a.total_cost ?? 0) - (b.total_cost ?? 0);
          break;
      }
      return sortDirection === 'desc' ? -cmp : cmp;
    });
    return items;
  }, [filtered, sortBy, sortDirection]);

  // FINISH.md P3-54. The two facts the list needs in order not to lie about
  // what it is showing.
  //
  // `sortMatchesServerOrder` is true ONLY for updated_at descending, which is
  // the order go-server pages in (internal/chat/store.go:520-526) and the
  // field `groupConversationsByDate` reads. Under anything else the rows are
  // a client-side reordering of whatever happens to be loaded, and the date
  // headers above them stop being true — the list is told so rather than
  // guessing.
  const sortMatchesServerOrder = sortBy === 'updated' && sortDirection === 'desc';
  // Whether these rows are a FILTERED view. Derived from the filters
  // themselves, not from a length comparison: `unpinned` is legitimately
  // shorter than the store on an unfiltered view because pinned rows are
  // rendered in their own section.
  const isFilteredView = activeProjectId !== null || selectedFolderId !== null;

  // Separate pinned from unpinned
  const pinned = useMemo(() => sorted.filter((c) => c.pinned), [sorted]);
  const unpinned = useMemo(() => sorted.filter((c) => !c.pinned), [sorted]);

  // Combined conversation IDs for keyboard navigation
  const allIds = useMemo(
    () => [...pinned.map((c) => c.id), ...unpinned.map((c) => c.id)],
    [pinned, unpinned],
  );

  const handleSelect = useCallback(
    (id: string) => {
      setActiveConversation(id).catch((e) => {
        console.warn('Failed to switch conversation:', e);
      });
    },
    [setActiveConversation],
  );

  // F-58: Commit an inline rename
  const commitRename = useCallback(
    (id: string, rawTitle: string) => {
      const title = sanitizeTitle(rawTitle);
      if (title) {
        updateConversation(id, { title }).catch((e) => console.warn('Failed to rename conversation:', e));
      }
      setEditingId(null);
      setEditingTitle('');
    },
    [updateConversation],
  );

  const cancelRename = useCallback(() => {
    setEditingId(null);
    setEditingTitle('');
  }, []);

  const [archivedRefreshKey, setArchivedRefreshKey] = useState(0);
  const [archiveNotice, setArchiveNotice] = useState<{ id: string; title: string } | null>(null);
  const archiveNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (archiveNoticeTimerRef.current) {
        clearTimeout(archiveNoticeTimerRef.current);
      }
    };
  }, []);

  const undoArchive = useCallback(
    (id: string) => {
      if (archiveNoticeTimerRef.current) {
        clearTimeout(archiveNoticeTimerRef.current);
        archiveNoticeTimerRef.current = null;
      }
      setArchiveNotice(null);
      updateConversation(id, { archived: false })
        .then(() => {
          setArchivedRefreshKey((k) => k + 1);
          if (!useConversationStore.getState().conversations.some((c) => c.id === id)) {
            void useConversationStore.getState().fetchConversations();
          }
        })
        .catch((e) => console.warn('Failed to unarchive:', e));
    },
    [updateConversation],
  );

  const handleContextAction = useCallback(
    (id: string, action: ContextMenuAction) => {
      switch (action.type) {
        case 'pin':
          updateConversation(id, { pinned: true }).catch((e) => console.warn('Failed to pin:', e));
          break;
        case 'unpin':
          updateConversation(id, { pinned: false }).catch((e) => console.warn('Failed to unpin:', e));
          break;
        case 'archive': {
          const convTitle =
            conversations.find((c) => c.id === id)?.title || t('untitledConversation');
          updateConversation(id, { archived: true })
            .then(() => {
              if (archiveNoticeTimerRef.current) {
                clearTimeout(archiveNoticeTimerRef.current);
              }
              setArchiveNotice({ id, title: convTitle });
              setArchivedRefreshKey((k) => k + 1);
              archiveNoticeTimerRef.current = setTimeout(() => {
                setArchiveNotice(null);
                archiveNoticeTimerRef.current = null;
              }, 8000);
            })
            .catch(() => {
              useToastStore.getState().addToast('error', t('archive.failed'));
            });
          break;
        }
        case 'unarchive':
          updateConversation(id, { archived: false })
            .then(() => {
              setArchivedRefreshKey((k) => k + 1);
              if (!useConversationStore.getState().conversations.some((c) => c.id === id)) {
                void useConversationStore.getState().fetchConversations();
              }
            })
            .catch((e) => console.warn('Failed to unarchive:', e));
          break;
        case 'rename': {
          // F-58: Use inline editing instead of window.prompt()
          const conv = conversations.find((c) => c.id === id);
          setEditingId(id);
          setEditingTitle(conv?.title ?? '');
          break;
        }
        case 'delete': {
          const conv = conversations.find((c) => c.id === id);
          softDelete(id, conv?.title ?? t('untitledConversation'));
          break;
        }
        case 'move-to-folder': {
          if (action.folderId) {
            moveConversationToFolder(id, action.folderId).catch((e) => console.warn('Failed to move to folder:', e));
          }
          break;
        }
        case 'move-to-project': {
          // The discriminated union uses null to mean "remove from project".
          // The wire format uses empty string for the same intent — translate.
          const projectId = action.projectId ?? '';
          updateConversation(id, { project_id: projectId }).catch((e) => console.warn('Failed to move to project:', e));
          break;
        }
        case 'export': {
          // First activate the conversation so ExportDialog can read its messages
          setActiveConversation(id).catch((e) => console.warn('Failed to activate for export:', e));
          setExportDialogConvId(id);
          break;
        }
        case 'share': {
          const conv = conversations.find((c) => c.id === id);
          setActiveConversation(id).catch((e) => console.warn('Failed to activate for share:', e));
          openShareDialog(id, conv?.title ?? t('untitledConversation'));
          break;
        }
        case 'use-as-template': {
          // P3-147: THIS USED TO THROW THE CONVERSATION AWAY.
          //
          // The created template's entire system prompt was the sentence "You
          // are a helpful assistant. This template was created from the
          // conversation X" — a template ABOUT a conversation rather than a
          // template OF it. No system prompt, no model, no classification. And
          // it produced no toast, no dialog and no navigation, so the only way
          // to discover a template had been created was to open the picker.
          const listed = conversations.find((c) => c.id === id);
          const convTitle = listed?.title ?? t('untitledConversation');
          // The sidebar list is ConversationMeta, which carries neither the
          // system prompt NOR the classification — the two things a template
          // most needs. Fetch the real conversation rather than templating what
          // the list happens to know.
          void (async () => {
            try {
              const conv = await apiFetch<Conversation>(`/conversations/${id}`);
              // A conversation with no system prompt of its own has nothing to
              // carry, and inventing one is exactly what the old code did. Say
              // so in the description instead, and give the template a prompt
              // that does not misdescribe itself.
              const carriedPrompt = (conv.system_prompt ?? '').trim();
              const created = await createTemplate({
                title: t('templates.fromConversationTitle', { title: conv.title || convTitle }),
                description: carriedPrompt
                  ? t('templates.fromConversationDescription', { title: conv.title || convTitle })
                  : t('templates.fromConversationNoPrompt', { title: conv.title || convTitle }),
                system_prompt: carriedPrompt || t('templates.emptyPromptPlaceholder'),
                tags: ['from-conversation'],
                ...(conv.model && conv.model !== 'auto' ? { model: conv.model } : {}),
                ...(conv.classification ? { classification: conv.classification } : {}),
              });
              // A created thing the user cannot see was created is
              // indistinguishable from a button that does nothing — which is
              // what this was.
              useToastStore.getState().addToast(
                'success',
                t('templates.created', { title: created.title }),
              );
              setIsTemplatePickerOpen(true);
            } catch {
              useToastStore.getState().addToast('error', t('templates.createFailed'));
            }
          })();
          break;
        }
      }
    },
    [conversations, updateConversation, softDelete, setActiveConversation, moveConversationToFolder, createTemplate, openShareDialog, setIsTemplatePickerOpen, t],
  );

  const handleDelete = useCallback(
    (id: string) => {
      const conv = conversations.find((c) => c.id === id);
      softDelete(id, conv?.title ?? t('untitledConversation'));
    },
    [conversations, softDelete],
  );

  const openCommandPalette = useCallback(() => {
    setIsCommandPaletteOpen(true);
  }, []);

  const closeCommandPalette = useCallback(() => {
    setIsCommandPaletteOpen(false);
  }, []);

  const handleTogglePin = useCallback(
    (id: string) => {
      const conv = conversations.find((c) => c.id === id);
      const isPinned = conv?.pinned ?? false;
      updateConversation(id, { pinned: !isPinned }).catch((e) => console.warn('Failed to toggle pin:', e));
    },
    [conversations, updateConversation],
  );

  // Register keyboard navigation
  const { pendingDeleteId } = useKeyboardNavigation({
    totalItems: allIds.length,
    conversationIds: allIds,
    onOpenCommandPalette: openCommandPalette,
    onDelete: handleDelete,
    onTogglePin: handleTogglePin,
  });

  // F-65 / FINISH.md P0-283. The first Delete press arms a 2-second window in
  // which a second press really deletes. Until now that window had no reader
  // at all — see the return added to use-keyboard-navigation.ts. Rendered here
  // rather than on the row itself because it must be ANNOUNCED, not merely
  // painted: the user who reaches this window is by definition driving with
  // the keyboard, and a background colour says nothing to a screen reader.
  const pendingDeleteTitle = useMemo(() => {
    if (!pendingDeleteId) return null;
    const conv = conversations.find((c) => c.id === pendingDeleteId);
    return conv?.title?.trim() || t('untitledConversation');
  }, [pendingDeleteId, conversations, t]);

  const sidebarWidth = isCollapsed ? COLLAPSED_WIDTH : width;

  return (
    <>
      <motion.aside
        className="relative flex flex-col flex-shrink-0 h-full overflow-hidden select-none"
        animate={{
          width: sidebarWidth,
          minWidth: sidebarWidth,
          maxWidth: sidebarWidth,
        }}
        transition={{ duration: 0.2, ease: 'easeInOut' }}
        style={{
          backgroundColor: 'var(--c-bg-primary)',
          borderRight: '1px solid var(--c-border)',
        }}
        aria-label={t('ariaLabel')}
      >
        {/* Header */}
        <SidebarHeader
          onOpenCommandPalette={openCommandPalette}
          onToggleSelect={toggleSelecting}
          isSelecting={isSelecting}
          onOpenTemplatePicker={() => setIsTemplatePickerOpen(true)}
        />

        {/* Navigation links */}
        {!isCollapsed && (
          <SidebarNav
            /* PARITY 5.1, and the nav now answers for Customize too.

               This was `projectsOpen ? 'projects' : 'chats'` -- a two-value
               rule for a four-item nav -- with a note filing Customize and
               Artifacts together as one pre-existing gap. Measured, they are
               not the same thing:

               Customize was an OVERLAY inside this shell, and the nav had
               the answer in hand and was not asking -- it said Chats while
               Customize filled the screen. PARITY 7.5 / 7.6 made Skills a
               Settings TAB, so there is no overlay left to be current in:
               a modal is not a place in the nav, any more than Settings is,
               and the shell behind it genuinely is still showing Chats.

               Artifacts was the fourth case and used to be excused: it was a
               hard navigation to /artifacts, which rendered no Sidebar at all,
               so "never highlighted" was true by construction. PARITY 6.8
               removed the construction. The gallery renders in the main pane
               beside this nav now, which means the excuse expired and the
               fourth branch is owed. */
            active={
              projectsOpen
                  ? 'projects'
                  : artifactsOpen
                    ? 'artifacts'
                    : 'chats'
            }
            onNavChange={handleNavChange}
          />
        )}

        {/* Search & sort bar

            P0-1046 -- four controls did not fit and the box lied about it.

            This was ONE row: the search input, the semantic ModeToggle, the
            sort pill and the import button, all in a 279 px sidebar. Measured
            on the 2026-09-15 packaged build, the row was `scrollWidth 348`
            inside a `clientWidth 279` aside with `overflow-x: hidden`, and the
            three siblings are `shrink-0`, so the only thing that could give
            was the input:

              - the search input collapsed to 50 px (left 12 -> right 62);
              - its own `Ctrl+K` keycap, positioned `absolute right-3` inside
                that 50 px box, landed at x = -4 -- the ONLY element in the
                whole document outside the window -- drawn on top of the field
                it hints at, so the input's entire visible area was covered by
                its own hint and the hint's left border was clipped by the
                window edge;
              - the "Last updated" sort button spanned 221 -> 314, 47 px past
                the sidebar's right border, its label wrapping to two lines
                inside a one-line pill and cut mid-word ("updat|ed");
              - and `Ctrl+K` focused all of that perfectly. A shortcut that
                works flawlessly onto an unusable target.

            It also explains the transient the audit photographed twice and
            could not reproduce on command -- the whole sidebar shifted ~35 px
            left, "FOLDERS" reading "DERS". An `overflow: hidden` box still
            scrolls to bring a focused descendant into view; with content 69 px
            wider than the box and an element at x = -4, focus entering that
            row dragged the sidebar sideways.

            Two rows. The input gets the full width on its own line and the
            three `shrink-0` controls sit under it, where 348 px of content in
            279 px stops being a truncation problem. `flex-wrap` on the second
            row means a narrower sidebar degrades by wrapping rather than by
            going outside the window again. */}
        {!isCollapsed && (
          <div
            className="flex flex-col gap-2 px-3 py-2"
            style={{ borderBottom: '1px solid var(--c-border)' }}
          >
            <div className="min-w-0">
              <ConversationSearch
                onSelect={handleSelect}
                placeholder={t('searchPlaceholder')}
                suppressResults={memorySearchMode === 'semantic'}
              />
            </div>
            <div className="flex flex-wrap items-center gap-2">
            {/* FINISH.md P3-88 / P3-51: the door.

                This is the same ModeToggle SemanticSearchResults renders --
                the same component, not a copy -- and it used to render ONLY
                inside that panel. The panel mounts only when the mode is
                already 'semantic', so the sole writer of 'semantic' in the
                entire app was unreachable unless you were already there. Two
                locks in series, both openable only from inside: nothing wrote
                the query either, so showSemanticResults could never be true.
                Wiring the query (in ConversationSearch) opens the second one;
                this opens the first.

                It sits next to the input it changes the meaning of, which is
                where a user looks for it. */}
            <ModeToggle mode={memorySearchMode} onToggle={setMemorySearchMode} />
            <ConversationSort
              value={sortBy as SortOption}
              onChange={(opt) => useSidebarStore.getState().setSortBy(opt)}
            />
            {/* P3-121: the way back in. Every export this product writes is a
                file it could already read — `importExportFile` and the
                /conversations/import endpoint both shipped — and until now no
                control in the interface called either, so every export was
                one-way in practice. */}
            <button
              type="button"
              className="shrink-0 rounded p-1.5 transition-colors focus-visible:outline-none focus-visible:ring-2 rr-hover-bg rr-hover-fg"
              style={{ color: 'var(--c-text-secondary)' }}
              onClick={() => setIsImportOpen(true)}
              aria-label={t('import.open')}
              title={t('import.open')}
              data-testid="sidebar-import-button"
            >
              <svg className="h-3.5 w-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1M12 4v12m0 0l-4-4m4 4l4-4"
                />
              </svg>
            </button>
            </div>
          </div>
        )}

        {/* Folder tree */}
        {!isCollapsed && (
          <FolderTree
            onCreateFolder={(parentId) => {
              setCreateFolderParentId(parentId ?? null);
              setIsFolderCreateOpen(true);
            }}
          />
        )}

        {/* F-65 / P0-283 — the two-press delete window, made visible.

            Rendered whether the sidebar is collapsed or not: Delete is a
            window-level key, so the window can be armed while the list is not
            on screen, and an armed destructive key with no indicator is worse
            collapsed than expanded. `role="status"` + `aria-live="polite"`
            because the person in this window is driving by keyboard. */}
        <div
          role="status"
          aria-live="polite"
          data-testid="delete-confirm-pending"
          // The region is ALWAYS mounted and never `display: none`. A live
          // region that appears at the same moment as its text is not
          // announced by most assistive tech, and `display: none` removes it
          // from the accessibility tree outright — so the empty state is an
          // empty region with no box, not an absent one.
          className={
            pendingDeleteTitle ? 'px-3 py-1.5 text-[11px] leading-snug' : 'sr-only'
          }
          style={{ color: 'var(--c-warning, #d97706)' }}
        >
          {pendingDeleteTitle
            ? t('deleteConfirmPending', { title: pendingDeleteTitle })
            : ''}
        </div>

        {/* Pinned section */}
        {!isCollapsed && (
          <PinnedSection
            conversations={pinned}
            activeConversationId={activeConversationId}
            focusedIndex={focusedIndex}
            focusOffset={0}
            isPendingDelete={isPendingDelete}
            onSelect={handleSelect}
            onContextAction={handleContextAction}
            editingId={editingId}
            editingTitle={editingTitle}
            onEditingTitleChange={setEditingTitle}
            onCommitRename={commitRename}
            onCancelRename={cancelRename}
          />
        )}

        {/* Project filter header when a project is active */}
        {!isCollapsed && activeProject && !projectsOpen && (
          <div
            className="flex items-center justify-between px-3 py-2"
            style={{
              borderBottom: '1px solid var(--c-border)',
              backgroundColor: `${activeProject.color}08`,
            }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <div
                className="h-1.5 w-1.5 rounded-full shrink-0"
                style={{ backgroundColor: activeProject.color }}
              />
              <span
                className="text-[10px] font-medium truncate"
                style={{ color: activeProject.color }}
              >
                {activeProject.name}
              </span>
            </div>
            <button
              type="button"
              className="text-[10px] font-medium transition-colors shrink-0"
              style={{ color: 'var(--c-text-tertiary)' }}
              onClick={() => {
                useProjectStore.getState().setActiveProject(null);
              }}
              onMouseEnter={(e) => { e.currentTarget.style.color = 'var(--c-text-secondary)'; }}
              onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--c-text-tertiary)'; }}
              aria-label={t('clearProjectFilter')}
            >
              {t('allChats')}
            </button>
          </div>
        )}

        {/* Scrollable conversation list, semantic search results, or project dashboard */}
        <div role="region" aria-label={t('title')} className="flex flex-col flex-1 min-h-0">
          {/* PARITY 5.1. ProjectDashboard used to be mounted HERE, inside
              a 170px column, which is why its card grid rendered as one
              narrow strip and the main pane never changed. It is a
              main-pane view and now renders in page.tsx. */}
          {showSemanticResults ? (
            <SemanticSearchResults />
          ) : !isCollapsed && conversationsLoading && conversations.length === 0 ? (
            /* Loading skeleton while conversations are being fetched */
            <div className="flex flex-col gap-1 px-2 py-2" role="status" aria-live="polite" aria-label={t('loadingConversations')}>
              {Array.from({ length: 6 }).map((_, i) => (
                <div
                  key={i}
                  className="flex flex-col gap-1.5 rounded-lg px-3 py-2.5"
                  style={{ opacity: 1 - i * 0.12 }}
                >
                  <div
                    className="h-3 rounded animate-pulse"
                    style={{
                      backgroundColor: 'var(--c-bg-hover)',
                      width: `${70 + Math.random() * 30}%`,
                    }}
                  />
                  <div
                    className="h-2 rounded animate-pulse"
                    style={{
                      backgroundColor: 'var(--c-bg-hover)',
                      width: `${40 + Math.random() * 30}%`,
                      opacity: 0.6,
                    }}
                  />
                </div>
              ))}
            </div>
          ) : (
            <>
              <ConversationList
                conversations={unpinned}
                activeConversationId={activeConversationId}
                focusedIndex={focusedIndex}
                focusOffset={pinned.length}
                isPendingDelete={isPendingDelete}
                onSelect={handleSelect}
                onContextAction={handleContextAction}
                editingId={editingId}
                editingTitle={editingTitle}
                onEditingTitleChange={setEditingTitle}
                onCommitRename={commitRename}
                onCancelRename={cancelRename}
                sortMatchesServerOrder={sortMatchesServerOrder}
                isFilteredView={isFilteredView}
              />
              {!isCollapsed && (
                <ArchivedSection
                  activeConversationId={activeConversationId}
                  refreshKey={archivedRefreshKey}
                  isPendingDelete={isPendingDelete}
                  onSelect={handleSelect}
                  onContextAction={handleContextAction}
                  editingId={editingId}
                  editingTitle={editingTitle}
                  onEditingTitleChange={setEditingTitle}
                  onCommitRename={commitRename}
                  onCancelRename={cancelRename}
                />
              )}
            </>
          )}
        </div>

        {/* Footer */}
        {/*
          FINISH.md P0-981. This rendered with NO onSignOut, so the menu item
          labelled "Sign out" -- the only ordinary sign-out in the product --
          took SidebarFooter's default branch: resetAllStores() followed by
          window.location.reload().

          That is a page refresh. It did not dispatch LOGOUT, so the auth state
          machine stayed authenticated; it did not call the server, so the
          refresh token and the auth.Session record both stayed live; and on
          the reload the app re-derives a session from secure storage, which
          signs the user straight back in. The control that a person presses
          before handing over the machine did nothing that survives the
          reload it performed.
        */}
        <SidebarFooter onOpenSettings={() => openSettings()} onSignOut={() => { void signOut(); }} />

        {/* Resize handle (hidden when collapsed) */}
        {!isCollapsed && <ResizeHandle />}
      </motion.aside>

      {/* Export dialog */}
      <ExportDialog
        isOpen={exportDialogConvId !== null}
        conversationId={exportDialogConvId}
        onClose={() => setExportDialogConvId(null)}
      />

      {/* Bulk export dialog — P3-149. See bulk-export-dialog.tsx for why the
          batch is its own runner rather than the single-conversation dialog
          being handed an array. */}
      <BulkExportDialog
        isOpen={bulkExportIds !== null}
        conversationIds={bulkExportIds ?? []}
        onClose={() => setBulkExportIds(null)}
      />

      {/* Import dialog — the read-back for everything the export dialog
          writes. P3-121: `importExportFile` shipped in Wave 30C with no button
          anywhere in the product that could reach it. */}
      <ImportDialog isOpen={isImportOpen} onClose={() => setIsImportOpen(false)} />

      {/* Share dialog — the ONLY instance. Opened from the sidebar context
          menu and from the chat header (P3-149), both through
          shareDialogStore. */}
      <ShareDialog
        isOpen={shareDialogOpen}
        conversationId={shareDialogConvId}
        conversationTitle={shareDialogTitle}
        onClose={closeShareDialog}
      />

      {/* Undo delete / archive toasts */}
      {(pendingDeletes.length > 0 || archiveNotice !== null) && (
        <div className="fixed bottom-4 left-4 z-[9998] flex flex-col gap-2">
          {archiveNotice !== null && (
            <div
              role="status"
              className="flex items-center gap-3 rounded-lg px-4 py-3 shadow-large"
              style={{
                backgroundColor: 'var(--c-bg-surface)',
                border: '1px solid var(--c-border)',
              }}
            >
              <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>
                {t('archive.done', { title: archiveNotice.title })}
              </span>
              <button
                type="button"
                className="text-xs font-medium transition-colors"
                style={{ color: 'var(--c-accent)' }}
                onClick={() => undoArchive(archiveNotice.id)}
                onMouseEnter={(e) => {
                  e.currentTarget.style.textDecoration = 'underline';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.textDecoration = 'none';
                }}
              >
                {t('undo.undoButton')}
              </button>
            </div>
          )}
          {pendingDeletes.map((pd) => (
            <div
              key={pd.conversationId}
              className="flex items-center gap-3 rounded-lg px-4 py-3 shadow-large"
              style={{
                backgroundColor: 'var(--c-bg-surface)',
                border: '1px solid var(--c-border)',
              }}
            >
              <span className="text-xs" style={{ color: 'var(--c-text-primary)' }}>
                {t('undo.deleted', { title: pd.title })}
              </span>
              <button
                type="button"
                className="text-xs font-medium transition-colors"
                style={{ color: 'var(--c-accent)' }}
                onClick={() => undoDelete(pd.conversationId)}
                onMouseEnter={(e) => {
                  e.currentTarget.style.textDecoration = 'underline';
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.textDecoration = 'none';
                }}
              >
                {t('undo.undoButton')}
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Settings dialog */}
      <SettingsDialog
        isOpen={isSettingsOpen}
        initialTab={settingsTab}
        onClose={closeSettings}
      />

      {/* Folder create dialog */}
      <FolderCreateDialog
        isOpen={isFolderCreateOpen}
        defaultParentId={createFolderParentId}
        onClose={() => setIsFolderCreateOpen(false)}
      />

      {/* Bulk action bar */}
      <BulkActionBar
        allConversationIds={allIds}
        // P3-149: this used to be `setExportDialogConvId(ids[0])` — it took the
        // first of the selection, threw the rest away, and did not activate
        // even that one, so the dialog it opened read "No conversation data
        // available" over a Download button that was disabled at full opacity.
        // Selecting three and clicking Export exported nothing.
        onExport={(ids) => {
          if (ids.length > 0) setBulkExportIds(ids);
        }}
      />

      {/* Template picker */}
      <TemplatePicker
        isOpen={isTemplatePickerOpen}
        onClose={() => setIsTemplatePickerOpen(false)}
      />

      {/* Command palette */}
      <CommandPalette
        isOpen={isCommandPaletteOpen}
        onClose={closeCommandPalette}
        onSelect={handleSelect}
      />

    </>
  );
});
