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
    <div className="fixed inset-0 z-dialog bg-scrim flex items-start justify-center pt-clear px-surface" onClick={palette.close}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="outline-none w-full max-w-xl bg-page shadow-dialog slide-down rounded-dialog overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="border-b-[0.5px] border-divider px-surface py-group">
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
            className="w-full bg-transparent text-sm font-ui outline-none placeholder:text-ink-faint"
          />
        </div>
        <div id="command-palette-list" role="listbox" aria-label="Commands and notes" className="max-h-80 overflow-y-auto [scrollbar-gutter:stable] p-bond space-y-bond">
          {palette.items.length === 0 ? (
            <div className="p-group text-xs text-ink-muted">No matching commands.</div>
          ) : (
            GROUPS.map(({ key, label }) => {
              const entries = palette.items
                .map((item, index) => ({ item, index }))
                .filter(({ item }) => item.group === key);
              if (entries.length === 0) return null;
              const labelId = `command-palette-group-${key}`;
              return (
                // Labels sit outside the options, so arrow keys (which step through items) never land on them.
                <div key={key} role="group" aria-labelledby={labelId} className="space-y-bond">
                  <div id={labelId} className="px-group pt-item pb-bond text-caption font-ui text-ink-faint">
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
                      className={`w-full flex items-center gap-group text-left px-group py-item text-sm rounded-md font-ui ${index === palette.selectedIndex ? 'noa-ink-selected' : ''}`}
                    >
                      <span className="min-w-0 flex-1 truncate" data-capture-redact={item.redact ? '' : undefined}>{item.label}</span>
                      {item.detail && (
                        <span className="shrink-0 max-w-[40%] truncate text-xs text-ink-faint" data-capture-redact>
                          {item.detail}
                        </span>
                      )}
                      {item.shortcut && (
                        <kbd className="shrink-0 font-ui text-xs text-ink-faint">{item.shortcut}</kbd>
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
