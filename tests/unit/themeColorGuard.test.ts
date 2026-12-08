import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const componentsRoot = join(repoRoot, 'src/components');

// Frozen legacy ratchet: existing call sites cannot grow, and every new component must stay at 0.
const LEGACY_ALLOWLIST: Record<string, { hex: number; rgba: number }> = {
  'src/components/ErrorBoundary.tsx': { hex: 2, rgba: 0 },
  'src/components/GraphView.tsx': { hex: 0, rgba: 2 },
  'src/components/RightPanel.tsx': { hex: 1, rgba: 24 },
  'src/components/Sidebar.tsx': { hex: 2, rgba: 0 },
  'src/components/TopBar.tsx': { hex: 0, rgba: 1 },
  'src/components/sidebar/FileNode.tsx': { hex: 2, rgba: 0 },
  'src/components/sidebar/VaultFooter.tsx': { hex: 7, rgba: 0 },
  'src/components/settings/SettingsButton.tsx': { hex: 3, rgba: 0 },
  'src/components/settings/sections/AppUpdateSettings.tsx': { hex: 1, rgba: 0 },
  'src/components/settings/sections/AppearanceSettings.tsx': { hex: 1, rgba: 0 },
  'src/components/settings/sections/DataSettings.tsx': { hex: 1, rgba: 0 },
  'src/components/settings/sections/data/BackupSection.tsx': { hex: 3, rgba: 0 },
  'src/components/rightPanel/PaneMenu.tsx': { hex: 1, rgba: 3 },
  'src/components/rightPanel/TasksPanel.tsx': { hex: 4, rgba: 10 },
  'src/components/editor/EditorActions.tsx': { hex: 0, rgba: 1 },
};

const REMAPPED_HEX_RE = /\b(?:hover:|focus:|active:|group-hover:)?(?:bg|text|border)-\[#(?:EFEAE3|CC7D5E|2D2D2B|C24444|A26721|D9862B)\b/g;
const RGBA_DODGE_RE = /\b(?:hover:|focus:|active:|group-hover:)?(?:bg|text|border)-\[rgba\(249,\s*249,\s*247,/g;

// Strip JS/TS/JSX block and line comments without eating URL schemes like "https://...".
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(?<!:)\/\/[^\n]*/g, '');
}

async function walkComponentFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...await walkComponentFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && entry.name !== 'ThemeInjector.tsx') {
      results.push(full);
    }
  }
  return results;
}

describe('theme colour token guard', () => {
  it('blocks new remapped literal-hex classes and rgba selector dodges in components', async () => {
    const files = await walkComponentFiles(componentsRoot);
    const violations: string[] = [];

    for (const file of files) {
      const rel = relative(repoRoot, file).replace(/\\/g, '/');
      const source = await readFile(file, 'utf8');
      const stripped = stripComments(source);
      const hexCount = (stripped.match(REMAPPED_HEX_RE) ?? []).length;
      const rgbaCount = (stripped.match(RGBA_DODGE_RE) ?? []).length;
      const limit = LEGACY_ALLOWLIST[rel] ?? { hex: 0, rgba: 0 };

      if (hexCount > limit.hex) {
        violations.push(
          `${rel}: found ${hexCount} remapped literal-hex Tailwind classes (limit ${limit.hex}). Dark mode globally rewrites literal hex classes with !important in index.css/ThemeInjector. Use semantic CSS tokens (e.g. text-[var(--text-primary,#2D2D2B)], bg-[var(--bg-secondary)], var(--accent-color), var(--divider-subtle)) instead.`,
        );
      }
      if (rgbaCount > limit.rgba) {
        violations.push(
          `${rel}: found ${rgbaCount} rgba(249,249,247,...) selector-dodge classes (limit ${limit.rgba}). Use semantic CSS tokens or color-mix(in srgb, var(--text-primary,#2D2D2B) ..., transparent) instead.`,
        );
      }
    }

    expect(violations).toEqual([]);
  });

  it('still catches forbidden literal-hex classes on lines containing URL strings', () => {
    const sample = `<a href="https://example.com" className="text-[#2D2D2B]">link</a> // bg-[#EFEAE3]`;
    const stripped = stripComments(sample);
    expect(stripped.match(REMAPPED_HEX_RE)).toEqual(['text-[#2D2D2B']);
  });
});
