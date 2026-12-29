import React, { useRef, useState } from 'react';
import { RIGHT_TAB_LABELS, type PaneBadges, type RightTab } from '../../constants/rightTabs';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useOutsidePointerDown } from '../../hooks/useOutsidePointerDown';
import { Check, CheckSquare, PanelRight, SlidersHorizontal } from '@/src/lib/icons';
import { ICON_SIZE } from '@/src/lib/iconSize';

// Backlinks: arrow coming in from the lower left (incoming links)
function BacklinksIcon({ size = ICON_SIZE.icon, stroke = 2, className = '' }: { size?: number; stroke?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M17 7L7 17" />
      <path d="M7 9.5V17h7.5" />
    </svg>
  );
}

// Outgoing: arrow leaving toward the upper right (outgoing links)
function OutgoingIcon({ size = ICON_SIZE.icon, stroke = 2, className = '' }: { size?: number; stroke?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" className={className}>
      <path d="M7 17L17 7" />
      <path d="M9.5 7H17v7.5" />
    </svg>
  );
}

// Graph: three linked nodes
function GraphIcon({ size = ICON_SIZE.icon, stroke = 2, className = '' }: { size?: number; stroke?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" strokeLinejoin="round" className={className}>
      <circle cx="6" cy="6" r="2.5" />
      <circle cx="18" cy="6" r="2.5" />
      <circle cx="12" cy="18" r="2.5" />
      <path d="M8.5 6h7" />
      <path d="M7.1 8.2l3.7 7.6" />
      <path d="M16.9 8.2l-3.7 7.6" />
    </svg>
  );
}

// Kept here, not in PaneTabs, so the phone drawer's strip stays out of the entry chunk.
// Display order (not RIGHT_TABS order, which is the persisted enum).
export const PANE_TABS = [
  { id: 'backlinks', icon: BacklinksIcon },
  { id: 'outgoing', icon: OutgoingIcon },
  { id: 'graph', icon: GraphIcon },
  { id: 'tasks', icon: CheckSquare },
  { id: 'properties', icon: SlidersHorizontal },
] as const satisfies ReadonlyArray<{ id: RightTab; icon: React.ComponentType<{ size?: number; stroke?: number; className?: string }> }>;

export function badgeFor(id: RightTab, badges: PaneBadges): number {
  return id === 'backlinks' || id === 'outgoing' || id === 'tasks' ? badges[id] : 0;
}

export interface PaneSwitchProps {
  activePanes: readonly RightTab[];
  onSelect: (id: RightTab) => void;
  badges: PaneBadges;
}

interface PaneMenuProps extends PaneSwitchProps {
  /** Classes for the trigger, so it matches its neighbours in the titlebar. */
  triggerClassName: string;
  /** Whether the right column is showing. */
  isPanelOpen: boolean;
  /** Collapse the whole column, or bring back the cards it last held. */
  onTogglePanel: () => void;
}

/**
 * The titlebar's one control for the right column: a "more" button opening a checklist of its cards,
 * with the whole-column switch as the last row.
 */
export function PaneMenu({ activePanes, onSelect, badges, triggerClassName, isPanelOpen, onTogglePanel }: PaneMenuProps) {
  const [isOpen, setIsOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useOutsidePointerDown(isOpen, (target) => rootRef.current?.contains(target), () => setIsOpen(false));

  useEscapeKey(isOpen, () => { setIsOpen(false); triggerRef.current?.focus(); });

  const muted = 'text-ink-faint';
  // The check column exists only while some card is checked; with the column hidden nothing is, and an empty
  // column would just indent every row.
  const showChecks = PANE_TABS.some((tab) => activePanes.includes(tab.id));
  const rowClass = `noa-menu-row cursor-pointer transition-colors ${
    'text-ink-strong hover:bg-wash'
  }`;
  return (
    <div ref={rootRef} className="relative flex items-center">
      <button
        ref={triggerRef}
        onClick={() => setIsOpen((open) => !open)}
        title="Panels"
        aria-label="Panels"
        aria-haspopup="menu"
        aria-expanded={isOpen}
        data-panel-open={isPanelOpen}
        // The wash holds while open, so the button reads as the thing the list hangs from.
        className={`${triggerClassName} noa-icon-button ${
          isOpen
            ? 'bg-wash-strong'
            : 'hover:bg-wash'
        }`}
      >
        <PanelRight />
      </button>
      {isOpen && (
        <div
          role="menu"
          aria-label="Panels"
          className="noa-pane-menu shadow-floating absolute right-0 top-full z-menu mt-bond w-48 rounded-panel p-bond font-ui bg-sheet"
        >
          {PANE_TABS.map((tab) => {
            const isActive = activePanes.includes(tab.id);
            const badge = badgeFor(tab.id, badges);
            return (
              <button
                key={tab.id}
                role="menuitemcheckbox"
                aria-checked={isActive}
                aria-label={RIGHT_TAB_LABELS[tab.id]}
                onClick={() => {
                  onSelect(tab.id);
                  setIsOpen(false);
                }}
                className={rowClass}
              >
                {/* Leading, as in a macOS menu, and in every row while shown so the icons line up; the count then
                    sits flush with the right edge instead of floating left of an empty check column. */}
                {showChecks && (
                  <Check className={`-mr-bond shrink-0 text-accent ${isActive ? '' : 'invisible'}`} />
                )}
                <tab.icon className={`shrink-0 ${muted}`} stroke={1.75} />
                <span className="mr-auto truncate">{RIGHT_TAB_LABELS[tab.id]}</span>
                {badge > 0 && (
                  <span aria-hidden="true" className={`text-caption tabular-nums ${muted}`}>{badge > 99 ? '99+' : badge}</span>
                )}
              </button>
            );
          })}
          <div aria-hidden="true" className="mx-item my-bond h-[0.5px] bg-divider" />
          <button
            role="menuitem"
            aria-label="Toggle right panel"
            onClick={() => {
              onTogglePanel();
              setIsOpen(false);
            }}
            className={rowClass}
          >
            {showChecks && <span aria-hidden="true" className="-mr-bond w-4 shrink-0" />}
            <PanelRight className={`shrink-0 ${muted}`} />
            <span className="mr-auto truncate">{isPanelOpen ? 'Hide panels' : 'Show panels'}</span>
          </button>
        </div>
      )}
    </div>
  );
}
