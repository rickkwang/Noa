import React, { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useOutsidePointerDown } from '../../hooks/useOutsidePointerDown';
import { TocPanel } from './TocPanel';
import { Eye, Edit2, MoreHorizontal, Outline } from '@/src/lib/icons';

interface EditorActionsProps {
  viewMode: 'edit' | 'preview';
  setViewMode: (mode: 'edit' | 'preview') => void;
  onExportMd: () => void;
  onExportHtml: () => void;
  onExportPdf: () => void;
  onToggleHistory?: () => void;
  isHistoryOpen?: boolean;
  headings: { level: number; text: string; lineIndex: number }[];
  isTocOpen: boolean;
  onToggleToc: () => void;
  onCloseToc: () => void;
  onJumpToLine: (lineIndex: number) => void;
  exportSlot?: HTMLElement | null;
}

export function EditorActions({
  viewMode,
  setViewMode,
  onExportMd,
  onExportHtml,
  onExportPdf,
  onToggleHistory,
  isHistoryOpen,
  headings,
  isTocOpen,
  onToggleToc,
  onCloseToc,
  onJumpToLine,
  exportSlot,
}: EditorActionsProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const outlineRef = useRef<HTMLDivElement>(null);
  useOutsidePointerDown(menuOpen, (target) => menuRef.current?.contains(target), () => setMenuOpen(false));
  useOutsidePointerDown(isTocOpen, (target) => outlineRef.current?.contains(target), onCloseToc);

  useEscapeKey(menuOpen || isTocOpen, () => { setMenuOpen(false); onCloseToc(); });

  const nextViewMode = viewMode === 'edit' ? 'preview' : 'edit';
  const nextViewLabel = nextViewMode === 'edit' ? 'Live Preview' : 'Reading view';
  const NextViewModeIcon = nextViewMode === 'edit' ? Edit2 : Eye;
  const buttonClass = 'noa-icon-button noa-press transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-default text-ink-solid hover:text-ink hover:bg-wash';
  const itemClass = `noa-menu-row cursor-pointer transition-colors whitespace-nowrap ${
    'hover:bg-wash text-ink-strong'
  }`;

  const exportMenu = (
      <div ref={menuRef} className="relative">
        <button
          onClick={() => setMenuOpen((v) => !v)}
          className={`${buttonClass} ${menuOpen || isHistoryOpen ? 'noa-ink-selected' : ''}`}
          title="More actions"
          aria-label="More actions"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
        >
          <MoreHorizontal />
        </button>
        {menuOpen && (
          <div
            role="menu"
            className="absolute right-0 top-full mt-bond z-menu flex flex-col p-bond min-w-[168px] rounded-panel font-ui shadow-floating bg-sheet"
          >
            {onToggleHistory && (
              <>
                <button role="menuitem" onClick={() => { onToggleHistory(); setMenuOpen(false); }} className={itemClass}>
                  Version History
                </button>
                <div className="mx-item my-bond h-[0.5px] bg-divider" />
              </>
            )}
            <button role="menuitem" onClick={() => { onExportMd(); setMenuOpen(false); }} className={itemClass}>
              Export as Markdown
            </button>
            <button role="menuitem" onClick={() => { onExportHtml(); setMenuOpen(false); }} className={itemClass}>
              Export as HTML
            </button>
            <button role="menuitem" onClick={() => { onExportPdf(); setMenuOpen(false); }} className={itemClass}>
              Export as PDF
            </button>
          </div>
        )}
      </div>
  );

  return (
    <div className="flex items-center gap-bond shrink-0" style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}>
      <div ref={outlineRef} className="relative">
        <button
          onClick={onToggleToc}
          disabled={headings.length === 0}
          className={`${buttonClass} ${isTocOpen ? 'noa-ink-selected' : ''}`}
          title="Outline"
          aria-label="Outline"
          aria-expanded={isTocOpen}
        >
          <Outline />
        </button>
        {isTocOpen && <TocPanel headings={headings} onJumpToLine={onJumpToLine} onClose={onCloseToc} />}
      </div>
      <button
        onClick={() => setViewMode(nextViewMode)}
        className={buttonClass}
        title={`Switch to ${nextViewLabel} (⌘E)`}
        aria-label={`Switch to ${nextViewLabel}`}
        aria-description={`Current view: ${viewMode === 'edit' ? 'Live Preview' : 'Reading view'}`}
      >
        <NextViewModeIcon />
      </button>
      {exportSlot ? createPortal(exportMenu, exportSlot) : exportMenu}
    </div>
  );
}
