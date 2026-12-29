import React, { CSSProperties, memo, useSyncExternalStore } from 'react';
import { TITLEBAR_NOTE_ACTIONS_SLOT_ID, TITLEBAR_PANEL_TABS_SLOT_ID, type PaneBadges, type RightTab } from '../constants/rightTabs';
import { useIsDark } from '../hooks/useIsDark';
import type { NoteHistory } from '../hooks/useNoteHistory';
import { themeSurfaces } from '../lib/themePalette';
import { AppSettings } from '../types';
import { PaneMenu } from './rightPanel/PaneMenu';
import { Search, PanelLeft, PanelRight, X, Grid2x2, ArrowLeft, ArrowRight } from '@/src/lib/icons';
import { ICON_SIZE } from '@/src/lib/iconSize';

const dragRegion: CSSProperties & { WebkitAppRegion: string } = { WebkitAppRegion: 'drag' };
const noDragRegion: CSSProperties & { WebkitAppRegion: string } = { WebkitAppRegion: 'no-drag' };

interface TopBarProps {
  settings: AppSettings;
  onToggleSidebar: () => void;
  sidebarToggleRef: React.RefObject<HTMLButtonElement | null>;
  onSidebarPreviewEnter: () => void;
  onSidebarPreviewLeave: () => void;
  onToggleRightPanel: () => void;
  /** Cards currently showing in the right column; empty while it is collapsed. */
  activePanes: readonly RightTab[];
  onTogglePane: (id: RightTab) => void;
  paneBadges: PaneBadges;
  /** A card is expanded over the editor and this bar; the menu button goes
   *  under it rather than floating on top of the card. */
  isRightPanelCovering: boolean;
  isSidebarOpen: boolean;
  isSidebarMaterialActive: boolean;
  isRightPanelOpen: boolean;
  /** The Calendar and Tags rail; its toggle sits beside the panel menu. */
  isNoteRailOpen?: boolean;
  onToggleNoteRail?: () => void;
  /** Set while the right column opens or closes, so the actions ride its edge. */
  rightPanelEdgeTransition?: string;
  isMobile: boolean;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  isSearchOpen: boolean;
  onToggleSearch: () => void;
  onCloseSearch: () => void;
  onSearchBlur: () => void;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  /** The sidebar is showing its own search field, so the titlebar drops its search toggle. */
  hideSearch?: boolean;
  /** Back/forward through opened notes; omitted where the titlebar has no room for it (mobile). */
  noteHistory?: { history: NoteHistory; liveIds: ReadonlySet<string>; navigate: (dir: -1 | 1) => void };
}

// Subscribes on its own so a history step re-renders these two buttons, not the titlebar.
function HistoryButtons({ history, liveIds, navigate, buttonClass }: NonNullable<TopBarProps['noteHistory']> & { buttonClass: string }) {
  useSyncExternalStore(history.subscribe, history.getVersion);
  // aria-disabled rather than disabled: a button that disables under the keyboard drops focus to <body>.
  const className = `${buttonClass} aria-disabled:pointer-events-none aria-disabled:*:opacity-50`;
  return (
    <div className="flex items-center">
      {([[-1, 'Back', ArrowLeft], [1, 'Forward', ArrowRight]] as const).map(([dir, label, Icon]) => {
        const enabled = history.can(dir, liveIds);
        return (
          <button
            key={label}
            onClick={enabled ? () => navigate(dir) : undefined}
            className={className}
            title={label}
            aria-label={label}
            aria-disabled={!enabled || undefined}
          >
            <Icon />
          </button>
        );
      })}
    </div>
  );
}

