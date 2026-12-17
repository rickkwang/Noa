import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

const REQUIRED_REDACTED_SURFACES = [
  'src/components/sidebar/FileNode.tsx',
  'src/components/sidebar/TagBrowser.tsx',
  'src/components/sidebar/VaultFooter.tsx',
  'src/components/CommandPaletteDialog.tsx',
  'src/components/rightPanel/LinkList.tsx',
  'src/components/Sidebar.tsx',
  'src/components/sidebar/SearchResults.tsx',
  'src/components/editor/EditorHeader.tsx',
  'src/components/editor/PreviewPane.tsx',
];

const NAVIGATION_DIRS = [
  'src/components/sidebar',
  'src/components/rightPanel',
];

// Detects JSX text interpolations that display note titles, folder names, or vault names.
const VISIBLE_ENTITY_NAME_RE = />\s*\{[^}]*(?:\.title\b|noteTitle\b|folderName\b|folder\.name\b|vaultName\b)[^}]*\}/;
const DELEGATES_TO_REDACTED_ROW_RE = /<(?:LinkRow|FileNode)\b/;

describe('window capture privacy redaction guard', () => {
  it('retains data-capture-redact CSS rules in src/index.css', async () => {
    const css = await readFile(join(repoRoot, 'src/index.css'), 'utf8');
    expect(css).toContain('html[data-capture-redact="true"] [data-capture-redact]');
    expect(css).toContain('html[data-capture-redact="true"] [data-capture-redact]::after');
  });

  it('keeps data-capture-redact on all known navigation and list surfaces', async () => {
    const missing: string[] = [];
    for (const rel of REQUIRED_REDACTED_SURFACES) {
      const source = await readFile(join(repoRoot, rel), 'utf8');
      if (!source.includes('data-capture-redact')) {
        missing.push(rel);
      }
    }
    expect(missing).toEqual([]);
  });

  it('requires every sidebar/rightPanel component that renders note, folder, or vault names to mark data-capture-redact', async () => {
    const violations: string[] = [];

    for (const relDir of NAVIGATION_DIRS) {
      const entries = await readdir(join(repoRoot, relDir), { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.tsx')) continue;
        const full = join(repoRoot, relDir, entry.name);
        const rel = relative(repoRoot, full).replace(/\\/g, '/');
        const source = await readFile(full, 'utf8');
        if (VISIBLE_ENTITY_NAME_RE.test(source) && !source.includes('data-capture-redact') && !DELEGATES_TO_REDACTED_ROW_RE.test(source)) {
          violations.push(
            `${rel}: renders note/folder/vault names in navigation UI without data-capture-redact. Desktop window capture (useWindowCapture) will leak unmarked names in screenshots. Add data-capture-redact to non-active note/folder/tag/vault labels (leave only the active note unmarked).`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
