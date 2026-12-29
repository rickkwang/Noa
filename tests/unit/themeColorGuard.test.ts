import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const componentsRoot = join(repoRoot, 'src/components');

const LITERAL_HEX_RE = /\b(?:hover:|focus:|active:|group-hover:)?(?:bg|text|border)-\[#(?:EFEAE3|CC7D5E|2D2D2B|C24444|A26721|D9862B)\b/g;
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
  it('blocks new literal-hex classes and rgba selector dodges in components', async () => {
    const files = await walkComponentFiles(componentsRoot);
    const violations: string[] = [];

    for (const file of files) {
      const rel = relative(repoRoot, file).replace(/\\/g, '/');
      const source = await readFile(file, 'utf8');
      const stripped = stripComments(source);
      const hexCount = (stripped.match(LITERAL_HEX_RE) ?? []).length;
      const rgbaCount = (stripped.match(RGBA_DODGE_RE) ?? []).length;

      if (hexCount > 0) {
        violations.push(
          `${rel}: found ${hexCount} literal-hex Tailwind classes. A literal colour does not follow the theme. Use semantic CSS tokens (e.g. text-ink, bg-[var(--bg-secondary)], var(--accent-color), var(--divider-subtle)) instead.`,
        );
      }
      if (rgbaCount > 0) {
        violations.push(
          `${rel}: found ${rgbaCount} rgba(249,249,247,...) selector-dodge classes. Use the ink-* and wash-* colour tokens instead.`,
        );
      }
    }

    expect(violations).toEqual([]);
  });

  it('still catches forbidden literal-hex classes on lines containing URL strings', () => {
    const sample = `<a href="https://example.com" className="text-[#2D2D2B]">link</a> // bg-[#EFEAE3]`;
    const stripped = stripComments(sample);
    expect(stripped.match(LITERAL_HEX_RE)).toEqual(['text-[#2D2D2B']);
  });
});
