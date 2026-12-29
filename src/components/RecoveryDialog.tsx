import { useCallback, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { LOCAL_DATA_BOUNDARY_COPY } from '../lib/userFacingCopy';

interface RecoveryDialogProps {
  message: string;
  onRetry: () => void;
  onImportBackup: (file: File) => void;
  onReset: () => void;
}

export default function RecoveryDialog({ message, onRetry, onImportBackup, onReset }: RecoveryDialogProps) {
  const importInputRef = useRef<HTMLInputElement>(null);
  const retryButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    retryButtonRef.current?.focus();
  }, [message]);

  const handleKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const focusable = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not([disabled])')
    );
    const first = focusable[0];
    const last = focusable.at(-1);
    if (!first || !last) return;

    const focusIsOutsideDialog = !event.currentTarget.contains(document.activeElement);
    if (event.shiftKey && (document.activeElement === first || focusIsOutsideDialog)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || focusIsOutsideDialog)) {
      event.preventDefault();
      first.focus();
    }
  }, []);

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="recovery-dialog-title"
      aria-describedby="recovery-dialog-message recovery-dialog-actions"
      onKeyDown={handleKeyDown}
      className="fixed inset-0 z-alert flex items-center justify-center bg-scrim p-surface"
    >
      <div className="w-full max-w-xl bg-page shadow-dialog p-surface font-ui space-y-group slide-down rounded-dialog">
        <h3 id="recovery-dialog-title" className="text-sm font-bold tracking-wider uppercase">Recovery Needed</h3>
        <p id="recovery-dialog-message" className="text-sm text-ink-strong">{message}</p>
        <p className="text-xs text-ink-muted">{LOCAL_DATA_BOUNDARY_COPY}</p>
        <p id="recovery-dialog-actions" className="text-xs text-ink-muted">Choose an action: retry loading, import a JSON backup, or reset to a new workspace.</p>
        <div className="flex flex-wrap gap-item">
          <button
            ref={retryButtonRef}
            onClick={onRetry}
            className="px-group py-bond text-xs font-bold bg-page border border-divider rounded-chip hover:bg-wash"
          >
            Retry Read
          </button>
          <button
            onClick={() => importInputRef.current?.click()}
            className="px-group py-bond text-xs font-bold bg-accent text-white border border-divider rounded-chip hover:opacity-90"
          >
            Import Backup
          </button>
          <button
            onClick={onReset}
            className="px-group py-bond text-xs font-bold bg-danger-wash text-danger border border-danger-line hover:bg-danger-line"
          >
            New Empty Workspace
          </button>
        </div>
        <input
          ref={importInputRef}
          type="file"
          accept=".json"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) {
              onImportBackup(file);
            }
            e.currentTarget.value = '';
          }}
        />
      </div>
    </div>,
    document.body,
  );
}
