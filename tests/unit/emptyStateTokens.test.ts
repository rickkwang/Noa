import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const emptyStateDir = fileURLToPath(new URL('../../src/components/emptyState', import.meta.url));
const LITERAL_COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(/g;

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(?<!:)\/\/[^\n]*/g, '');
}

describe('emptyState scene tokens', () => {
  it('uses --px-* CSS tokens from emptyState.css with zero literal colours in scene TS/TSX files', async () => {
    const entries = await readdir(emptyStateDir);
    const tsFiles = entries.filter((name) => /\.(ts|tsx)$/.test(name)).sort();
    expect(tsFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of tsFiles) {
      const source = await readFile(join(emptyStateDir, file), 'utf8');
      const stripped = stripComments(source);
      const matches = stripped.match(LITERAL_COLOR_RE);
      if (matches?.length) {
        violations.push(
          `src/components/emptyState/${file}: found literal colour(s) ${matches.join(', ')}. Define tones as --px-* tokens in emptyState.css so dark mode draws the night palette instead of inverting literals.`,
        );
      }
    }

    expect(violations).toEqual([]);
  });
});
