import React, { useEffect, useState } from 'react';
import { useEscapeKey } from '../../hooks/useEscapeKey';
import { useOutsidePointerDown } from '../../hooks/useOutsidePointerDown';
import { SyncStatus } from '../../types';
import { UpdateButton } from './UpdateButton';
import { Check, ChevronsUpDown, HardDrive, RefreshCcw, Settings, Unlink } from '@/src/lib/icons';
import { ICON_SIZE } from '@/src/lib/iconSize';

export interface VaultFooterProps {
  /** Always present: the local IndexedDB workspace this app is showing. */
  workspaceName: string;
  /** Directory name of the connected vault folder, or null when none is attached. */
  vaultName: string | null;
  syncStatus: SyncStatus;
  lastSyncAt?: string | null;
  syncError?: string | null;
  /** True while a connect/disconnect is in flight — actions stay disabled. */
  busy?: boolean;
  /** Absent when the browser has no File System Access API. */
  onConnectVault?: () => void;
  /** Disconnects the current folder, then opens the picker for the next one. */
  onSwitchVault?: () => void;
  onDisconnectVault?: () => void;
  onRetrySync?: () => void;
  onOpenWorkspaceSettings: () => void;
  onOpenSettings: () => void;
  /** Icon buttons set before the settings gear (Sidebar's Calendar/Tags toggles). */
  actions?: React.ReactNode;
}

function syncLabel(status: SyncStatus, lastSyncAt?: string | null): string {
  if (status === 'syncing') return 'Syncing…';
  if (status === 'error') return 'Sync failed';
  if (!lastSyncAt) return status === 'ready' ? 'Synced' : 'Not synced yet';
  const elapsed = Date.now() - new Date(lastSyncAt).getTime();
  if (!Number.isFinite(elapsed) || elapsed < 0) return 'Synced';
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return 'Synced just now';
  if (minutes < 60) return `Synced ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Synced ${hours}h ago`;
  return `Synced ${new Date(lastSyncAt).toLocaleDateString()}`;
}

const DOT_CLASS: Record<SyncStatus, string> = {
  idle: 'bg-ink-ghost',
  syncing: 'bg-warning-fill',
  ready: 'bg-success',
  error: 'bg-danger',
};

