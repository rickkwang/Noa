import { useCallback, useMemo, useRef, useState } from 'react';
import { Folder, Note } from '../types';

export type CommandItem = {
  id: string;
  label: string;
  action: () => void;
  group: 'commands' | 'notes';
  /** Display-only; the bindings live in useGlobalShortcuts. */
  shortcut?: string;
  /** Muted secondary text, e.g. the note's folder name. */
  detail?: string;
  /** Note rows name other notes, so window capture must hide them. */
  redact?: boolean;
};

const MAX_NOTE_RESULTS = 8;

type UseCommandPaletteOptions = {
  notes: Note[];
  folders: Folder[];
  onCreateNote: () => void;
  onCreateNoteWithTitle: (title: string) => void;
  onOpenDailyNote: () => void;
  onOpenSettings: () => void;
  onFocusSearch: () => void;
  onOpenNoteById: (id: string) => void;
  /** Desktop only; omitted on web, where the command is not offered. */
  onCaptureWindow?: () => void;
};

export function useCommandPalette({
  notes,
  folders,
  onCreateNote,
  onCreateNoteWithTitle,
  onOpenDailyNote,
  onOpenSettings,
  onFocusSearch,
  onOpenNoteById,
  onCaptureWindow,
}: UseCommandPaletteOptions) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQueryState] = useState('');
  // Index of the row Enter runs; reset on query change so it never points past the end.
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const setQuery = useCallback((next: string) => {
    setQueryState(next);
    setSelectedIndex(0);
  }, []);

  const close = useCallback(() => {
    setIsOpen(false);
    setQuery('');
  }, [setQuery]);

  const run = useCallback((action: () => void) => {
    action();
    close();
  }, [close]);

  const items = useMemo(() => {
    if (!isOpen) return [];
    const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl+';
    const shift = mod === '⌘' ? '⇧' : 'Shift+';
    const base: CommandItem[] = [
      { id: 'new-note', label: 'New note', action: onCreateNote, group: 'commands', shortcut: `${mod}N` },
      { id: 'open-daily-note', label: "Open today's daily note", action: onOpenDailyNote, group: 'commands', shortcut: `${mod}${shift}K` },
      { id: 'open-settings', label: 'Open settings', action: onOpenSettings, group: 'commands' },
      { id: 'focus-search', label: 'Focus search', action: onFocusSearch, group: 'commands', shortcut: `${mod}F` },
      ...(onCaptureWindow
        ? [{ id: 'capture-window', label: 'Capture window (hide names)', action: onCaptureWindow, group: 'commands' as const, shortcut: `${mod}${shift}S` }]
        : []),
    ];

    const trimmedQuery = query.trim();
    const normalizedQuery = trimmedQuery.toLowerCase();

    const filteredBase = normalizedQuery
      ? base.filter((item) => item.label.toLowerCase().includes(normalizedQuery))
      : base;

    const folderNames = new Map(folders.map((folder) => [folder.id, folder.name]));
    // Most recently edited first; with a query, title-prefix matches rank above substring matches.
    const rank = (note: Note) => (normalizedQuery && !note.title.toLowerCase().startsWith(normalizedQuery) ? 1 : 0);
    const recency = (note: Note) => Date.parse(note.updatedAt) || 0;
    const noteCommands: CommandItem[] = notes
      .filter((note) => !normalizedQuery || note.title.toLowerCase().includes(normalizedQuery))
      .sort((a, b) => rank(a) - rank(b) || recency(b) - recency(a))
      .slice(0, MAX_NOTE_RESULTS)
      .map((note) => ({
        id: `note-${note.id}`,
        label: note.title || 'Untitled',
        action: () => onOpenNoteById(note.id),
        group: 'notes',
        detail: folderNames.get(note.folder),
        redact: true,
      }));

    const hasExactTitle = notes.some((note) => note.title.toLowerCase() === normalizedQuery);
    const createCommand: CommandItem[] = trimmedQuery && !hasExactTitle
      ? [{ id: 'create-note-from-query', label: `Create note "${trimmedQuery}"`, action: () => onCreateNoteWithTitle(trimmedQuery), group: 'notes' }]
      : [];

    return [...filteredBase, ...noteCommands, ...createCommand];
  }, [folders, isOpen, notes, onCaptureWindow, onCreateNote, onCreateNoteWithTitle, onFocusSearch, onOpenDailyNote, onOpenNoteById, onOpenSettings, query]);

  // Wraps at both ends. Steps from the clamped index: the list can shrink while open.
  const moveSelection = useCallback((delta: number) => {
    setSelectedIndex((current) => {
      if (items.length === 0) return 0;
      const from = Math.min(current, items.length - 1);
      return (from + delta + items.length) % items.length;
    });
  }, [items.length]);

  const activeIndex = Math.min(selectedIndex, Math.max(items.length - 1, 0));

  return {
    isOpen,
    setIsOpen,
    query,
    setQuery,
    inputRef,
    items,
    selectedIndex: activeIndex,
    setSelectedIndex,
    moveSelection,
    close,
    run,
  };
}
