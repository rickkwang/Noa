import React, { memo, useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import { STORAGE_KEYS } from '../constants/storageKeys';
import { useSidebarDrag } from '../hooks/useSidebarDrag';
import { useSidebarSearch } from '../hooks/useSidebarSearch';
import { classifyFolderImportFile } from '../lib/importUtils';
import { getFolderLeafName, getFolderParentPath } from '../lib/pathUtils';
import { lsGet, lsSet } from '../lib/safeLocalStorage';
import { builtinTemplates, applyTemplate } from '../lib/templates';
import { VAULT_ROOT_FOLDER_ID } from '../lib/workspaceOwnership';
import { Note, Folder as FolderType } from '../types';
import { FileNode, buildFolderTree, FolderTreeNode } from './sidebar/FileNode';
import { VaultFooter, VaultFooterProps } from './sidebar/VaultFooter';
import { FileText, Plus, Folder, FolderPlus, BookOpen, Calendar, SquarePen, Users, ChevronsUpDown, ChevronsDownUp, Dices, X, MoreHorizontal, Check, Search } from '@/src/lib/icons';

interface SidebarSearchField {
  inputRef: React.RefObject<HTMLInputElement | null>;
  onChange: (query: string) => void;
  onFocus: () => void;
  onBlur: () => void;
  /** Escape: clear the query and leave the field. */
  onDismiss: () => void;
}

type NoteSortOrder = 'updatedAt' | 'name';
const NOTE_SORT_OPTIONS: readonly { value: NoteSortOrder; label: string }[] = [
  { value: 'updatedAt', label: 'Last modified' },
  { value: 'name', label: 'Name' },
];

// Per-template glyph for the folder "add note" menu, keyed by builtin template id.
// A new builtin added without an entry here falls back to the generic note icon.
const templateMenuIcons: Record<string, typeof FileText> = {
  blank: FileText,
  daily: Calendar,
  meeting: Users,
  reading: BookOpen,
};

// Renders a search-highlight snippet safely without dangerouslySetInnerHTML.
// The search engine wraps matched characters in <b>…</b>; we parse those tags
// out and reconstruct the content as React nodes — no raw HTML ever reaches the DOM.
function HighlightedText({ text }: { text: string | null | undefined }) {
  if (!text) return null;
  const parts = text.split(/(<b>|<\/b>)/);
  const nodes: React.ReactNode[] = [];
  let inBold = false;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '<b>') { inBold = true; continue; }
    if (part === '</b>') { inBold = false; continue; }
    if (part === '') continue;
    // SearchEngine escapes these characters before inserting its <b> markers.
    // Decode one layer into React text nodes, which remain safe without raw HTML.
    const plain = part.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    nodes.push(inBold ? <b key={i}>{plain}</b> : <React.Fragment key={i}>{plain}</React.Fragment>);
  }
  return <>{nodes}</>;
}

function isInlinePreviewableAttachment(file: File): boolean {
  return file.type.startsWith('image/')
    || /\.(jpg|jpeg|png|gif|webp|svg|avif|bmp|ico|tif|tiff)$/i.test(file.name);
}

const NOA_ROOT_DROP_TARGET_ID = '__root_noa__';

// Whether a folder or any folder below it holds the note; drives the kept branch guides.
function subtreeHoldsNote(node: FolderTreeNode, notesByFolderId: Map<string, Note[]>, noteId: string): boolean {
  return (notesByFolderId.get(node.folder.id) || []).some((n) => n.id === noteId)
    || node.children.some((child) => subtreeHoldsNote(child, notesByFolderId, noteId));
}
const IMPORT_ROOT_DROP_TARGET_ID = '__root_import__';

// Rows a keyboard user can reach: those inside a collapsed (inert) branch are skipped.
const VISIBLE_TREE_ROWS = '[role="treeitem"]:not([inert] *)';

// Arrow-key navigation over the visible rows, by aria-level: Up/Down/Home/End move, Right steps into an open folder,
// Left climbs to the parent. Opening and closing a folder with Right/Left is FileNode's, which stops the event first.
function handleTreeKeyDown(e: React.KeyboardEvent<HTMLElement>) {
  const row = e.target as HTMLElement;
  if (row.getAttribute('role') !== 'treeitem') return;
  const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(VISIBLE_TREE_ROWS));
  const index = rows.indexOf(row);
  const level = Number(row.getAttribute('aria-level'));
  const levelAt = (i: number) => Number(rows[i]?.getAttribute('aria-level'));
  let next: HTMLElement | undefined;
  if (e.key === 'ArrowDown') next = rows[index + 1];
  else if (e.key === 'ArrowUp') next = rows[index - 1];
  else if (e.key === 'Home') next = rows[0];
  else if (e.key === 'End') next = rows[rows.length - 1];
  else if (e.key === 'ArrowRight') next = levelAt(index + 1) > level ? rows[index + 1] : undefined;
  else if (e.key === 'ArrowLeft') next = rows.slice(0, index).reverse().find((candidate) => Number(candidate.getAttribute('aria-level')) < level);
  else return;
  e.preventDefault();
  next?.focus();
}

interface SidebarNoteRowProps {
  note: Note;
  depth: number;
  isActive: boolean;
  isSelected: boolean;
  isDragging: boolean;
  onSelect: (id: string, multi: boolean) => void;
  onRequestDelete: (id: string, name: string) => void;
  onRename: (id: string, newName: string) => void;
  onDuplicate: (id: string) => void;
  onDragStart: (kind: 'note' | 'folder', id: string, name: string) => (e: React.DragEvent) => void;
  onDragEnd: () => void;
}

