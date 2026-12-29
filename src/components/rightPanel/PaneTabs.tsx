import React from 'react';
import { RIGHT_TAB_LABELS } from '../../constants/rightTabs';
import { PANE_TABS, badgeFor, type PaneSwitchProps } from './PaneMenu';

/** The phone drawer's one-of-five selector: a segmented control inside the panel. */
export function PaneTabs({ activePanes, onSelect, badges }: PaneSwitchProps) {
  return (
    <>
      {PANE_TABS.map((tab) => {
        const label = RIGHT_TAB_LABELS[tab.id];
        const isActive = activePanes.includes(tab.id);
        const badge = badgeFor(tab.id, badges);
        return (
          <button
            key={tab.id}
            onClick={() => onSelect(tab.id)}
            title={tab.id === 'outgoing' ? 'Outgoing Links' : label}
            aria-label={label}
            aria-pressed={isActive}
            // No active:opacity press-fade: switching tabs already swaps
            // background, text colour and icon stroke width all at once (below).
            // Dimming the icon for the mousedown-to-mouseup gap right before
            // that lands stacks a third change on top and reads as a flicker,
            // same as the settings sidebar's tab strip.
            className={`relative flex items-center justify-center transition-colors flex-1 h-6 rounded-md ${
              isActive
                // Raised out of an inset track, which needs a shadow to read.
                ? 'noa-raised-thumb text-ink'
                : 'text-ink-muted hover:text-ink hover:bg-wash'
            }`}
          >
            <tab.icon className="shrink-0" stroke={isActive ? 2.25 : 1.75} />
            {badge > 0 && (
              <span
                aria-label={`${badge} pending`}
                className="absolute top-0 right-1 text-micro font-bold leading-none tabular-nums text-accent"
              >
                {badge > 9 ? '9+' : badge}
              </span>
            )}
          </button>
        );
      })}
    </>
  );
}

