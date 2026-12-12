import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

interface RegressionEntry {
  commit: string;
  kind: 'property' | 'model' | 'deterministic';
  status: 'covered' | 'pending';
  reason?: string;
  tests: string[];
}

const manifest = JSON.parse(readFileSync(fileURLToPath(new URL('../regression-manifest.json', import.meta.url)), 'utf8')) as {
  version: number;
  entries: RegressionEntry[];
};

describe('historical regression manifest', () => {
  it('has unique fix commits and valid coverage classifications', () => {
    expect(manifest.version).toBe(1);
    expect(new Set(manifest.entries.map((entry) => entry.commit)).size).toBe(manifest.entries.length);
    for (const entry of manifest.entries) {
      expect(entry.commit).toMatch(/^[0-9a-f]{7,40}$/);
      expect(['property', 'model', 'deterministic']).toContain(entry.kind);
      expect(['covered', 'pending']).toContain(entry.status);
      if (entry.kind === 'deterministic') expect(entry.reason).toBeTruthy();
      if (entry.status === 'covered' && entry.kind !== 'deterministic') expect(entry.tests.length).toBeGreaterThan(0);
    }
  });

  it('references only existing test or build-check files', () => {
    for (const entry of manifest.entries) {
      for (const testPath of entry.tests) expect(existsSync(testPath), `${entry.commit}: ${testPath}`).toBe(true);
    }
  });
});