export default memo(function TopBar({ settings, onToggleSidebar, sidebarToggleRef, onSidebarPreviewEnter, onSidebarPreviewLeave, onToggleRightPanel, activePanes, onTogglePane, paneBadges, isRightPanelCovering, isSidebarOpen, isSidebarMaterialActive, isRightPanelOpen, isNoteRailOpen = false, onToggleNoteRail, rightPanelEdgeTransition, isMobile, searchQuery, onSearchChange, isSearchOpen, onToggleSearch, onCloseSearch, onSearchBlur, searchInputRef, hideSearch = false, noteHistory }: TopBarProps) {
  const isDark = useIsDark(settings.appearance.theme);
  const titlebarBaseColor = themeSurfaces(isDark).primary;
  // Titlebar buttons only answer the pointer: a 7.5% ink block on hover, never a lasting "open" fill or colour.
  const buttonClass = `noa-icon-button cursor-pointer transition-colors text-ink-solid hover:text-ink hover:bg-wash`;
  return (
    <div
      data-titlebar="true"
      data-translucent-sidebar-titlebar={isSidebarMaterialActive ? 'true' : undefined}
      className={`h-11 grid items-center shrink-0 font-ui relative ${isMobile ? 'grid-cols-[minmax(0,1fr)_auto]' : 'grid-cols-3'}`}
      style={{
        ...dragRegion,
        backgroundColor: titlebarBaseColor,
      }}
    >
      {/* Left Section: Traffic lights space + icon + title */}
      <div className={`flex min-w-0 items-center justify-start ${isMobile ? 'pl-item pr-bond' : 'pl-[var(--noa-titlebar-inset)] pr-surface'}`}>
        <div className={`relative z-menu flex min-w-0 items-center gap-bond ${isMobile ? 'w-full' : ''}`} style={noDragRegion}>
          <button
            ref={sidebarToggleRef}
            onClick={onToggleSidebar}
            onMouseEnter={onSidebarPreviewEnter}
            onMouseLeave={onSidebarPreviewLeave}
            className={buttonClass}
            title={isSidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
            aria-label="Toggle sidebar"
            aria-pressed={isSidebarOpen}
          >
            <PanelLeft />
          </button>
          {noteHistory && <HistoryButtons {...noteHistory} buttonClass={buttonClass} />}
          {!hideSearch && <div
            className={`flex h-7 min-w-7 items-center overflow-hidden rounded-md border-[0.5px] transition-[width,background-color,border-color] duration-(--dur-base) ${isMobile && isSearchOpen ? 'flex-1' : ''}`}
            style={{
              width: isSearchOpen
                ? (isMobile ? 'auto' : 'max(1.75rem, min(11rem, calc(100vw - 12rem)))')
                : '1.75rem',
              backgroundColor: isSearchOpen ? 'var(--bg-primary)' : 'transparent',
              borderColor: isSearchOpen ? 'var(--divider-subtle)' : 'transparent',
            }}
          >
            <button
              // Prevent focus: the 28px icon overflows the 26px shell by 2px, and focusing it would scroll the shell and jerk the icon mid-expand.
              onMouseDown={(event) => event.preventDefault()}
              onClick={onToggleSearch}
              className="flex h-7 w-7 shrink-0 items-center justify-center text-ink-muted hover:text-accent noa-press transition-colors cursor-pointer"
              title="Search notes"
              aria-label="Search notes"
              aria-pressed={isSearchOpen}
            >
              <Search />
            </button>
            {/* Kept mounted so open and close are the same animation reversed; unmounting made the text vanish early. */}
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              placeholder="Search notes, tags..."
              aria-label="Search notes"
              aria-hidden={!isSearchOpen}
              // Only while collapsed, and never tabIndex={0}: a literal tabindex matches the global focus-visible ring and paints an outline inside the shell.
              tabIndex={isSearchOpen ? undefined : -1}
              className="noa-titlebar-search-input h-5 min-w-0 flex-1 bg-transparent pr-item text-xs font-ui"
              onChange={(event) => onSearchChange(event.target.value)}
              onBlur={onSearchBlur}
              onKeyDown={(event) => {
                if (event.key === 'Escape') {
                  event.preventDefault();
                  event.stopPropagation();
                  onSearchChange('');
                  onCloseSearch();
                }
              }}
            />
            {isSearchOpen && searchQuery && (
              <button
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => onSearchChange('')}
                className="ml-bond noa-icon-button-sm text-ink-faint hover:text-accent noa-press"
                aria-label="Clear search"
              >
                <X size={ICON_SIZE.glyph} />
              </button>
            )}
          </div>}
        </div>
      </div>

      {!isMobile && <div aria-hidden="true" className="min-w-0" />}

      {/* Right actions stop at the column's left edge and travel with it. Positioned against the bar itself, not the grid cell, since the column can be wider than that cell.
          An expanded pane covers the note they act on, so they hide: with the sidebar closed the pane stops below the
          titlebar (App.tsx), and while the sidebar toggles its top slides between the two, either of which would leave
          them stranded mid-bar. */}
      <div
        className={isMobile ? 'flex items-center justify-end pr-surface' : `absolute inset-y-0 flex items-center ${isRightPanelCovering ? 'z-overlay invisible' : 'z-drawer'}`}
        data-right-panel-anchor={isMobile ? undefined : 'true'}
        style={isMobile ? undefined : {
          // Keep a fixed inset at the trailing edge of the actions.
          right: isRightPanelOpen ? 'calc(var(--noa-right-panel-width, 360px) + var(--spacing-surface))' : 'var(--spacing-surface)',
          transition: rightPanelEdgeTransition,
        }}
      >
        {/* Note actions, rail toggle and panel menu share one row. */}
        <div className="relative flex items-center gap-bond" style={noDragRegion}>
          {isMobile ? (
            // The phone drawer picks its card from a strip inside the panel,
            // so here the button only has the drawer to open.
            <button
              onClick={onToggleRightPanel}
              className={buttonClass}
              title="Toggle Panel"
              aria-label="Toggle right panel"
              aria-pressed={isRightPanelOpen}
            >
              <PanelRight />
            </button>
          ) : (
            <>
            {/* The editor portals its export and history menu here. */}
            <div id={TITLEBAR_NOTE_ACTIONS_SLOT_ID} className="flex items-center empty:hidden" />
            {onToggleNoteRail && (
              <button
                type="button"
                data-note-rail-toggle
                onClick={onToggleNoteRail}
                title={isNoteRailOpen ? 'Hide calendar and tags' : 'Show calendar and tags'}
                aria-label={isNoteRailOpen ? 'Hide calendar and tags' : 'Show calendar and tags'}
                aria-pressed={isNoteRailOpen}
                // Pressed is an ink wash under the glyph rather than a colour change, so it reads as a held toggle.
                className={`noa-press noa-icon-button cursor-pointer transition-colors ${
                  isNoteRailOpen
                    ? 'bg-wash-strong text-ink'
                    : 'text-ink-solid hover:text-ink hover:bg-wash'
                }`}
              >
                <Grid2x2 />
              </button>
            )}
            <div id={TITLEBAR_PANEL_TABS_SLOT_ID} className="flex items-center">
              <PaneMenu
                activePanes={activePanes}
                onSelect={onTogglePane}
                badges={paneBadges}
                // Colour only, no background wash: the button jumps to the column's new edge in the same frame, and a fading wash would linger as a ghost.
                triggerClassName={`transition-[color] cursor-pointer text-ink-muted hover:text-ink`}
                isPanelOpen={isRightPanelOpen}
                onTogglePanel={onToggleRightPanel}
              />
            </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
});