// Memo boundary for note rows: the sidebar re-renders every keystroke, so all callbacks must stay referentially stable.
const SidebarNoteRow = React.memo(function SidebarNoteRow({
  note, depth, isActive, isSelected, isDragging,
  onSelect, onRequestDelete, onRename, onDuplicate, onDragStart, onDragEnd,
}: SidebarNoteRowProps) {
  const displayName = note.title || 'Untitled';
  return (
    <FileNode
      name={displayName}
      isActive={isActive}
      isSelected={isSelected}
      isDragging={isDragging}
      onClick={(e) => onSelect(note.id, e.metaKey || e.ctrlKey)}
      onDelete={() => onRequestDelete(note.id, displayName)}
      onRename={(newName: string) => onRename(note.id, newName)}
      onDuplicate={note.origin === 'vault' ? undefined : () => onDuplicate(note.id)}
      onCopyLink={() => {
        // Same sanitising as rename's link rewrite: these characters would break [[...]] syntax.
        const target = displayName.replace(/\]\]/g, '] ]').replace(/[|#]/g, ' ');
        void navigator.clipboard?.writeText(`[[${target}]]`).catch(() => {});
      }}
      draggable
      onDragStart={onDragStart('note', note.id, displayName)}
      onDragEnd={onDragEnd}
      depth={depth}
    />
  );
});

interface SidebarProps {
  notes: Note[];
  folders: FolderType[];
  searchQuery: string;
  activeNoteId: string;
  onSelectNote: (id: string) => void;
  onCreateNote: (folderId: string, initialContent?: string) => void;
  onDeleteNote: (id: string) => void;
  /** Deletes a whole selection in one vault operation; falls back to per-note onDeleteNote. */
  onDeleteNotes?: (ids: string[]) => void;
  onRenameNote: (id: string, newName: string) => void;
  onDuplicateNote: (id: string) => void;
  onMoveNote: (id: string, folderId: string) => void;
  onCreateFolder: (parentFolderId?: string) => string | undefined;
  onRenameFolder: (id: string, newName: string) => void;
  onDeleteFolder: (id: string) => void;
  onOpenDailyNote?: (targetDate?: string) => void;
  dailyNotesEnabled?: boolean;
  vault: VaultFooterProps;
  onImportNote?: (title: string, content: string, folderId?: string, attachmentFile?: File | null) => void;
  onClearSearch?: () => void;
  /** The note search field, shown as the sidebar's first row (desktop); absent, search lives in the titlebar. */
  search?: SidebarSearchField;
  caseSensitive?: boolean;
  fuzzySearch?: boolean;
}

