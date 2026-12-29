import { useDesktopUpdater } from '../../../hooks/useDesktopUpdater';
import SettingItem from '../SettingItem';
import SettingsButton from '../SettingsButton';
import SettingSection from '../SettingSection';
import { SettingsRefreshCcw as RefreshCcw, SettingsDownload as Download } from '@/src/lib/icons';

export default function AppUpdateSettings() {
  const { isDesktop, version, status, busy, checkForUpdates, installUpdate } = useDesktopUpdater();

  const statusColor =
    status.state === 'error' ? 'text-danger' :
    status.state === 'available' || status.state === 'downloaded' || status.state === 'ready' ? 'text-success' :
    'text-ink-solid';

  const installLabel =
    status.downloadUrl ? 'Open Release Page' :
    status.state === 'ready' ? 'Restart & Install' :
    status.state === 'downloaded' ? 'Restart & Install' :
    status.state === 'available' ? 'Download Update' :
    status.state === 'downloading' ? 'Downloading...' :
    'Download Update';

  const displayVersion = isDesktop ? version : (import.meta.env.PACKAGE_VERSION || 'web');

  const installDisabled = !isDesktop || busy ||
    (!status.downloadUrl && status.state !== 'available' && status.state !== 'ready' && status.state !== 'downloaded');

  return (
    <SettingSection title="App Update" description="Desktop app version and update channel status.">
      {!isDesktop && (
        <div className="border border-divider rounded-md px-group py-item text-xs text-ink-solid">
          You are using web mode. In-app updates are available in the Electron desktop build.
        </div>
      )}

      <SettingItem label="Current Version" description={isDesktop ? 'Version reported by the desktop runtime.' : 'Version of the web app currently loaded.'}>
        <span className="text-sm font-medium font-ui tabular-nums">{displayVersion}</span>
      </SettingItem>

      <SettingItem label="Update Status" description="Updates are downloaded and installed inside the app." stacked>
        <div className="space-y-group">
        <div className={`text-sm break-words ${statusColor}`}>
          <span className="font-medium mr-item capitalize">{status.state}</span>
          <span>{status.message || (status.state === 'idle' ? 'Click "Check Updates" to check.' : '')}</span>
        </div>
        <div className="flex gap-item flex-wrap">
          <SettingsButton onClick={() => void checkForUpdates()} disabled={!isDesktop || busy}>
            <RefreshCcw className={busy ? 'animate-spin' : ''} />
            <span>{busy ? 'Checking…' : 'Check Updates'}</span>
          </SettingsButton>
          <SettingsButton variant="primary" onClick={() => void installUpdate()} disabled={installDisabled}>
            <Download />
            <span>{installLabel}</span>
          </SettingsButton>
        </div>
        </div>
      </SettingItem>
    </SettingSection>
  );
}
