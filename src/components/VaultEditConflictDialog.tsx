import { useDialogKeyboard } from '../hooks/useDialogKeyboard';
import { serializeNoteForVault } from '../lib/fileSystemStorage';
import type { Note } from '../types';

interface Props {
  note: Note;
  diskText: string | null;
  unconfirmedCreate?: boolean;
  busy: boolean;
  error: string | null;
  onReconnect?: () => Promise<void>;
  onResolve: (keepLocal: boolean) => Promise<void>;
}

export default function VaultEditConflictDialog({ note, diskText, unconfirmedCreate, busy, error, onReconnect, onResolve }: Props) {
  const { dialogRef, onKeyDown } = useDialogKeyboard(() => {});
  return (
    <div className="fixed inset-0 z-alert bg-scrim flex items-center justify-center p-surface">
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Choose a file version" tabIndex={-1} onKeyDown={onKeyDown} className="outline-none w-full max-w-2xl bg-page shadow-dialog rounded-dialog p-surface space-y-surface font-ui">
        <h2 className="text-sm font-medium">Writing paused: {note.title}</h2>
        <p className="text-body">{unconfirmedCreate
          ? 'Noa could not confirm the previous save. Your draft is kept locally. Choose whether to keep the current disk state or save your draft at this path.'
          : 'This file changed outside Noa. Your edit is kept locally. Choose a version for the original file; no conflict file is created.'}</p>
        <div className="grid grid-cols-2 gap-group">
          <div><h3 className="text-xs mb-item">Noa edit</h3><pre className="text-xs whitespace-pre-wrap break-words max-h-64 overflow-auto">{serializeNoteForVault(note)}</pre></div>
          <div><h3 className="text-xs mb-item">Disk version</h3><pre className="text-xs whitespace-pre-wrap break-words max-h-64 overflow-auto">{diskText ?? (unconfirmedCreate ? 'No file at this path.' : 'File deleted outside Noa.')}</pre></div>
        </div>
        <p className="text-xs">Choosing a version replaces the other version. Any pending rename or move is cancelled.</p>
        {error && <p role="alert" className="text-xs text-ink">{error}</p>}
        <div className="flex justify-end gap-item">
          {onReconnect && <button disabled={busy} onClick={() => { void onReconnect(); }} className="h-8 px-group rounded-lg border border-divider disabled:opacity-40">Reconnect Folder</button>}
          <button disabled={busy} onClick={() => { void onResolve(false); }} className="h-8 px-group rounded-lg border border-divider disabled:opacity-40">Keep disk version</button>
          <button disabled={busy} onClick={() => { void onResolve(true); }} className="h-8 px-group rounded-lg bg-ink text-page disabled:opacity-40">Keep Noa edit</button>
        </div>
      </div>
    </div>
  );
}