export default memo(function Sidebar({
  notes, folders, searchQuery, activeNoteId,
  onSelectNote, onCreateNote, onDeleteNote, onDeleteNotes, onRenameNote, onDuplicateNote,
  onMoveNote, onCreateFolder, onRenameFolder, onDeleteFolder,
  onOpenDailyNote, dailyNotesEnabled = true, vault,
  onImportNote, onClearSearch, search, caseSensitive = false, fuzzySearch = true,
}: SidebarProps) {

  const [pendingDelete, setPendingDelete] = useState<{ type: 'note' | 'folder'; id: string; name: string } | null>(null);
  const [foldersExpandedByDefault, setFoldersExpandedByDefault] = useState(false);
  const [folderTreeResetKey, setFolderTreeResetKey] = useState(0);
  const [selectedNoteIds, setSelectedNoteIds] = useState<Set<string>>(new Set());
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false);
  const [blankMenu, setBlankMenu] = useState<{ x: number; y: number } | null>(null);
  const blankMenuRef = useRef<HTMLDivElement>(null);
  const [templateMenuFolderId, setTemplateMenuFolderId] = useState<string | null>(null);
  // Path of the folder just created from the sidebar; its row opens in rename mode, and its ancestors open to show it.
  const [renameFolderPath, setRenameFolderPath] = useState<string | null>(null);
  const clearRenameFolderPath = useCallback(() => setRenameFolderPath(null), []);
  // The tree is one Tab stop: Tab lands on the container, which hands focus to the open note's row (or the first row);
  // it drops out of the Tab order while a row holds focus, so Shift+Tab leaves in one press.
  const [treeHasFocus, setTreeHasFocus] = useState(false);
  const createFolder = useCallback((parentFolderId?: string) => {
    const created = onCreateFolder(parentFolderId);
    if (created) setRenameFolderPath(created);
  }, [onCreateFolder]);
  const isVaultFolder = useCallback((folder: FolderType) => folder.origin === 'vault', []);

  const searchResults = useSidebarSearch({ notes, folders, searchQuery, caseSensitive, fuzzySearch });

  const {
    draggingId,
    dropTargetId,
    handleDropItem,
    handleDragStartItem,
    handleDragEndItem,
    handleDragTarget,
  } = useSidebarDrag({ notes, folders, onMoveNote, onRenameFolder });
  const noaFolders = useMemo(() => folders.filter((folder) => !isVaultFolder(folder)), [folders, isVaultFolder]);
  const vaultFolders = useMemo(() => folders.filter(isVaultFolder), [folders, isVaultFolder]);
  const noaFolderTree = useMemo(() => buildFolderTree(noaFolders), [noaFolders]);
  const vaultFolderTree = useMemo(() => buildFolderTree(vaultFolders), [vaultFolders]);

  const [noteSortOrder, setNoteSortOrder] = useState<NoteSortOrder>(() =>
    // A retired order (the old 'createdAt') falls back to recency.
    lsGet(STORAGE_KEYS.NOTE_SORT_ORDER) === 'name' ? 'name' : 'updatedAt'
  );
  useEffect(() => { lsSet(STORAGE_KEYS.NOTE_SORT_ORDER, noteSortOrder); }, [noteSortOrder]);
  const [isActionsMenuOpen, setIsActionsMenuOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isActionsMenuOpen) return;
    const close = (event: Event) => {
      if (!actionsMenuRef.current?.parentElement?.contains(event.target as Node)) setIsActionsMenuOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [isActionsMenuOpen]);


  // Sorted once per notes/sort-order change, not per render.
  const notesByFolderId = useMemo(() => {
    const map = new Map<string, Note[]>();
    notes.forEach((note) => {
      const key = note.folder || '';
      const list = map.get(key) || [];
      list.push(note);
      map.set(key, list);
    });
    const compare: (a: Note, b: Note) => number =
      noteSortOrder === 'name' ? (a, b) => (a.title || '').localeCompare(b.title || '')
      : (a, b) => b.updatedAt.localeCompare(a.updatedAt);
    map.forEach((list) => list.sort(compare));
    return map;
  }, [notes, noteSortOrder]);
  const rootNoaNotes = useMemo(
    () => (notesByFolderId.get('') || []).filter((note) => note.origin !== 'vault'),
    [notesByFolderId]
  );
  const rootVaultNotes = useMemo(
    () => (notesByFolderId.get('') || []).filter((note) => note.origin === 'vault'),
    [notesByFolderId]
  );

  // The active note's folders open automatically, so opening a note from search
  // or the quick switcher never leaves it hidden inside a collapsed branch.
  // "Collapse all" turns this off until the active note changes again.
  const [revealActiveBranch, setRevealActiveBranch] = useState(true);
  useEffect(() => { setRevealActiveBranch(true); }, [activeNoteId]);
  const activeAncestorFolderIds = useMemo(() => {
    const ids = new Set<string>();
    const activeNote = notes.find((note) => note.id === activeNoteId);
    if (!activeNote?.folder) return ids;
    const inVault = activeNote.origin === 'vault';
    const folderByName = new Map(
      folders.filter((folder) => (folder.origin === 'vault') === inVault).map((folder) => [folder.name, folder]),
    );
    let folder = folders.find((item) => item.id === activeNote.folder);
    while (folder) {
      ids.add(folder.id);
      folder = folderByName.get(getFolderParentPath(folder.name));
    }
    return ids;
  }, [activeNoteId, folders, notes]);

  // Stable handlers for SidebarNoteRow (see the memo note above).
  const handleNoteRowSelect = useCallback((id: string, multi: boolean) => {
    if (multi) {
      setSelectedNoteIds(prev => {
        const next = new Set(prev);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      });
    } else {
      setSelectedNoteIds(new Set());
      onSelectNote(id);
    }
  }, [onSelectNote]);
  const handleNoteRowDelete = useCallback((id: string, name: string) => {
    setPendingDelete({ type: 'note', id, name });
  }, []);
  const primaryNoaFolderId = useMemo(
    () => (folders.find((folder) => !isVaultFolder(folder))?.id ?? ''),
    [folders, isVaultFolder]
  );
  // With a vault connected it is the whole workspace, so every create entry point targets its root.
  const blankCreateTarget = vault.vaultName || vaultFolders.length > 0 || notes.some((note) => note.origin === 'vault')
    ? VAULT_ROOT_FOLDER_ID
    : primaryNoaFolderId;

  const renameFolderWithValidation = useCallback((id: string, nextPath: string): string | void => {
    const targetFolder = folders.find((folder) => folder.id === id);
    if (!targetFolder) return 'Folder not found.';
    const normalizedNextPath = nextPath.trim() || 'Untitled Folder';
    const nextParentPath = getFolderParentPath(normalizedNextPath);
    const nextLeafName = getFolderLeafName(normalizedNextPath).toLocaleLowerCase();
    const targetIsVault = isVaultFolder(targetFolder);
    const conflict = folders.some((folder) => {
      if (folder.id === id) return false;
      if (isVaultFolder(folder) !== targetIsVault) return false;
      if (getFolderParentPath(folder.name) !== nextParentPath) return false;
      return getFolderLeafName(folder.name).toLocaleLowerCase() === nextLeafName;
    });
    if (conflict) return 'A folder with this name already exists in this location.';
    onRenameFolder(id, normalizedNextPath);
  }, [folders, isVaultFolder, onRenameFolder]);

  const getFolderSubtreeNoteCount = useCallback((folderId: string) => {
    const target = folders.find((folder) => folder.id === folderId);
    if (!target) return 0;
    const targetIsVault = isVaultFolder(target);
    const targetIds = new Set(
      folders
        .filter((folder) =>
          isVaultFolder(folder) === targetIsVault
          && (folder.name === target.name || folder.name.startsWith(`${target.name}/`)))
        .map((folder) => folder.id)
    );
    return notes.filter((note) => targetIds.has(note.folder)).length;
  }, [folders, isVaultFolder, notes]);

  // Both roots drop into the null folder and are told apart by ownership; the ids only mark which region lights up.
  const markNoaRootTarget = useMemo(
    () => handleDragTarget(NOA_ROOT_DROP_TARGET_ID, null),
    [handleDragTarget]
  );
  const markVaultRootTarget = useMemo(
    () => handleDragTarget(IMPORT_ROOT_DROP_TARGET_ID, null, true),
    [handleDragTarget]
  );

  const renderFolderNode = useCallback((node: FolderTreeNode, depth: number, activeId: string, parentPath: string = '') => {
    const leafName = getFolderLeafName(node.folder.name);
    const markFolderTarget = handleDragTarget(node.folder.id, node.folder.id);
    const childNotes = notesByFolderId.get(node.folder.id) || [];
    const hasChildren = node.children.length > 0 || childNotes.length > 0;
    const nextPath = parentPath ? `${parentPath}/${leafName}` : leafName;
    return (
      <div key={`${node.folder.id}-${folderTreeResetKey}`} className="relative">
        {templateMenuFolderId === node.folder.id && (
          <div
            data-template-menu
            className="absolute right-0 top-7 z-50 min-w-[168px] rounded-panel bg-[var(--surface-page,#F9F9F7)] noa-floating-panel p-1 flex flex-col"
          >
            {builtinTemplates.map(t => {
              const TemplateIcon = templateMenuIcons[t.id] ?? FileText;
              return (
                <button
                  key={t.id}
                  className="noa-sidebar-hover-surface flex h-7 shrink-0 items-center gap-2.5 w-full rounded-md px-2 text-left text-body font-ui text-[var(--text-primary,#2D2D2B)] transition-colors"
                  onClick={() => {
                    onCreateNote(node.folder.id, applyTemplate(t, 'New Note'));
                    setTemplateMenuFolderId(null);
                  }}
                >
                  <TemplateIcon size={16} className="shrink-0 text-[var(--sidebar-text-muted,#898781)]" />
                  <span className="truncate">{t.name}</span>
                </button>
              );
            })}
          </div>
        )}
        <FileNode
        name={leafName}
        isFolder
        hasActiveDescendant={subtreeHoldsNote(node, notesByFolderId, activeId)}
        defaultOpen={foldersExpandedByDefault || (revealActiveBranch && activeAncestorFolderIds.has(node.folder.id)) || !!renameFolderPath?.startsWith(`${node.folder.name}/`)}
        revealForNoteId={revealActiveBranch && activeAncestorFolderIds.has(node.folder.id) ? activeNoteId : undefined}
          icon={Folder}
          onAdd={() => setTemplateMenuFolderId(templateMenuFolderId === node.folder.id ? null : node.folder.id)}
          onAddFolder={() => createFolder(node.folder.id)}
          onNewNote={() => onCreateNote(node.folder.id)}
          draggable
          onDragStart={handleDragStartItem('folder', node.folder.id, node.folder.name)}
          onDragEnter={markFolderTarget}
          onDragOver={markFolderTarget}
          onDrop={(e) => handleDropItem(node.folder.id, e)}
          onDragEnd={handleDragEndItem}
          isDropTarget={dropTargetId === node.folder.id}
          isDragging={draggingId === node.folder.id}
          addButtonProps={{ 'data-template-btn': node.folder.id }}
          onRename={(newName: string) => renameFolderWithValidation(node.folder.id, parentPath ? `${parentPath}/${newName}` : newName)}
          onDelete={() => setPendingDelete({ type: 'folder', id: node.folder.id, name: node.folder.name })}
          depth={depth}
          autoRename={renameFolderPath === node.folder.name}
          onAutoRenameStart={clearRenameFolderPath}
        >
          {node.children.map((child) => renderFolderNode(child, depth + 1, activeId, nextPath))}
          {childNotes.map((note) => (
            <SidebarNoteRow
              key={note.id}
              note={note}
              depth={depth + 1}
              isActive={activeId === note.id}
              isSelected={selectedNoteIds.has(note.id)}
              isDragging={draggingId === note.id}
              onSelect={handleNoteRowSelect}
              onRequestDelete={handleNoteRowDelete}
              onRename={onRenameNote}
              onDuplicate={onDuplicateNote}
              onDragStart={handleDragStartItem}
              onDragEnd={handleDragEndItem}
            />
          ))}
          {/* 22px aligns with FileNode's icon column: 2 (child padding) + 16 (chevron) + 4 (gap). */}
          {!hasChildren && <div className="text-[var(--sidebar-text-muted,#898781)] py-1 font-ui" style={{ paddingLeft: '22px' }}>Empty</div>}
        </FileNode>
      </div>
    );
  }, [activeAncestorFolderIds, activeNoteId, clearRenameFolderPath, createFolder, draggingId, dropTargetId, folderTreeResetKey, foldersExpandedByDefault, handleDragEndItem, handleDragTarget, handleDragStartItem, handleDropItem, handleNoteRowDelete, handleNoteRowSelect, notesByFolderId, onCreateNote, onDuplicateNote, onRenameNote, renameFolderPath, renameFolderWithValidation, revealActiveBranch, selectedNoteIds, templateMenuFolderId]);

  useEffect(() => {
    if (!blankMenu) return;
    blankMenuRef.current?.querySelector('button')?.focus();
    const close = (event: Event) => {
      if (!blankMenuRef.current?.contains(event.target as Node)) setBlankMenu(null);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('scroll', close, true);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('scroll', close, true);
    };
  }, [blankMenu]);

  useEffect(() => {
    if (!templateMenuFolderId) return;
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Element;
      if (!target.closest('[data-template-menu]') && !target.closest('[data-template-btn]')) {
        setTemplateMenuFolderId(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, [templateMenuFolderId]);

  const [isDragOver, setIsDragOver] = useState(false);

  // During drag events dataTransfer.files is empty (protected mode); only `types` reveals files. `files` fills at drop.
  const isFileImportDrag = (e: React.DragEvent) => e.dataTransfer.types.includes('Files');

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (isFileImportDrag(e)) {
      setIsDragOver(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    if (!isFileImportDrag(e)) return;
    // dragleave fires at every child boundary; only clear the overlay when leaving the sidebar itself.
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
      setIsDragOver(false);
    }
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    if (isFileImportDrag(e)) {
      setIsDragOver(false);
    }

    if (!onImportNote) return;

    const files = Array.from(e.dataTransfer.files);

    let failCount = 0;
    for (const file of files) {
      try {
        const folderId = primaryNoaFolderId || 'diary';
        const importKind = classifyFolderImportFile(file);
        const title = file.name.replace(/\.[^/.]+$/, '');

        if (importKind.kind === 'text') {
          const text = await file.text();
          onImportNote(title, text, folderId);
          continue;
        }

        if (importKind.kind === 'attachment') {
          const inlinePreview = isInlinePreviewableAttachment(file);
          onImportNote(title, inlinePreview ? `![[${file.name}]]` : `Attached file: ${file.name}`, folderId, file);
          continue;
        }

        failCount++;
      } catch {
        failCount++;
      }
    }
    if (failCount > 0) {
      console.warn(`[Noa] ${failCount} file(s) failed to import via drag-and-drop`);
    }
  };

  return (
    <div 
      className="noa-sidebar-surface noa-sidebar-fade-scope w-full h-full min-h-0 flex flex-col shrink-0 relative"
      // Suppresses hover surfaces and row actions while a tree drag is in
      // flight, the way Obsidian gates them behind `body:not(.is-grabbing)`.
      data-grabbing={draggingId ? 'true' : undefined}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragOver && (
        <div className="absolute inset-0 bg-[color-mix(in_srgb,var(--accent-color,#CC7D5E)_10%,transparent)] border-2 border-dashed border-[var(--accent-color,#CC7D5E)] z-50 flex items-center justify-center pointer-events-none">
          <div className="noa-floating-panel bg-[var(--surface-page,#F9F9F7)] px-4 py-2 border border-[var(--accent-color,#CC7D5E)] font-ui text-[var(--accent-color,#CC7D5E)] flex items-center">
            <Plus size={16} className="mr-2" />
            Drop files to import
          </div>
        </div>
      )}
      {search && (
        // 26px tall, 6px corners, 10px side margins, the icon centred in a 28px slot and 13px text starting 32px in; a
        // hairline ring plus a 1px drop, hover deepens the well. Results filter the tree below as you type. No clear
        // button: Escape clears, and so does the results header's ×.
        <div className="noa-sidebar-search mx-2 mb-[9px] mt-[3px] flex h-[26px] shrink-0 cursor-text items-center gap-0.5 rounded-[6px]" onClick={() => search.inputRef.current?.focus()}>
          <span aria-hidden="true" className="flex size-7 shrink-0 items-center justify-center text-[var(--sidebar-text-muted,#898781)]">
            <Search size={16} />
          </span>
          <input
            ref={search.inputRef}
            type="text"
            value={searchQuery}
            placeholder="Search"
            aria-label="Search notes"
            className="noa-sidebar-search-input min-w-0 flex-1 bg-transparent text-xs font-ui outline-none"
            onChange={(event) => search.onChange(event.target.value)}
            onFocus={search.onFocus}
            onBlur={search.onBlur}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                search.onDismiss();
                event.currentTarget.blur();
              }
            }}
          />
        </div>
      )}
      {/* Vertical rhythm by centre line: titlebar 22px, this row 60px, first tree row ~98px — two equal 38px steps. */}
      <div className="noa-sidebar-toolbar-mask h-8 flex items-center pl-[10px] pr-2 gap-0.5 shrink-0 z-10 overflow-visible">
        {/* The toolbar doubles as the workspace heading; low-frequency view actions live behind ⋯. */}
        <span className="min-w-0 flex-1 truncate pl-[5px] text-micro uppercase tracking-widest text-[var(--sidebar-text-muted,#898781)] font-ui">
          {blankCreateTarget === VAULT_ROOT_FOLDER_ID ? 'Markdown folder' : 'Notes'}
        </span>
        <button
          onClick={() => onCreateNote(blankCreateTarget)}
          className="flex size-6 items-center justify-center rounded-md noa-sidebar-hover-surface text-[var(--sidebar-text-muted,#898781)] hover:text-[var(--text-primary,#2D2D2B)] transition-colors noa-press"
          title="New note  ⌘N"
          aria-label="New note"
        >
          <SquarePen size={16} />
        </button>
        <button
          onClick={() => createFolder(blankCreateTarget === VAULT_ROOT_FOLDER_ID ? VAULT_ROOT_FOLDER_ID : undefined)}
          className="flex size-6 items-center justify-center rounded-md noa-sidebar-hover-surface text-[var(--sidebar-text-muted,#898781)] hover:text-[var(--text-primary,#2D2D2B)] transition-colors noa-press"
          title="New folder"
          aria-label="New folder"
        >
          <FolderPlus size={16} />
        </button>
        <div className="relative">
          <button
            onClick={() => setIsActionsMenuOpen((open) => !open)}
            className={`flex size-6 items-center justify-center rounded-md noa-sidebar-hover-surface text-[var(--sidebar-text-muted,#898781)] hover:text-[var(--text-primary,#2D2D2B)] transition-colors noa-press ${isActionsMenuOpen ? 'noa-sidebar-active-surface' : ''}`}
            title="More"
            aria-label="More sidebar actions"
            aria-haspopup="menu"
            aria-expanded={isActionsMenuOpen}
          >
            <MoreHorizontal size={16} />
          </button>
          {isActionsMenuOpen && (
            <div
              ref={actionsMenuRef}
              role="menu"
              aria-label="Sidebar actions"
              className="absolute right-0 top-full z-50 mt-1 w-52 !rounded-[10px] bg-[var(--surface-page,#F9F9F7)] p-1 font-ui noa-floating-panel rounded-panel"
              onKeyDown={(e) => { if (e.key === 'Escape') setIsActionsMenuOpen(false); }}
            >
              {dailyNotesEnabled && (
                <button
                  role="menuitem"
                  className="noa-sidebar-hover-surface flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-body text-[var(--text-primary,#2D2D2B)]"
                  onClick={() => { setIsActionsMenuOpen(false); onOpenDailyNote?.(); }}
                  aria-label="Open today's daily note"
                >
                  <Calendar size={16} className="shrink-0 text-[var(--sidebar-text-muted,#898781)]" />
                  <span className="flex-1">Today's note</span>
                  <span className="text-xs text-[var(--sidebar-text-muted,#898781)]">⌘⇧K</span>
                </button>
              )}
              <button
                role="menuitem"
                className="noa-sidebar-hover-surface flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-body text-[var(--text-primary,#2D2D2B)] disabled:pointer-events-none disabled:opacity-40"
                disabled={notes.length === 0}
                onClick={() => {
                  setIsActionsMenuOpen(false);
                  if (notes.length === 0) return;
                  onSelectNote(notes[Math.floor(Math.random() * notes.length)].id);
                }}
              >
                <Dices size={16} className="shrink-0 text-[var(--sidebar-text-muted,#898781)]" />
                Random note
              </button>
              <button
                role="menuitem"
                className="noa-sidebar-hover-surface flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-body text-[var(--text-primary,#2D2D2B)]"
                onClick={() => {
                  setIsActionsMenuOpen(false);
                  if (foldersExpandedByDefault) setRevealActiveBranch(false);
                  setFoldersExpandedByDefault((value) => !value);
                  setFolderTreeResetKey((value) => value + 1);
                }}
              >
                {foldersExpandedByDefault
                  ? <ChevronsDownUp size={16} className="shrink-0 text-[var(--sidebar-text-muted,#898781)]" />
                  : <ChevronsUpDown size={16} className="shrink-0 text-[var(--sidebar-text-muted,#898781)]" />}
                {foldersExpandedByDefault ? 'Collapse all folders' : 'Expand all folders'}
              </button>
              <div className="mx-2.5 my-1 h-px bg-[var(--divider-subtle)]" />
              <div className="px-2.5 pb-1 pt-1 text-xs text-[var(--sidebar-text-muted,#898781)]">Sort by</div>
              {NOTE_SORT_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  role="menuitemradio"
                  aria-checked={option.value === noteSortOrder}
                  className="noa-sidebar-hover-surface flex h-8 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-body text-[var(--text-primary,#2D2D2B)]"
                  onClick={() => { setNoteSortOrder(option.value); setIsActionsMenuOpen(false); }}
                >
                  <span className="flex w-3.5 shrink-0 justify-center">
                    {option.value === noteSortOrder && <Check size={16} />}
                  </span>
                  {option.label}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {pendingDelete && (
        <div className="noa-confirm-reveal bg-[color-mix(in_srgb,var(--accent-color,#CC7D5E)_10%,transparent)] px-3 py-2.5 flex flex-col gap-2 font-ui shrink-0 z-10">
          <p className="text-xs leading-relaxed text-[var(--text-primary,#2D2D2B)]">
            Delete "{pendingDelete.name}"?{' '}
            {pendingDelete.type === 'folder'
              ? (() => {
                  const target = folders.find((folder) => folder.id === pendingDelete.id);
                  const count = target ? getFolderSubtreeNoteCount(target.id) : notes.filter(n => n.folder === pendingDelete.id).length;
                  const targetIsVault = target ? isVaultFolder(target) : false;
                  if (count > 0) {
                    const subtreeIds = new Set(
                      folders
                        .filter((f) =>
                          f.id === target?.id
                          || (isVaultFolder(f) === targetIsVault && f.name.startsWith((target?.name ?? '') + '/')))
                        .map((f) => f.id)
                    );
                    const affectedNotes = notes.filter((n) => subtreeIds.has(n.folder));
                    const preview = affectedNotes.slice(0, 5);
                    return (
                      <>
                        <span>{targetIsVault
                          ? `This folder and its subfolders contain ${count} note${count !== 1 ? 's' : ''}. Those notes will be moved to .trash in the connected folder; attachments and other files are kept.`
                          : `This folder and its subfolders contain ${count} note${count !== 1 ? 's' : ''}. All notes will be permanently deleted.`}</span>
                        <ul className="mt-1 list-disc list-inside">
                          {preview.map((n) => (
                            <li key={n.id} className="truncate">{n.title}</li>
                          ))}
                          {affectedNotes.length > 5 && <li>…and {affectedNotes.length - 5} more</li>}
                        </ul>
                      </>
                    );
                  }
                  return targetIsVault
                    ? 'Deleted notes can be restored from .trash in the connected folder using your file manager. Empty folders will be removed; other files are kept.'
                    : 'This cannot be undone.';
                })()
              : (() => {
                  const note = notes.find((n) => n.id === pendingDelete.id);
                  if (note?.origin === 'vault') {
                    return `This will move "${note.vaultPath ?? `${note.title}.md`}" to .trash in the connected folder. Restore it using your file manager.`;
                  }
                  return 'You can undo this right after deleting.';
                })()}
          </p>
          <div className="flex gap-2">
            <button
              onClick={() => {
                if (pendingDelete.type === 'note') onDeleteNote(pendingDelete.id);
                else onDeleteFolder(pendingDelete.id);
                setPendingDelete(null);
              }}
              className="h-6 rounded-md px-3 text-xs min-w-16 text-center bg-[#D45555] text-white border border-transparent shadow-[0_1px_2px_rgba(45,45,43,0.12)] transition-opacity hover:opacity-90 noa-press"
            >
              Delete
            </button>
            <button
              onClick={() => setPendingDelete(null)}
              className="noa-confirm-btn noa-sidebar-hover-surface h-6 rounded-md px-3 text-xs min-w-16 text-center bg-[var(--surface-page,#F9F9F7)] border border-[var(--divider-subtle)] transition-colors noa-press"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Bulk selection action bar */}
      {selectedNoteIds.size > 0 && (
        <div className="bg-[color-mix(in_srgb,var(--accent-color,#CC7D5E)_10%,transparent)] px-3 py-1.5 flex items-center justify-between shrink-0 font-ui">
          <span className="text-xs text-[var(--sidebar-text,#52514E)]">{selectedNoteIds.size} selected</span>
          <div className="flex items-center gap-1.5">
            {!pendingBulkDelete ? (
              <>
                <button
                  onClick={() => setPendingBulkDelete(true)}
                  className="noa-confirm-btn px-2 py-0.5 text-xs min-w-16 text-center bg-[#D45555] text-white border border-[var(--divider-subtle)] hover:opacity-90 noa-press"
                >
                  Delete
                </button>
                <button
                  onClick={() => setSelectedNoteIds(new Set())}
                  className="noa-confirm-btn noa-sidebar-hover-surface px-2 py-0.5 text-xs min-w-16 text-center bg-[var(--surface-page,#F9F9F7)] border border-[var(--divider-subtle)] noa-press"
                >
                  Cancel
                </button>
              </>
            ) : (
              <>
                <span className="text-xs text-[#C24444]">Delete {selectedNoteIds.size} note{selectedNoteIds.size !== 1 ? 's' : ''}?</span>
                {notes.some((n) => selectedNoteIds.has(n.id) && n.origin === 'vault') && (
                  <span className="text-xs text-[#C24444]">Connected-folder notes will be moved to .trash on disk. Restore them using your file manager.</span>
                )}
                <button
                  onClick={() => {
                    if (onDeleteNotes) onDeleteNotes([...selectedNoteIds]);
                    else selectedNoteIds.forEach((id) => onDeleteNote(id));
                    setSelectedNoteIds(new Set());
                    setPendingBulkDelete(false);
                  }}
                  className="noa-confirm-btn px-2 py-0.5 text-xs min-w-16 text-center bg-[#D45555] text-white border border-[var(--divider-subtle)] hover:opacity-90 noa-press"
                >
                  Confirm
                </button>
                <button
                  onClick={() => setPendingBulkDelete(false)}
                  className="noa-confirm-btn noa-sidebar-hover-surface px-2 py-0.5 text-xs min-w-16 text-center bg-[var(--surface-page,#F9F9F7)] border border-[var(--divider-subtle)] noa-press"
                >
                  Cancel
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {blankMenu && createPortal(
        <div
          ref={blankMenuRef}
          role="menu"
          aria-label="Sidebar actions"
          className="fixed z-[90] w-44 !rounded-[10px] bg-[var(--surface-page,#F9F9F7)] p-1 font-ui noa-floating-panel rounded-panel"
          style={{ left: blankMenu.x, top: blankMenu.y }}
          onKeyDown={(e) => { if (e.key === 'Escape') setBlankMenu(null); }}
        >
          <button
            role="menuitem"
            className="noa-sidebar-hover-surface flex h-8 w-full items-center rounded-lg px-2.5 text-left text-body text-[var(--text-primary,#2D2D2B)]"
            onClick={() => { setBlankMenu(null); onCreateNote(blankCreateTarget); }}
          >
            New note
          </button>
          <button
            role="menuitem"
            className="noa-sidebar-hover-surface flex h-8 w-full items-center rounded-lg px-2.5 text-left text-body text-[var(--text-primary,#2D2D2B)]"
            onClick={() => { setBlankMenu(null); createFolder(blankCreateTarget === VAULT_ROOT_FOLDER_ID ? VAULT_ROOT_FOLDER_ID : undefined); }}
          >
            New folder
          </button>
        </div>,
        document.body,
      )}

      {/* Main Content Section */}
      {/* The toolbar seam's fade is driven by this scroller's scroll timeline in CSS (see .noa-sidebar-fade-scope). */}
      <div
        className="noa-sidebar-scroll noa-sidebar-scroll-fade group/tree flex-1 min-h-0 overflow-y-auto overflow-x-hidden"
        // Rows stop propagation of their own context menu, so this only sees blank space.
        onContextMenu={searchQuery ? undefined : (e) => {
          e.preventDefault();
          setBlankMenu({
            x: Math.max(8, Math.min(e.clientX, window.innerWidth - 184)),
            y: Math.max(8, Math.min(e.clientY, window.innerHeight - 72)),
          });
        }}
      >
        <div className="pt-1 pb-2">
          {searchQuery ? (
              <div>
                <div className="text-xs text-[var(--sidebar-text-muted,#898781)] mb-1 mx-2 pl-3 pr-1 h-6 font-ui flex items-center justify-between">
                  {/* With no hits the list below says so; the header keeps only the close button. */}
                  <span>{searchResults.length > 0 && <><span className="tabular-nums">{searchResults.length}</span> {searchResults.length === 1 ? 'result' : 'results'}</>}</span>
                  {onClearSearch && (
                    <button
                      onClick={onClearSearch}
                      className="noa-sidebar-hover-surface text-[var(--sidebar-text-muted,#898781)] hover:text-[var(--sidebar-text,#52514E)] noa-press shrink-0 flex size-5 items-center justify-center rounded-md"
                      title="Close search"
                    >
                      <X size={16} />
                    </button>
                  )}
                </div>
                {searchResults.map(result => (
                  <div
                    key={result.note.id}
                    data-testid="search-result"
                    data-active={activeNoteId === result.note.id || undefined}
                    className={`noa-search-hit mx-2 rounded-lg px-3 py-2 cursor-pointer font-ui ${activeNoteId === result.note.id ? 'noa-ink-selected' : 'noa-sidebar-hover-surface-subtle'} transition-colors`}
                    onClick={() => onSelectNote(result.note.id)}
                  >
                    <div className="noa-search-hit-title flex h-5 items-center gap-2 text-sm">
                      <FileText size={16} className="shrink-0 text-[var(--sidebar-text-muted,#898781)]" />
                      <span className="truncate" data-capture-redact={activeNoteId === result.note.id ? undefined : ''}>
                        {result.titleSnippet ? <HighlightedText text={result.titleSnippet} /> : 'Untitled'}
                      </span>
                    </div>
                    {result.contentSnippet && (
                      <div className="mt-0.5 pl-[22px] text-xs leading-[18px] text-[var(--sidebar-text-muted,#898781)] break-words line-clamp-2" data-capture-redact={activeNoteId === result.note.id ? undefined : ''}>
                        <HighlightedText text={result.contentSnippet} />
                      </div>
                    )}
                    {result.note.tags && result.note.tags.length > 0 && (
                      <div className="mt-0.5 truncate pl-[22px] text-xs leading-[18px] text-[var(--sidebar-text-muted,#898781)]" data-capture-redact={activeNoteId === result.note.id ? undefined : ''}>
                        {result.note.tags.map(tag => `#${tag}`).join('  ')}
                      </div>
                    )}
                  </div>
                ))}
                {searchResults.length === 0 && (
                  <div className="noa-hint-in text-[var(--sidebar-text-muted,#898781)] px-2 py-4 font-ui text-sm text-center">
                    No matches found
                  </div>
                )}
              </div>
            ) : (
              <>
              <div
                data-testid="sidebar-file-tree"
                className="pt-0.5 outline-none"
                role="tree"
                aria-label="Notes"
                tabIndex={treeHasFocus ? -1 : 0}
                onFocus={(e) => {
                  setTreeHasFocus(true);
                  if (e.target !== e.currentTarget) return;
                  const rows = e.currentTarget.querySelectorAll<HTMLElement>(VISIBLE_TREE_ROWS);
                  (Array.from(rows).find((row) => row.getAttribute('aria-selected') === 'true') ?? rows[0])?.focus();
                }}
                onBlur={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setTreeHasFocus(false);
                }}
                onKeyDown={handleTreeKeyDown}
              >
                {/* Noa-native notes — flat root, no wrapper node */}
                <div
                  onDragEnter={markNoaRootTarget}
                  onDragOver={markNoaRootTarget}
                  onDrop={(e) => handleDropItem(null, e)}
                  className={dropTargetId === NOA_ROOT_DROP_TARGET_ID ? 'noa-sidebar-drop-root' : ''}
                >
                  {noaFolderTree.map((node) => renderFolderNode(node, 0, activeNoteId))}
                  {rootNoaNotes.map((note) => (
                    <SidebarNoteRow
                      key={note.id}
                      note={note}
                      depth={0}
                      isActive={activeNoteId === note.id}
                      isSelected={selectedNoteIds.has(note.id)}
                      isDragging={draggingId === note.id}
                      onSelect={handleNoteRowSelect}
                      onRequestDelete={handleNoteRowDelete}
                      onRename={onRenameNote}
                      onDuplicate={onDuplicateNote}
                      onDragStart={handleDragStartItem}
                      onDragEnd={handleDragEndItem}
                    />
                  ))}
                </div>

                {/* Connected vault section — ownership is origin, not import provenance. */}
                {(vaultFolderTree.length > 0 || rootVaultNotes.length > 0) && (
                  <>
                    {/* Only labelled when Noa rows sit above it; otherwise the toolbar heading already names the vault. */}
                    {(noaFolderTree.length > 0 || rootNoaNotes.length > 0) && (
                    <div className="mx-2 pl-2 pr-2 pb-3 pt-3">
                      <span className="text-micro uppercase tracking-widest text-[var(--sidebar-text-muted,#898781)] font-ui">Markdown folder</span>
                    </div>
                    )}
                    <div
                      onDragEnter={markVaultRootTarget}
                      onDragOver={markVaultRootTarget}
                      onDrop={(e) => handleDropItem(null, e, true)}
                      onDragEnd={handleDragEndItem}
                      className={dropTargetId === IMPORT_ROOT_DROP_TARGET_ID ? 'noa-sidebar-drop-root' : ''}
                    >
                      {vaultFolderTree.map((node) => renderFolderNode(node, 0, activeNoteId))}
                      {rootVaultNotes.map((note) => (
                        <SidebarNoteRow
                          key={note.id}
                          note={note}
                          depth={0}
                          isActive={activeNoteId === note.id}
                          isSelected={selectedNoteIds.has(note.id)}
                          isDragging={draggingId === note.id}
                          onSelect={handleNoteRowSelect}
                          onRequestDelete={handleNoteRowDelete}
                          onRename={onRenameNote}
                          onDuplicate={onDuplicateNote}
                          onDragStart={handleDragStartItem}
                          onDragEnd={handleDragEndItem}
                        />
                      ))}
                    </div>
                  </>
                )}
              </div>
              </>
            )}
          </div>
        </div>

      <VaultFooter
        {...vault}
      />
    </div>
  );
});
