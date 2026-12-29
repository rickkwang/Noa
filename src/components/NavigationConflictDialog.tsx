import { useDialogKeyboard } from '../hooks/useDialogKeyboard';
import type { Note } from '../types';

interface NavigationConflictDialogProps {
  title: string;
  noteIds: string[];
  notes: Note[];
  folderNameById: Map<string, string>;
  onSelect: (id: string) => void;
  onClose: () => void;
}

export default function NavigationConflictDialog({
  title,
  noteIds,
  notes,
  folderNameById,
  onSelect,
  onClose,
}: NavigationConflictDialogProps) {
  const { dialogRef, onKeyDown } = useDialogKeyboard(onClose);
  return (
    <div className="fixed inset-0 z-dialog bg-scrim flex items-center justify-center px-surface" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Choose a note" tabIndex={-1} onKeyDown={onKeyDown} className="outline-none w-full max-w-lg bg-page shadow-dialog slide-down rounded-dialog overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="border-b-[0.5px] border-divider px-surface py-group bg-raised">
          <div className="text-xs uppercase tracking-wider text-ink-muted font-bold">Duplicate Title</div>
          <div className="text-sm text-ink mt-bond">
            Multiple notes match "<span className="font-bold">{title}</span>". Select one:
          </div>
        </div>
        <div className="max-h-72 overflow-y-auto [scrollbar-gutter:stable] p-surface space-y-item">
          {noteIds.map((id) => {
            const note = notes.find((item) => item.id === id);
            if (!note) return null;
            return (
              <button
                key={id}
                onClick={() => onSelect(id)}
                className="w-full text-left border border-divider rounded-md px-group py-item bg-page hover:bg-wash"
              >
                <div className="text-sm font-bold text-ink truncate">{note.title}</div>
                <div className="text-xs text-ink-muted mt-bond">
                  {folderNameById.get(note.folder) ?? 'No Folder'} · Created {new Date(note.createdAt).toLocaleString()}
                </div>
              </button>
            );
          })}
        </div>
        <div className="border-t-[0.5px] border-divider px-surface py-item flex justify-end">
          <button
            onClick={onClose}
            className="text-xs uppercase tracking-wider font-bold border border-divider rounded-chip px-item py-bond text-ink-muted hover:text-ink hover:bg-wash"
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
