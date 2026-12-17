import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { getFolderParentPath } from '../../lib/pathUtils';
import { Folder as FolderType } from '../../types';
import { ChevronRight, FileText, Plus, Trash2, Folder, FolderOpen, FolderPlus } from '@/src/lib/icons';

interface FileNodeProps {
  name: string;
  isFolder?: boolean;
  showFolderChevron?: boolean;
  /** A folder's rows, built the first time it opens. */
  children?: () => React.ReactNode;
  defaultOpen?: boolean;
  revealForNoteId?: string;
  isActive?: boolean;
  isSelected?: boolean;
  onClick?: (e: React.MouseEvent | React.KeyboardEvent) => void;
  onDelete?: () => void;
  onRename?: (newName: string) => string | void;
  icon?: React.ElementType;
  onAdd?: () => void;
  onAddFolder?: () => void;
  onNewNote?: () => void;
  onDuplicate?: () => void;
  onCopyLink?: () => void;
  draggable?: boolean;
  onDragStart?: (e: React.DragEvent) => void;
  onDragEnter?: (e: React.DragEvent) => void;
  onDragOver?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
  onDragEnd?: () => void;
  isDropTarget?: boolean;
  isDragging?: boolean;
  addButtonProps?: Record<string, unknown>;
  depth?: number;
  // The active note sits somewhere below this folder: its branch guide stays visible.
  hasActiveDescendant?: boolean;
  // A just-created folder opens straight into rename; the parent clears the flag in onAutoRenameStart.
  autoRename?: boolean;
  onAutoRenameStart?: () => void;
}

export interface FolderTreeNode {
  folder: FolderType;
  children: FolderTreeNode[];
}

