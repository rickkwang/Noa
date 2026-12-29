import { useDialogKeyboard } from '../hooks/useDialogKeyboard';
import { FolderOpen } from '@/src/lib/icons';
interface VaultOnboardingDialogProps {
  connecting: boolean;
  error: string | null;
  onConnect: () => void;
  onDismiss: () => void;
}

// One quiet surface: no tinted header band, no rules between sections, no
// all-caps. The title carries the question, the body says what connecting
// does, and the one primary action is the only filled control.
export default function VaultOnboardingDialog({ connecting, error, onConnect, onDismiss }: VaultOnboardingDialogProps) {
  const { dialogRef, onKeyDown } = useDialogKeyboard(() => { if (!connecting) onDismiss(); });
  return (
    <div className="fixed inset-0 z-dialog bg-scrim flex items-center justify-center px-surface">
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Connect a Markdown folder" tabIndex={-1} onKeyDown={onKeyDown} className="outline-none w-full max-w-sm bg-page shadow-dialog slide-down rounded-dialog overflow-hidden font-ui">
        <div className="px-surface pt-surface pb-surface">
          <div className="flex items-center gap-item">
            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-wash text-ink-muted">
              <FolderOpen />
            </span>
            <h2 className="text-title font-medium text-ink">Connect a Markdown folder</h2>
          </div>
          <div className="mt-group space-y-item text-body text-ink-muted">
            <p>Open existing Markdown files and save edits back to that folder.</p>
            <p>The connected folder becomes your workspace: edits and new notes are written to it. Noa's local notes are hidden, not deleted, until you disconnect. Back up this folder separately; Noa exports only its local notes.</p>
          </div>
          {error && (
            <p className="mt-group text-xs text-danger bg-danger-wash rounded-md px-item py-item">{error}</p>
          )}
        </div>
        <div className="px-surface pb-surface flex items-center justify-end gap-item">
          <button
            onClick={onDismiss}
            disabled={connecting}
            className="h-8 rounded-lg px-group text-body text-ink-muted hover:text-ink hover:bg-wash transition-colors disabled:opacity-40"
          >
            Continue without a folder
          </button>
          <button
            onClick={onConnect}
            disabled={connecting}
            className="h-8 rounded-lg px-group text-body font-medium bg-ink text-page hover:opacity-90 transition-opacity disabled:opacity-40"
          >
            {connecting ? 'Connecting…' : 'Connect folder'}
          </button>
        </div>
      </div>
    </div>
  );
}
