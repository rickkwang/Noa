import { useEffect, useState } from 'react';
import { AutoBackupStatus } from '../../../../hooks/useAutoBackup';
import { isFileSystemSupported } from '../../../../lib/fileSystemStorage';
import { DEFAULT_KEEP_BACKUPS } from '../../../../services/autoBackupService';
import SettingItem from '../../SettingItem';
import SettingsButton from '../../SettingsButton';
import SettingSection from '../../SettingSection';
import { SettingsAlertTriangle as AlertTriangle, SettingsCheckCircle2 as CheckCircle2, SettingsFolderOpen as FolderOpen, SettingsLoader2 as Loader2 } from '@/src/lib/icons';
import { ICON_SIZE } from '@/src/lib/iconSize';

interface AutoBackupSectionProps {
  status: AutoBackupStatus;
  error: string | null;
  lastAutoBackupAt: string | null;
  directoryName: string | null;
  hasBackupHandle: boolean;
  onChooseDirectory: () => Promise<boolean> | void;
  onDisconnect: () => Promise<void> | void;
  onRunNow: () => Promise<boolean> | void;
  onReconnect: () => Promise<boolean> | void;
}

function formatRelative(iso: string | null): string {
  if (!iso) return 'Never';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return 'Never';
  const diffMs = Date.now() - t;
  if (diffMs < 60_000) return 'Just now';
  const minutes = Math.round(diffMs / 60_000);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

export default function AutoBackupSection({
  status,
  error,
  lastAutoBackupAt,
  directoryName,
  hasBackupHandle,
  onChooseDirectory,
  onDisconnect,
  onRunNow,
  onReconnect,
}: AutoBackupSectionProps) {
  // Auto-dismiss transient banners so repeated "Run backup now" gives fresh
  // feedback; otherwise the banner would sit stale and users can't tell if a
  // subsequent click did anything.
  const [bannerDismissed, setBannerDismissed] = useState(false);
  useEffect(() => {
    setBannerDismissed(false);
    if (status !== 'success' && status !== 'error') return;
    const ms = status === 'success' ? 4000 : 8000;
    const t = setTimeout(() => setBannerDismissed(true), ms);
    return () => clearTimeout(t);
  }, [status, lastAutoBackupAt, error]);

  if (!isFileSystemSupported()) {
    return (
      <SettingSection title="Automatic Backup" description="Automatically save a snapshot to a folder on your disk every day.">
        <div className="py-group text-xs text-ink-solid">
          Not supported in this browser. Use Chrome or the Noa desktop app.
        </div>
      </SettingSection>
    );
  }

  const busy = status === 'running';

  return (
    <SettingSection title="Automatic Backup" description="Writes a full snapshot to a folder on your disk on first launch each day. Keeps the most recent backups and deletes the rest.">
      <SettingItem label="Backup Folder" description={directoryName ? `Connected to "${directoryName}"` : 'No folder chosen yet.'}>
        <div className="flex gap-item">
          {hasBackupHandle ? (
            <>
              <SettingsButton variant="primary" onClick={() => { void onRunNow(); }} disabled={busy}>
                {busy ? <Loader2 className="animate-spin" /> : null}
                Run backup now
              </SettingsButton>
              <SettingsButton onClick={() => { void onDisconnect(); }} disabled={busy}>
                Disconnect
              </SettingsButton>
            </>
          ) : (
            <SettingsButton variant="primary" onClick={() => { void onChooseDirectory(); }} disabled={busy}>
              <FolderOpen />
              Choose folder
            </SettingsButton>
          )}
        </div>
      </SettingItem>

      <SettingItem label="Last Automatic Backup" description={lastAutoBackupAt ? new Date(lastAutoBackupAt).toLocaleString() : 'No automatic backup has run yet.'}>
        <div className="text-xs font-medium text-ink">
          {formatRelative(lastAutoBackupAt)}
        </div>
      </SettingItem>

      <SettingItem label="Retention" description={`The ${DEFAULT_KEEP_BACKUPS} most recent backup files are kept; older files are deleted automatically.`}>
        <div className="text-xs text-ink-solid-muted">Keep {DEFAULT_KEEP_BACKUPS}</div>
      </SettingItem>

      {status === 'needs-reauth' && hasBackupHandle && (
        <div className="px-group py-item border border-warning-fill bg-warning-wash rounded-md flex items-center justify-between gap-group text-xs">
          <span className="text-warning flex items-center gap-bond">
            <AlertTriangle size={ICON_SIZE.glyph} /> Folder permission was revoked.
          </span>
          <SettingsButton variant="warning" size="compact" onClick={() => { void onReconnect(); }}>
            Reconnect
          </SettingsButton>
        </div>
      )}

      {status === 'error' && error && !bannerDismissed && (
        <div className="px-group py-item border border-danger-line bg-danger-wash rounded-md flex items-center gap-bond text-xs text-danger">
          <AlertTriangle size={ICON_SIZE.glyph} /> {error}
        </div>
      )}

      {status === 'success' && !bannerDismissed && (
        <div className="px-group py-item border border-success bg-success-wash rounded-md flex items-center gap-bond text-xs text-success">
          <CheckCircle2 size={ICON_SIZE.glyph} /> Backup written · {formatRelative(lastAutoBackupAt)}
        </div>
      )}
    </SettingSection>
  );
}
