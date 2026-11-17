import { beforeEach, describe, expect, it, vi } from 'vitest';

interface StoreOverrides {
  clear?: () => Promise<void>;
  iterate?: () => Promise<void>;
  getItem?: () => Promise<unknown>;
  setItem?: (key: string, value: unknown) => Promise<unknown>;
  removeItem?: (key: string) => Promise<void>;
}

async function loadStorage({
  notes = {},
  folders = {},
  workspace = {},
}: {
  notes?: StoreOverrides;
  folders?: StoreOverrides;
  workspace?: StoreOverrides;
} = {}) {
  vi.resetModules();

  const defaultStore = {
    clear: vi.fn(async () => undefined),
    iterate: vi.fn(async () => undefined),
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async <T>(_key: string, value: T) => value),
    removeItem: vi.fn(async () => undefined),
  };
  const stores = [
    { ...defaultStore, ...notes },
    { ...defaultStore, ...folders },
    { ...defaultStore, ...workspace },
    defaultStore,
    defaultStore,
  ];

  vi.doMock('localforage', () => ({
    default: {
      createInstance: vi.fn(() => stores.shift() ?? defaultStore),
    },
  }));

  return (await import('../../src/lib/storage')).storage;
}

describe('storage read errors', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('propagates a notes-store read failure instead of reporting an empty store', async () => {
    const readError = new Error('notes database unavailable');
    const storage = await loadStorage({
      notes: { iterate: vi.fn(async () => Promise.reject(readError)) },
    });

    await expect(storage.getNotes()).rejects.toBe(readError);
  });

  it('propagates a folders-store read failure instead of reporting an empty store', async () => {
    const readError = new Error('folders database unavailable');
    const storage = await loadStorage({
      folders: { getItem: vi.fn(async () => Promise.reject(readError)) },
    });

    await expect(storage.getFolders()).rejects.toBe(readError);
  });

  it('propagates a workspace-store read failure instead of replacing its name', async () => {
    const readError = new Error('workspace database unavailable');
    const storage = await loadStorage({
      workspace: { getItem: vi.fn(async () => Promise.reject(readError)) },
    });

    await expect(storage.getWorkspaceName()).rejects.toBe(readError);
  });

  it('still reports a successfully-read empty database as empty', async () => {
    const storage = await loadStorage();

    await expect(storage.getNotes()).resolves.toBeNull();
    await expect(storage.getFolders()).resolves.toBeNull();
    await expect(storage.getWorkspaceName()).resolves.toBeNull();
  });
});