export function buildFolderTree(folders: FolderType[]): FolderTreeNode[] {
  const sorted = [...folders].sort((a, b) => a.name.localeCompare(b.name));
  const seenNames = new Set<string>();
  const unique = sorted.filter((f) => {
    if (seenNames.has(f.name)) return false;
    seenNames.add(f.name);
    return true;
  });
  const nodeByPath = new Map<string, FolderTreeNode>();
  const roots: FolderTreeNode[] = [];

  for (const folder of unique) {
    const node: FolderTreeNode = { folder, children: [] };
    nodeByPath.set(folder.name, node);
  }

  for (const folder of unique) {
    const node = nodeByPath.get(folder.name);
    if (!node) continue;
    const parentPath = getFolderParentPath(folder.name);
    const parent = parentPath ? nodeByPath.get(parentPath) : null;
    if (parent) {
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }

  const sortNodes = (nodes: FolderTreeNode[]) => {
    nodes.sort((a, b) => a.folder.name.localeCompare(b.folder.name));
    nodes.forEach((node) => sortNodes(node.children));
  };
  sortNodes(roots);
  return roots;
}

export const FileNode = React.memo(({
  name, isFolder, children, defaultOpen = false, revealForNoteId, showFolderChevron = false, isActive, isSelected,
  onClick, onDelete, onRename, icon: Icon = FileText,
  onAdd, onAddFolder, onNewNote, onDuplicate, onCopyLink, draggable, onDragStart, onDragEnter, onDragOver,
  onDrop, onDragEnd, isDropTarget, isDragging, addButtonProps = {}, depth = 0, hasActiveDescendant = false,
  autoRename = false, onAutoRenameStart,
}: FileNodeProps) => {
  const [isOpen, setIsOpen] = useState(defaultOpen);
  // A folder that has never been opened mounts nothing; once opened its rows stay for the height animation.
  const [hasOpened, setHasOpened] = useState(isOpen);
  if (isOpen && !hasOpened) setHasOpened(true);
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState(name);
  const [renameError, setRenameError] = useState<string | null>(null);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuItemClass = 'noa-sidebar-hover-surface flex h-8 w-full items-center rounded-lg px-2.5 text-left text-body text-[var(--text-primary,#2D2D2B)]';

  // `defaultOpen` is a one-way trigger: turning it on opens this node, while
  // turning it off must not close a branch the user opened by hand. Collapse
  // all remounts the tree instead, so the closed state comes from useState.
  useEffect(() => {
    if (defaultOpen) setIsOpen(true);
  }, [defaultOpen]);

  useEffect(() => {
    if (revealForNoteId) setIsOpen(true);
  }, [revealForNoteId]);

  useEffect(() => {
    if (!menuPosition) return;
    menuRef.current?.querySelector('button')?.focus();
    const closeOnPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuPosition(null);
    };
    const closeOnScroll = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuPosition(null);
    };
    document.addEventListener('pointerdown', closeOnPointerDown);
    document.addEventListener('scroll', closeOnScroll, true);
    return () => {
      document.removeEventListener('pointerdown', closeOnPointerDown);
      document.removeEventListener('scroll', closeOnScroll, true);
    };
  }, [menuPosition]);

  const openContextMenu = (x: number, y: number) => {
    if (!onRename && !onDelete && !onNewNote && !onAddFolder && !onDuplicate && !onCopyLink) return;
    const itemCount = Number(!!onNewNote) + Number(!!onAddFolder) + Number(!!onDuplicate) + Number(!!onCopyLink)
      + Number(!!onRename) + Number(!!onDelete);
    const menuHeight = 8 + itemCount * 28 + (onNewNote || onAddFolder ? 9 : 0) + (onDuplicate || onCopyLink ? 9 : 0);
    setMenuPosition({
      x: Math.max(8, Math.min(x, window.innerWidth - 184)),
      y: Math.max(8, Math.min(y, window.innerHeight - menuHeight - 8)),
    });
  };

  const startRename = () => {
    setMenuPosition(null);
    setIsEditing(true);
    setEditName(name);
    setRenameError(null);
  };

  useEffect(() => {
    if (!autoRename) return;
    startRename();
    onAutoRenameStart?.();
  }, [autoRename]); // eslint-disable-line react-hooks/exhaustive-deps -- fires once when the flag arrives

  // Returns false when the name was rejected and the field stays open with the error.
  const handleRenameSubmit = () => {
    const nextName = editName.trim();
    if (!nextName) {
      setRenameError('Name cannot be empty.');
      return false;
    }
    if (nextName !== name) {
      const error = onRename?.(nextName);
      if (typeof error === 'string' && error.length > 0) {
        setRenameError(error);
        return false;
      }
    }
    setRenameError(null);
    setIsEditing(false);
    return true;
  };

  const cancelRename = () => {
    setIsEditing(false);
    setEditName(name);
    setRenameError(null);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      handleRenameSubmit();
    } else if (e.key === 'Escape') {
      cancelRename();
    }
  };

  return (
    /* Drop handlers sit on the whole node — title plus subtree — not on the
       title row, so that dragging over a note inside a folder resolves to that
       folder rather than bubbling past it to the root. Obsidian binds its drop
       target to `.nav-folder` for exactly this reason; the handlers stop
       propagation, so the innermost folder under the cursor wins. */
    <div
      className={`font-ui noa-sidebar-tree-item ${isFolder && isDropTarget ? 'noa-sidebar-drop-branch' : ''}`}
      onDragEnter={onDragEnter}
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      <div
        ref={rowRef}
        /* While dragging, the row carries ONLY the dragging fill: emitting the
           hover class too would hand the background to the hover wash, whose
           `!important` out-specifies the fill (and Chromium freezes :hover at
           dragstart, so it never comes back mid-drag). */
        className={`noa-sidebar-tree-row mb-px relative mx-2 flex min-h-7 items-center justify-between py-0 pr-2 rounded-lg cursor-pointer select-none group ${
          isDragging
            ? 'noa-sidebar-row-dragging'
            : isDropTarget
              ? 'noa-sidebar-drop-row'
              : isSelected
                ? 'noa-ink-selected'
                : (isActive ? 'noa-sidebar-active-surface' : 'noa-sidebar-hover-surface-subtle')
        }`}
        style={{ paddingLeft: 6 + depth * 16 }}
        draggable={draggable}
        // Roving focus: the tree (Sidebar) moves focus between rows with the arrow keys, so rows sit out of the Tab order.
        tabIndex={-1}
        role="treeitem"
        aria-level={depth + 1}
        aria-expanded={isFolder ? isOpen : undefined}
        aria-selected={!!isActive}
        aria-haspopup="menu"
        onDragStart={onDragStart}
        onDragEnd={onDragEnd}
        onClick={(e) => {
          if (isFolder) setIsOpen(!isOpen);
          if (onClick) onClick(e);
        }}
        onContextMenu={(e) => {
          if (isEditing) return;
          e.preventDefault();
          e.stopPropagation();
          openContextMenu(e.clientX, e.clientY);
        }}
        onKeyDown={(e) => {
          if (isEditing) return;
          // Enter and Space act like a click, but only on the row itself: keys from the rename field
          // or a nested button belong to that element.
          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            // Ignore auto-repeat, so a held key does not toggle a folder on every repeat.
            if (e.repeat) return;
            if (isFolder) setIsOpen(!isOpen);
            if (onClick) onClick(e);
            return;
          }
          // Right opens a closed folder and Left closes an open one; otherwise the key bubbles to the tree's navigation.
          if (isFolder && e.target === e.currentTarget && (e.key === 'ArrowRight' ? !isOpen : e.key === 'ArrowLeft' && isOpen)) {
            e.preventDefault();
            e.stopPropagation();
            setIsOpen(!isOpen);
            return;
          }
          if (e.key !== 'ContextMenu' && !(e.shiftKey && e.key === 'F10')) return;
          e.preventDefault();
          const rect = e.currentTarget.getBoundingClientRect();
          openContextMenu(rect.left + 16, rect.bottom);
        }}
      >
        <div className="flex items-center overflow-hidden flex-1">
          {isFolder && showFolderChevron && (
            <span className="w-4 flex justify-center mr-1 shrink-0">
              <ChevronRight size={16} style={{ transition: 'transform var(--dur-base) var(--ease-out)', transform: isOpen ? 'rotate(90deg)' : 'rotate(0deg)' }} />
            </span>
          )}
          <span className={`mr-2.5 flex size-4 shrink-0 items-center justify-center ${isDragging || isSelected ? '' : isActive ? 'text-[var(--text-primary,#2D2D2B)]' : 'opacity-75'}`}>
            {(() => {
              const RenderIcon = isFolder ? (isOpen ? FolderOpen : Folder) : Icon;
              return <RenderIcon size={16} />;
            })()}
          </span>
          {isEditing ? (
            <input
              autoFocus
              value={editName}
              onChange={(e) => {
                setEditName(e.target.value);
                if (renameError) setRenameError(null);
              }}
              // Clicking away from a rejected name abandons the rename instead of leaving the row stuck in edit mode.
              onBlur={() => { if (!handleRenameSubmit()) cancelRename(); }}
              onKeyDown={handleKeyDown}
              className="bg-transparent border-b border-[#2D2D2B] outline-none w-full text-[var(--text-primary,#2D2D2B)] font-ui"
              onClick={(e) => e.stopPropagation()}
            />
          ) : (
            <span className={`noa-fade-truncate ${isActive && !isDragging ? 'text-[var(--text-primary,#2D2D2B)]' : ''}`} data-capture-redact={isActive && !isFolder ? undefined : ''} title={name}>
              {name}
            </span>
          )}
        </div>
        <div className="noa-sidebar-row-actions flex items-center opacity-0 group-hover:opacity-100 group-hover:delay-100 transition-opacity duration-150 ease-out shrink-0 ml-2">
          {isFolder && onAddFolder && (
            <button
              onClick={(e) => { e.stopPropagation(); onAddFolder(); }}
              className="hover:text-[var(--accent-color,#CC7D5E)] p-1"
              title="Add subfolder"
              tabIndex={-1}
              aria-label={`Add subfolder in ${name}`}
            >
              <FolderPlus size={16} />
            </button>
          )}
          {isFolder && onAdd && (
            <button
              {...addButtonProps}
              onClick={(e) => { e.stopPropagation(); onAdd(); }}
              className="hover:text-[var(--accent-color,#CC7D5E)] p-1"
              title="Add"
              tabIndex={-1}
              aria-label={`New note in ${name}`}
            >
              <Plus size={16} />
            </button>
          )}
          {onDelete && (
            <button
              onClick={(e) => { e.stopPropagation(); onDelete(); }}
              className="hover:text-[#D45555] p-1"
              title="Delete"
              tabIndex={-1}
              aria-label={`Delete ${name}`}
            >
              <Trash2 size={16} />
            </button>
          )}
        </div>
      </div>
      {menuPosition && createPortal(
        <div
          ref={menuRef}
          role="menu"
          aria-label={`${name} actions`}
          className="fixed z-[90] w-44 max-h-[calc(100vh-16px)] overflow-y-auto rounded-panel bg-[var(--surface-page,#F9F9F7)] p-1 font-ui noa-floating-panel"
          style={{ left: menuPosition.x, top: menuPosition.y }}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) setMenuPosition(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setMenuPosition(null);
              rowRef.current?.focus();
            } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
              const index = items.indexOf(document.activeElement as HTMLButtonElement);
              items[(index + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
            }
          }}
        >
          {onNewNote && <button role="menuitem" className={menuItemClass} onClick={() => { setMenuPosition(null); onNewNote(); }}>New note</button>}
          {onAddFolder && <button role="menuitem" className={menuItemClass} onClick={() => { setMenuPosition(null); onAddFolder(); }}>New folder</button>}
          {(onNewNote || onAddFolder) && <div className="mx-1 my-1 h-[0.5px] bg-[var(--divider-subtle)]" />}
          {onDuplicate && <button role="menuitem" className={menuItemClass} onClick={() => { setMenuPosition(null); onDuplicate(); }}>Duplicate</button>}
          {onCopyLink && <button role="menuitem" className={menuItemClass} onClick={() => { setMenuPosition(null); onCopyLink(); }}>Copy link</button>}
          {(onDuplicate || onCopyLink) && <div className="mx-1 my-1 h-[0.5px] bg-[var(--divider-subtle)]" />}
          {onRename && <button role="menuitem" className={menuItemClass} onClick={startRename}>Rename…</button>}
          {onDelete && <button role="menuitem" className={menuItemClass} onClick={() => { setMenuPosition(null); onDelete(); }}>Delete</button>}
        </div>,
        document.body,
      )}
      {isEditing && renameError && (
        <div className="px-2 pt-1 text-micro text-[#C24444] font-ui leading-snug">
          {renameError}
        </div>
      )}
      {isFolder && children && (
        <div
          className="transition-[grid-template-rows] duration-200 ease-out"
          role="group"
          // A collapsed branch stays mounted for the height animation; inert keeps its rows out of focus and the a11y tree.
          inert={isOpen ? undefined : true}
          style={{
            display: 'grid',
            gridTemplateRows: isOpen ? '1fr' : '0fr',
          }}
        >
          {/* Guides show only while the tree is hovered or focused; at rest the tree stays quiet. */}
          <div
            style={{ '--branch-guide-x': `${22 + depth * 16}px` } as React.CSSProperties}
            className={`relative overflow-hidden before:pointer-events-none before:absolute before:inset-y-1 before:left-[var(--branch-guide-x)] before:w-px before:bg-[var(--divider-subtle)] before:transition-opacity before:duration-200 ${hasActiveDescendant ? 'before:opacity-100' : 'before:opacity-0 group-hover/tree:before:opacity-100 group-focus-within/tree:before:opacity-100'}`}
          >
            {hasOpened && children()}
          </div>
        </div>
      )}
    </div>
  );
});
