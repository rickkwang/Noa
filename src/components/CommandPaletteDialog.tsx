import { useEffect } from 'react';
import type { CommandItem, useCommandPalette } from '../hooks/useCommandPalette';
import { useDialogKeyboard } from '../hooks/useDialogKeyboard';

type CommandPalette = ReturnType<typeof useCommandPalette>;

const GROUPS: { key: CommandItem['group']; label: string }[] = [
  { key: 'commands', label: 'Commands' },
  { key: 'notes', label: 'Notes' },
];

export default function CommandPaletteDialog({ palette }: { palette: CommandPalette }) {
  const { dialogRef, onKeyDown } = useDialogKeyboard(palette.close);
  const selectedItem = palette.items[palette.selectedIndex];
  const selectedOptionId = selectedItem ? `command-palette-option-${selectedItem.id}` : undefined;

  // Focus on mount, not from the hook on `isOpen`: the dialog is lazy, so on
  // the first open the input does not exist yet when that flag flips.
  useEffect(() => {
    palette.inputRef.current?.focus();
    palette.inputRef.current?.select();
  }, [palette.inputRef]);

  // getElementById, not querySelector: the id embeds an unvalidated note id, and a `"` in it made the selector throw.
  useEffect(() => {
    if (!selectedOptionId) return;
    document.getElementById(selectedOptionId)?.scrollIntoView({ block: 'nearest' });
  }, [selectedOptionId]);

  return (
    <div className="fixed inset-0 z-[70] bg-black/30 flex items-start justify-center pt-24 px-4" onClick={palette.close}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="outline-none w-full max-w-xl bg-[var(--surface-page,#F9F9F7)] noa-floating-panel slide-down rounded-dialog overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="border-b-[0.5px] border-[var(--divider-subtle)] px-4 py-3">
          <input
            ref={palette.inputRef}
            type="text"
            value={palette.query}
            onChange={(e) => palette.setQuery(e.target.value)}
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-list"
            aria-activedescendant={selectedOptionId}
            aria-autocomplete="list"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                palette.close();
                return;
              }
              // Focus never leaves the input: the arrows move the highlight,
              // and Enter runs whatever is highlighted.
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                palette.moveSelection(e.key === 'ArrowDown' ? 1 : -1);
                return;
              }
              if (e.key === 'Enter' && !e.nativeEvent.isComposing && selectedItem) {
                e.preventDefault();
                palette.run(selectedItem.action);
              }
            }}
            placeholder="Type a command or note title..."
            className="w-full bg-transparent text-sm font-ui outline-none placeholder:text-[color-mix(in_srgb,var(--text-primary,#2D2D2B)_40%,transparent)]"
          />
        </div>
        <div id="command-palette-list" role="listbox" aria-label="Commands and notes" className="max-h-80 overflow-y-auto [scrollbar-gutter:stable] p-2 space-y-1">
          {palette.items.length === 0 ? (
            <div className="px-2 py-3 text-xs text-[color-mix(in_srgb,var(--text-primary,#2D2D2B)_60%,transparent)]">No matching commands.</div>
          ) : (
            GROUPS.map(({ key, label }) => {
              const entries = palette.items
                .map((item, index) => ({ item, index }))
                .filter(({ item }) => item.group === key);
              if (entries.length === 0) return null;
              const labelId = `command-palette-group-${key}`;
              return (
                // Labels sit outside the options, so arrow keys (which step through items) never land on them.
                <div key={key} role="group" aria-labelledby={labelId} className="space-y-1">
                  <div id={labelId} className="px-3 pt-2 pb-1 text-[11px] font-ui text-[color-mix(in_srgb,var(--text-primary,#2D2D2B)_50%,transparent)]">
                    {label}
                  </div>
                  {entries.map(({ item, index }) => (
                    <button
                      key={item.id}
                      id={`command-palette-option-${item.id}`}
                      role="option"
                      aria-selected={index === palette.selectedIndex}
                      onClick={() => palette.run(item.action)}
                      // onMouseMove, not onMouseEnter, so scrolling under a resting pointer doesn't steal the arrow-key highlight.
                      onMouseMove={() => { if (index !== palette.selectedIndex) palette.setSelectedIndex(index); }}
                      className={`w-full flex items-center gap-3 text-left px-3 py-2 text-sm rounded-md font-ui ${index === palette.selectedIndex ? 'noa-ink-selected' : ''}`}
                    >
                      <span className="min-w-0 flex-1 truncate" data-capture-redact={item.redact ? '' : undefined}>{item.label}</span>
                      {item.detail && (
                        <span className="shrink-0 max-w-[40%] truncate text-xs text-[color-mix(in_srgb,var(--text-primary,#2D2D2B)_50%,transparent)]" data-capture-redact>
                          {item.detail}
                        </span>
                      )}
                      {item.shortcut && (
                        <kbd className="shrink-0 font-ui text-xs text-[color-mix(in_srgb,var(--text-primary,#2D2D2B)_50%,transparent)]">{item.shortcut}</kbd>
                      )}
                    </button>
                  ))}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
