import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { THEME_SURFACES } from '../../src/lib/themePalette';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const srcRoot = join(repoRoot, 'src');
const indexCssPath = join(srcRoot, 'index.css');
const themeInjectorPath = join(srcRoot, 'components/ThemeInjector.tsx');

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(?<!:)\/\/[^\n]*/g, '');
}

async function walkTsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await walkTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe('architecture invariants', () => {
  it('restricts direct note/folder/workspace storage mutations to mutex-aware persistence owners', async () => {
    const allowedWriters = new Set([
      'src/hooks/useNotes.ts',
      'src/hooks/useNoteImport.ts',
      'src/hooks/useDailyNotes.ts',
    ]);
    const writeCallRe = /\bstorage\.(?:saveNote|saveNotes|saveWorkspace|saveFolders|saveWorkspaceName|deleteNote|pruneOrphanedNotes|clearAll|clearHistory)\s*\(/g;
    const files = await walkTsFiles(srcRoot);
    const violations: string[] = [];

    for (const file of files) {
      const rel = relative(repoRoot, file).replace(/\\/g, '/');
      if (rel === 'src/lib/storage.ts' || allowedWriters.has(rel)) continue;
      const source = await readFile(file, 'utf8');
      const stripped = stripComments(source);
      if (writeCallRe.test(stripped)) {
        violations.push(
          `${rel}: direct storage mutation bypasses useNotes/debounceSave and the import mutex in useNoteImport.ts. Route workspace mutations through useNotes.`,
        );
      }
      writeCallRe.lastIndex = 0;
    }

    expect(violations).toEqual([]);
  });

  it('keeps :root and :root[data-theme="dark"] CSS tokens in sync with THEME_SURFACES, and sets them nowhere else', async () => {
    const [css, injector] = await Promise.all([
      readFile(indexCssPath, 'utf8'),
      readFile(themeInjectorPath, 'utf8'),
    ]);

    const rootMatch = css.match(/:root\s*\{([^}]*--text-primary:[^}]*)\}/);
    const darkMatch = css.match(/:root\[data-theme="dark"\]\s*\{([^}]*--text-primary:[^}]*)\}/);
    expect(rootMatch, 'index.css must define baseline :root theme tokens including --text-primary').not.toBeNull();
    expect(darkMatch, 'index.css must define :root[data-theme="dark"] theme tokens including --text-primary').not.toBeNull();

    const lightBlock = rootMatch![1];
    const darkBlock = darkMatch![1];

    expect(injector).not.toContain('style.setProperty');

    const sharedTokens: Array<[string, string]> = [
      ['--accent-color', '#CC7D5E'],
    ];
    for (const [token, value] of sharedTokens) {
      expect(lightBlock).toContain(`${token}: ${value};`);
    }

    const lightTokens: Array<[string, string]> = [
      ['--bg-primary', THEME_SURFACES.light.primary],
      ['--bg-secondary', THEME_SURFACES.light.secondary],
      ['--bg-sidebar', THEME_SURFACES.light.sidebar],
      ['--sidebar-material-color', THEME_SURFACES.light.sidebarMaterial],
      ['--bg-sidebar-raised', THEME_SURFACES.light.sidebarRaised],
      ['--bg-card', THEME_SURFACES.light.card],
      ['--text-primary', '#2D2D2B'],
      ['--ink-solid', '#52514E'],
      ['--ink-solid-muted', '#898781'],
      ['--divider-subtle', 'rgba(11,11,11,0.10)'],
      ['--border-strong', 'rgba(11,11,11,0.20)'],
    ];
    for (const [token, value] of lightTokens) {
      expect(lightBlock).toContain(`${token}: ${value};`);
    }

    const darkTokens: Array<[string, string]> = [
      ['--bg-primary', THEME_SURFACES.dark.primary],
      ['--bg-secondary', THEME_SURFACES.dark.secondary],
      ['--bg-sidebar', THEME_SURFACES.dark.sidebar],
      ['--sidebar-material-color', THEME_SURFACES.dark.sidebarMaterial],
      ['--bg-sidebar-raised', THEME_SURFACES.dark.sidebarRaised],
      ['--bg-card', THEME_SURFACES.dark.card],
      ['--text-primary', '#F9F9F7'],
      ['--ink-solid', '#C3C2B7'],
      ['--divider-subtle', 'color-mix(in srgb, var(--text-primary) 8%, transparent)'],
      ['--border-strong', 'color-mix(in srgb, var(--text-primary) 16%, transparent)'],
    ];
    for (const [token, value] of darkTokens) {
      expect(darkBlock).toContain(`${token}: ${value};`);
    }
  });
});
