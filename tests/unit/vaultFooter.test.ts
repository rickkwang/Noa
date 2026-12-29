import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const footerPath = fileURLToPath(new URL('../../src/components/sidebar/VaultFooter.tsx', import.meta.url));
const appPath = fileURLToPath(new URL('../../src/App.tsx', import.meta.url));

describe('sidebar vault footer', () => {
  it('picks before disconnecting, then connects without re-opening the picker', async () => {
    const app = await readFile(appPath, 'utf8');

    const switchBody = app.slice(
      app.indexOf('const handleSwitchVaultFolder'),
      app.indexOf('const handleConnectVaultFolder')
    );
    expect(switchBody).toContain('await handleDisconnectFolder();');
    expect(switchBody).toContain('const handle = await pickFolder();');
    expect(switchBody).toContain('await connect(handle);');
    expect(switchBody.indexOf('await pickFolder();'))
      .toBeLessThan(switchBody.indexOf('await handleDisconnectFolder();'));
    // Order matters: connect() on a live vault skips the dirty-edit guards and merges into a stale cache.
    expect(switchBody.indexOf('await handleDisconnectFolder();'))
      .toBeLessThan(switchBody.indexOf('await connect(handle);'));
  });

  it('keeps the footer busy latch off the onboarding dialog trigger', async () => {
    const app = await readFile(appPath, 'utf8');

    // Reusing vaultOnboardingBusy would force-show the onboarding modal mid-switch.
    expect(app).toContain('const [vaultActionBusy, setVaultActionBusy] = useState(false);');
    expect(app).toContain('|| vaultOnboardingBusy;');
    expect(app).toContain('busy: vaultActionBusy,');
    // All three vault actions must take the latch.
    expect(app).toContain('void handleConnectVaultFolder();');
    expect(app).toContain('void handleSwitchVaultFolder();');
    expect(app).toContain('void handleDisconnectVaultFolder();');

    const switchBody = app.slice(
      app.indexOf('const handleSwitchVaultFolder'),
      app.indexOf('const handleConnectVaultFolder')
    );
    expect(switchBody).not.toContain('setVaultOnboardingBusy');
  });

  it('explains that switching closes tabs while cancellation keeps the current vault', async () => {
    const footer = await readFile(footerPath, 'utf8');

    expect(footer).toContain('confirmSwitch');
    expect(footer).toContain('onClick={() => setConfirmSwitch(true)}');
    // The only consent gate for a disconnect that deletes vault notes, so it must name that.
    expect(footer).toContain('leave the workspace');
    expect(footer).toContain('tabs close');
    expect(footer).toContain('files on');
    expect(footer).toContain('Cancelling keeps the current vault connected.');
    // onSwitchVault fires from exactly one place: the confirmation's Continue.
    expect(footer.match(/run\(onSwitchVault\)/g) ?? []).toHaveLength(1);
  });

  it('keeps its Escape from collapsing the sidebar behind it', async () => {
    const [footer, escapeHook] = await Promise.all([
      readFile(footerPath, 'utf8'),
      readFile(fileURLToPath(new URL('../../src/hooks/useEscapeKey.ts', import.meta.url)), 'utf8'),
    ]);

    // useSidebarPreview closes on Escape from a later-bubbling window listener.
    expect(footer).toContain('useEscapeKey(isOpen, () => setIsOpen(false));');
    expect(escapeHook).toContain('event.stopPropagation();');
    expect(escapeHook).toContain("document.addEventListener('keydown', onKeyDown, true);");
  });

  it('states workspace and vault as separate rows rather than one conflated label', async () => {
    const footer = await readFile(footerPath, 'utf8');

    // The menu retains workspace identity while the footer shows the active folder.
    expect(footer).toContain('const label = workspaceName.trim()');
    expect(footer).toContain('{vaultName ?? label}');
    expect(footer).not.toContain('vaultName || workspaceName');
    expect(footer).toContain('No vault connected');
  });

  it('drops vault actions when the File System Access API is unavailable', async () => {
    const app = await readFile(appPath, 'utf8');

    expect(app).toContain('onConnectVault: canPickVaultFolder');
    expect(app).toContain('onSwitchVault: canPickVaultFolder');
    expect(app).toContain('onDisconnectVault: canPickVaultFolder');
  });

  it('leaves Calendar and Tags to the note rail, keeping the footer to vault and settings', async () => {
    const [footer, sidebar, rail] = await Promise.all([
      readFile(footerPath, 'utf8'),
      readFile(fileURLToPath(new URL('../../src/components/Sidebar.tsx', import.meta.url)), 'utf8'),
      readFile(fileURLToPath(new URL('../../src/components/rail/NoteRail.tsx', import.meta.url)), 'utf8'),
    ]);

    expect(sidebar).not.toContain('CalendarPanel');
    expect(sidebar).not.toContain('TagBrowser');
    expect(rail).toContain('<CalendarPanel');
    expect(rail).toContain('<TagBrowser');
    expect(footer).toContain('shrink-0 border-t-[0.5px] px-item py-bond');
    expect(footer).toContain('<Settings />');
  });

  it('takes its text colours from theme variables', async () => {
    const footer = await readFile(footerPath, 'utf8');

    expect(footer).toContain('text-ink');
    expect(footer).not.toMatch(/text-\[(#|rgba?\()/);
  });
});