export function VaultFooter({
  workspaceName,
  vaultName,
  syncStatus,
  lastSyncAt,
  syncError,
  busy = false,
  onConnectVault,
  onSwitchVault,
  onDisconnectVault,
  onRetrySync,
  onOpenWorkspaceSettings,
  onOpenSettings,
  actions,
}: VaultFooterProps) {
  const [isOpen, setIsOpen] = useState(false);
  // Switching closes the current vault tabs after a new folder is selected.
  const [confirmSwitch, setConfirmSwitch] = useState(false);
  useOutsidePointerDown(isOpen, (target) => target.closest('[data-vault-menu], [data-vault-btn]'), () => setIsOpen(false));

  useEscapeKey(isOpen, () => setIsOpen(false));

  useEffect(() => { if (!isOpen) setConfirmSwitch(false); }, [isOpen]);

  const label = workspaceName.trim() || 'Workspace';
  const status = syncLabel(syncStatus, lastSyncAt);
  const itemClass = 'noa-menu-row noa-sidebar-hover-surface font-ui text-ink transition-colors disabled:opacity-40 disabled:pointer-events-none';

  const run = (action?: () => void) => {
    setIsOpen(false);
    action?.();
  };

  return (
    <div
      className="noa-sidebar-section-surface relative flex items-center gap-bond shrink-0 border-t-[0.5px] px-item py-bond"
      style={{ borderTopColor: 'var(--divider-subtle)' }}
    >
      {isOpen && (
        <div
          data-vault-menu
          role="menu"
          className="absolute bottom-full left-1 z-menu mb-bond w-[calc(100%-0.5rem)] min-w-[190px] rounded-panel bg-sheet shadow-floating p-bond flex flex-col"
        >
          {confirmSwitch ? (
            <div className="px-item py-item flex flex-col gap-item">
              <p className="text-xs font-ui text-ink leading-5">
                Switch from "{vaultName}" to another folder?
                After you select a folder, the current vault's notes and folders leave the workspace and their tabs close.
                The files on disk are untouched. Cancelling keeps the current vault connected.
              </p>
              <div className="flex items-center gap-item">
                <button
                  role="menuitem"
                  className="flex-1 rounded-md px-item py-bond text-xs font-ui bg-accent text-page transition-opacity hover:opacity-90"
                  onClick={() => run(onSwitchVault)}
                >
                  Continue
                </button>
                <button
                  role="menuitem"
                  className="noa-sidebar-hover-surface flex-1 rounded-md px-item py-bond text-xs font-ui text-ink transition-colors"
                  onClick={() => setConfirmSwitch(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* Workspace and vault coexist: the workspace is always present, the vault is an optional mirrored folder. */}
              <div className="noa-menu-row font-ui text-ink">
                <Check className="shrink-0 text-ink-solid-muted" />
                <span className="truncate" data-capture-redact>{label}</span>
                <span className="ml-auto shrink-0 text-xs text-ink-solid-muted">Workspace</span>
              </div>

              <div className="mx-item my-bond h-px bg-divider" />

              {vaultName ? (
                <>
                  <div className="px-item py-item">
                    <div className="flex items-center gap-item text-body font-ui text-ink">
                      <HardDrive className="shrink-0 text-ink-solid-muted" />
                      <span className="truncate" data-capture-redact>{vaultName}</span>
                    </div>
                    <div className="mt-bond flex items-center gap-bond pl-hang text-xs font-ui text-ink-solid-muted">
                      <span className="shrink-0">
                        <span className={`inline-block h-1.5 w-1.5 rounded-full align-middle ${DOT_CLASS[syncStatus]}`} />
                      </span>
                      <span className="truncate">{syncError || status}</span>
                    </div>
                  </div>
                  {syncStatus === 'error' && onRetrySync && (
                    <button role="menuitem" className={itemClass} onClick={() => run(onRetrySync)} disabled={busy}>
                      <RefreshCcw className="shrink-0 text-ink-solid-muted" />
                      <span>Retry sync</span>
                    </button>
                  )}
                  {onSwitchVault && (
                    <button role="menuitem" className={itemClass} onClick={() => setConfirmSwitch(true)} disabled={busy}>
                      <ChevronsUpDown className="shrink-0 text-ink-solid-muted" />
                      <span>Switch vault folder…</span>
                    </button>
                  )}
                  {onDisconnectVault && (
                    <button role="menuitem" className={itemClass} onClick={() => run(onDisconnectVault)} disabled={busy}>
                      <Unlink className="shrink-0 text-ink-solid-muted" />
                      <span>Disconnect vault</span>
                    </button>
                  )}
                </>
              ) : (
                <>
                  <div className="noa-menu-row font-ui text-ink-solid-muted">
                    <Unlink className="shrink-0" />
                    <span className="truncate">No vault connected</span>
                  </div>
                  {onConnectVault && (
                    <button role="menuitem" className={itemClass} onClick={() => run(onConnectVault)} disabled={busy}>
                      <HardDrive className="shrink-0 text-ink-solid-muted" />
                      <span>Connect vault folder…</span>
                    </button>
                  )}
                </>
              )}

              <div className="mx-item my-bond h-px bg-divider" />

              <button role="menuitem" className={itemClass} onClick={() => run(onOpenWorkspaceSettings)}>
                <Settings className="shrink-0 text-ink-solid-muted" />
                <span>Workspace settings…</span>
              </button>
            </>
          )}
        </div>
      )}

      <button
        data-vault-btn
        onClick={() => setIsOpen(v => !v)}
        className="noa-sidebar-hover-surface flex items-center min-w-0 h-8 rounded-lg pl-item pr-group text-caption font-ui text-ink-solid-muted hover:text-ink transition-colors cursor-pointer"
        title={vaultName ? `${label} · vault: ${vaultName} (${syncError || status})` : `${label} · no vault connected`}
        aria-haspopup="menu"
        aria-expanded={isOpen}
      >
        {/* A 16px slot on the folder-row icon rail; the label starts where
            folder names do. The glyph stays small inside it. */}
        <span className="mr-item flex w-4 shrink-0 justify-center" aria-hidden>
          <ChevronsUpDown size={ICON_SIZE.glyph} />
        </span>
        <span className="truncate" data-capture-redact>{vaultName ?? label}</span>
        {/* Inline vertical-align:middle centres on the x-height; a flex child would centre on the line box and read ~1.5px high. */}
        {vaultName && (
          <span className="ml-bond shrink-0" aria-hidden>
            <span className={`inline-block h-1.5 w-1.5 rounded-full align-middle ${DOT_CLASS[syncStatus]}`} />
          </span>
        )}
      </button>

      <div className="ml-auto flex items-center shrink-0">
        <UpdateButton />
        {actions}
        <button
          onClick={onOpenSettings}
          className="noa-icon-button noa-sidebar-hover-surface text-ink-solid hover:text-ink noa-press transition-colors cursor-pointer"
          title="Settings"
          aria-label="Open settings"
        >
          <Settings />
        </button>
      </div>
    </div>
  );
}
