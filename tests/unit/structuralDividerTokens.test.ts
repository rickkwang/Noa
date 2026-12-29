import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const themeInjectorPath = fileURLToPath(new URL('../../src/components/ThemeInjector.tsx', import.meta.url));
const globalStylesPath = fileURLToPath(new URL('../../src/index.css', import.meta.url));
const previewPanePath = fileURLToPath(new URL('../../src/components/editor/PreviewPane.tsx', import.meta.url));
const editorActionsPath = fileURLToPath(new URL('../../src/components/editor/EditorActions.tsx', import.meta.url));

describe('structural divider tokens', () => {
  it('uses the divider token for structural lines without overriding generic light-theme border utilities', async () => {
    const [themeInjector, globalStyles, previewPane, editorActions] = await Promise.all([
      readFile(themeInjectorPath, 'utf8'),
      readFile(globalStylesPath, 'utf8'),
      readFile(previewPanePath, 'utf8'),
      readFile(editorActionsPath, 'utf8'),
    ]);

    expect(globalStyles).not.toContain('.border-\\[\\#2D2D2B\\]');
    expect(themeInjector).not.toContain('.border-\\\\[\\\\#2D2D2B\\\\]\\\\/15 { border-color: var(--divider-subtle) !important; }');
    expect(editorActions).toContain('h-[0.5px] bg-divider');
    expect(previewPane).toContain("const borderColor = 'var(--divider-subtle)';");
    expect(previewPane).not.toContain("isDark ? 'rgba(249,249,247,0.5)' : 'var(--divider-subtle)'");
  });
});
