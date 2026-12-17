import { expect, test } from './fixtures';

// Matches only the row-description form ("… as the Markdown vault (ready)"), not
// the disconnected body copy, so a regression showing the wrong state still fails.
async function expectVaultSyncStatus(
  page: import('@playwright/test').Page,
  status: 'ready' | 'error',
  options?: { timeout?: number },
) {
  await expect(page.getByRole('group', { name: 'Vault Folder', exact: true })).toContainText(
    new RegExp(`as the Markdown vault \\(${status}\\)`, 'i'),
    options,
  );
}

async function waitForMarkerPersisted(page: import('@playwright/test').Page, marker: string) {
  await page.waitForFunction(
    async (target) => {
      const request = indexedDB.open('redaction-diary-notes-db');
      const db = await new Promise<IDBDatabase | null>((resolve) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      });
      if (!db) return false;

      const tx = db.transaction('notes', 'readonly');
      const store = tx.objectStore('notes');
      const entries = await new Promise<any[]>((resolve) => {
        const out: any[] = [];
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            resolve(out);
            return;
          }
          out.push({ key: cursor.key, value: cursor.value });
          cursor.continue();
        };
        cursorReq.onerror = () => resolve([]);
      });

      db.close();
      return entries.some((entry) =>
        String(entry?.key).startsWith('note:') &&
        typeof entry?.value?.content === 'string' &&
        entry.value.content.includes(target)
      );
    },
    marker,
    { timeout: 10_000 },
  );
}

async function waitForFoldersPersisted(page: import('@playwright/test').Page, expectedPaths: string[]) {
  await page.waitForFunction(
    async (paths) => {
      const request = indexedDB.open('redaction-diary-folders-db');
      const db = await new Promise<IDBDatabase | null>((resolve) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      });
      if (!db) return false;

      const tx = db.transaction('folders', 'readonly');
      const store = tx.objectStore('folders');
      const folders = await new Promise<any[]>((resolve) => {
        const out: any[] = [];
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            resolve(out);
            return;
          }
          out.push(cursor.value);
          cursor.continue();
        };
        cursorReq.onerror = () => resolve([]);
      });

      db.close();
      const names = new Set(folders.filter((folder) => folder && typeof folder.name === 'string').map((folder) => folder.name));
      return paths.every((path) => names.has(path));
    },
    expectedPaths,
    { timeout: 10_000 },
  );
}

async function waitForAttachmentPersisted(page: import('@playwright/test').Page, filename: string) {
  await page.waitForFunction(
    async (target) => {
      const noteRequest = indexedDB.open('redaction-diary-notes-db');
      const noteDb = await new Promise<IDBDatabase | null>((resolve) => {
        noteRequest.onsuccess = () => resolve(noteRequest.result);
        noteRequest.onerror = () => resolve(null);
      });
      if (!noteDb) return false;

      const notes = await new Promise<any[]>((resolve) => {
        const tx = noteDb.transaction('notes', 'readonly');
        const store = tx.objectStore('notes');
        const out: any[] = [];
        const cursorReq = store.openCursor();
        cursorReq.onsuccess = () => {
          const cursor = cursorReq.result;
          if (!cursor) {
            resolve(out);
            return;
          }
          out.push(cursor.value);
          cursor.continue();
        };
        cursorReq.onerror = () => resolve([]);
      });
      noteDb.close();

      const attachment = notes
        .flatMap((note) => note?.attachments ?? [])
        .find((candidate) => candidate && candidate.filename === target);
      if (!attachment?.id) return false;

      const blobRequest = indexedDB.open('redaction-diary-attachments-db');
      const blobDb = await new Promise<IDBDatabase | null>((resolve) => {
        blobRequest.onsuccess = () => resolve(blobRequest.result);
        blobRequest.onerror = () => resolve(null);
      });
      if (!blobDb) return false;

      const blob = await new Promise<Blob | null>((resolve) => {
        const tx = blobDb.transaction('attachments', 'readonly');
        const store = tx.objectStore('attachments');
        const getReq = store.get(`blob:${attachment.id}`);
        getReq.onsuccess = () => resolve((getReq.result as Blob | null) ?? null);
        getReq.onerror = () => resolve(null);
      });
      blobDb.close();
      return blob instanceof Blob && blob.size > 0;
    },
    filename,
    { timeout: 10_000 },
  );
}

type EditorMode = 'edit' | 'preview';

async function ensureEditorMode(page: import('@playwright/test').Page, targetMode: EditorMode) {
  const modeButton = page.getByRole('button', { name: /Switch to (Live Preview|Reading view)/ });
  const targetLabel = targetMode === 'edit' ? 'Live Preview' : 'Reading view';
  await expect(modeButton).toBeVisible();
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (await modeButton.getAttribute('aria-description') === `Current view: ${targetLabel}`) return;
    await modeButton.click();
  }
  await expect(modeButton).toHaveAttribute('aria-description', `Current view: ${targetLabel}`);
}

async function ensureEditMode(page: import('@playwright/test').Page) {
  await ensureEditorMode(page, 'edit');
  await expect(page.locator('.cm-content').first()).toBeVisible();
}

async function ensurePreviewMode(page: import('@playwright/test').Page) {
  await ensureEditorMode(page, 'preview');
  await expect(page.locator('.prose').last()).toBeVisible();
}

async function createNewNote(page: import('@playwright/test').Page) {
  await page.getByRole('button', { name: 'New note', exact: true }).click();
  await ensureEditMode(page);
}

async function installMockDirectoryPicker(
  page: import('@playwright/test').Page,
) {
  await page.addInitScript(async () => {
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const syncMode = { failReads: false, failWrites: false, failWriteNames: [] as string[], nextWriteDelayMs: 0 };
    (window as typeof window & { __syncMode?: typeof syncMode }).__syncMode = syncMode;
    (window as typeof window & { __pickerInvoked?: boolean }).__pickerInvoked = false;

    class MockFileHandle {
      kind = 'file' as const;
      name: string;
      lastModified = Date.now();
      private text = '';
      get content() { return this.text; }
      set content(value: string) {
        this.text = value;
        this.lastModified = Math.max(Date.now(), this.lastModified + 1);
      }
      mimeType = '';
      binaryBase64: string | null = null;

      constructor(name: string, mimeType = '') {
        this.name = name;
        this.mimeType = mimeType;
      }

      async getFile() {
        if (syncMode.failReads) {
          throw new DOMException('blocked', 'NotAllowedError');
        }
        const binary = this.binaryBase64
          ? Uint8Array.from(atob(this.binaryBase64), (char) => char.charCodeAt(0))
          : this.content;
        return new File([binary], this.name, {
          lastModified: this.lastModified,
          type: this.mimeType,
        });
      }

      async createWritable() {
        const nextWriteDelayMs = syncMode.nextWriteDelayMs;
        syncMode.nextWriteDelayMs = 0;
        await delay(40 + nextWriteDelayMs);
        if (syncMode.failWrites || syncMode.failWriteNames.includes(this.name)) {
          throw new DOMException('blocked', 'NotAllowedError');
        }
        const fileHandle = this;
        let staged: string | Blob | undefined;
        return {
          async write(value: string | Blob) {
            await delay(40);
            staged = value;
          },
          async close() {
            await delay(20);
            if (staged instanceof Blob) {
              fileHandle.mimeType = staged.type;
              fileHandle.content = await staged.text();
              fileHandle.binaryBase64 = btoa(String.fromCharCode(...new Uint8Array(await staged.arrayBuffer())));
            } else if (staged !== undefined) {
              fileHandle.content = staged;
              fileHandle.binaryBase64 = null;
            }
          },
          async abort() {
            staged = undefined;
          },
        };
      }
    }

    class MockDirectoryHandle {
      kind = 'directory' as const;
      name: string;
      entriesMap = new Map<string, MockDirectoryHandle | MockFileHandle>();

      constructor(name: string) {
        this.name = name;
      }

      async getDirectoryHandle(childName: string, { create } = { create: false }) {
        await delay(30);
        const existing = this.entriesMap.get(childName);
        if (existing instanceof MockDirectoryHandle) return existing;
        if (existing) throw new DOMException('missing', 'TypeMismatchError');
        if (!create) throw new DOMException('missing', 'NotFoundError');
        const next = new MockDirectoryHandle(childName);
        this.entriesMap.set(childName, next);
        return next;
      }

      async getFileHandle(fileName: string, { create } = { create: false }) {
        await delay(30);
        const existing = this.entriesMap.get(fileName);
        if (existing instanceof MockFileHandle) return existing;
        if (existing) throw new DOMException('missing', 'TypeMismatchError');
        if (!create) throw new DOMException('missing', 'NotFoundError');
        const next = new MockFileHandle(fileName);
        this.entriesMap.set(fileName, next);
        return next;
      }

      async removeEntry(entryName: string) {
        await delay(20);
        this.entriesMap.delete(entryName);
      }

      async *entries() {
        await delay(20);
        for (const entry of this.entriesMap.entries()) {
          yield entry;
        }
      }

      async queryPermission() {
        return 'granted';
      }

      async requestPermission() {
        return 'granted';
      }
    }

    const seedFromPath = (
      root: MockDirectoryHandle,
      path: string,
      content?: string,
      base64?: string,
      type?: string,
    ) => {
      const parts = path.split('/').filter(Boolean);
      if (parts.length === 0) return;
      let current: MockDirectoryHandle = root;
      for (let i = 0; i < parts.length - 1; i += 1) {
        const dirName = parts[i];
        const existing = current.entriesMap.get(dirName);
        if (existing instanceof MockDirectoryHandle) {
          current = existing;
          continue;
        }
        const next = new MockDirectoryHandle(dirName);
        current.entriesMap.set(dirName, next);
        current = next;
      }
      const fileName = parts[parts.length - 1];
      const file = new MockFileHandle(fileName, type ?? '');
      if (typeof content === 'string') {
        file['content'] = content;
      }
      if (typeof base64 === 'string') {
        file['binaryBase64'] = base64;
      }
      current.entriesMap.set(fileName, file);
    };

    const picker: NonNullable<typeof window.showDirectoryPicker> = async () => {
      await delay(30);
      (window as typeof window & { __pickerInvoked?: boolean }).__pickerInvoked = true;
      const seed = (window as typeof window & {
        __pickerSeed?: { rootName?: string; dirs?: string[]; files?: Array<{ path: string; content?: string; base64?: string; type?: string }> };
      }).__pickerSeed;
      const root = new MockDirectoryHandle(seed?.rootName || 'mock-vault');
      (window as typeof window & {
        __readMockVaultFile?: (path: string) => string | null;
      }).__readMockVaultFile = (path: string) => {
        const parts = path.split('/').filter(Boolean);
        let current: MockDirectoryHandle | MockFileHandle = root;
        for (const part of parts) {
          if (!(current instanceof MockDirectoryHandle)) return null;
          const next = current.entriesMap.get(part);
          if (!next) return null;
          current = next;
        }
        return current instanceof MockFileHandle ? current.content : null;
      };
      if (seed) {
        (seed.dirs ?? []).forEach((dirPath) => {
          const parts = dirPath.split('/').filter(Boolean);
          let current = root;
          for (const part of parts) {
            const existing = current.entriesMap.get(part);
            if (existing instanceof MockDirectoryHandle) {
              current = existing;
              continue;
            }
            const next = new MockDirectoryHandle(part);
            current.entriesMap.set(part, next);
            current = next;
          }
        });
        (seed.files ?? []).forEach(({ path, content, base64, type }) => seedFromPath(root, path, content, base64, type));
      }
      return root as unknown as FileSystemDirectoryHandle;
    };
    try {
      // Delete a native, non-writable picker first so the mock reliably shadows it.
      delete (window as typeof window & { showDirectoryPicker?: unknown }).showDirectoryPicker;
    } catch {
      // Best effort.
    }
    Object.defineProperty(window, 'showDirectoryPicker', {
      configurable: true,
      writable: true,
      value: picker,
    });

  });
}

// Opts out of the shared onboarding suppression to drive the real first-launch
// sequence. The two notices are sequential (storage notice gated on !showVaultOnboarding),
// so assert that order.
test.describe('first launch', () => {
  test.use({ vaultOnboarding: 'shown' });

  test('offers vault setup, then local-storage guidance', async ({ page }) => {
    await page.goto('/');

    const onboarding = page.getByRole('dialog', { name: 'Connect a Markdown folder' });
    await expect(onboarding).toBeVisible();
    await expect(onboarding.getByRole('heading', { name: 'Connect a Markdown folder' })).toBeVisible();
    await expect(page.getByText('Local storage only')).toBeHidden();

    await page.getByRole('button', { name: 'Continue without a folder' }).click();
    await expect(onboarding).toBeHidden();

    await expect(page.getByText('Local storage only')).toBeVisible();
    await expect(page.getByText(/Local notes and settings are separate in the browser and desktop app/)).toBeVisible();
    await page.getByRole('button', { name: 'Got it' }).click();
    await expect(page.getByText('Local storage only')).toBeHidden();
  });

  test('vault choice is remembered across reloads', async ({ page }) => {
    await page.goto('/');
    await page.getByRole('button', { name: 'Continue without a folder' }).click();
    await expect(page.getByRole('dialog', { name: 'Connect a Markdown folder' })).toBeHidden();

    await page.reload();
    await expect(page.getByRole('dialog', { name: 'Connect a Markdown folder' })).toBeHidden();
  });
});

test('create notes and edited content persists after reload', async ({ page }) => {
  const marker = `smoke-${Date.now()}`;
  await page.goto('/');

  await createNewNote(page);

  await page.locator('.cm-content').last().click();
  await page.keyboard.type(`# ${marker}\n\n- [ ] task`);
  await waitForMarkerPersisted(page, marker);
  await page.reload();
  await waitForMarkerPersisted(page, marker);
});

test('wiki-link preview mode is reachable', async ({ page }) => {
  const linkedTitle = `Linked-${Date.now()}`;
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').first().click();
  await page.keyboard.type(`Jump to [[${linkedTitle}]]`);
  await ensurePreviewMode(page);
  await expect(page.getByRole('button', { name: 'Switch to Live Preview' })).toBeVisible();
});

test('preview renders headings, table, math, callout, footnote, and task list', async ({ page }) => {
  const marker = `render-${Date.now()}`;
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').first().click();
  await page.keyboard.type(`# ${marker}

Inline code: \`@anthropic-ai/sandbox-runtime\`

| Col A | Col B |
| --- | --- |
| 1 | 2 |

Inline math: $a^2 + b^2 = c^2$

$$
E = mc^2
$$

> [!NOTE]
> callout body

- [ ] unchecked task
- [x] checked task

Footnote ref[^1]

[^1]: footnote body
`);

  await waitForMarkerPersisted(page, marker);
  await ensurePreviewMode(page);

  const preview = page.locator('.prose').last();
  await expect(preview.getByText(marker, { exact: true })).toBeVisible();
  await expect(preview.getByText('@anthropic-ai/sandbox-runtime', { exact: true })).toBeVisible();
  await expect(preview.getByRole('columnheader', { name: 'Col A' })).toBeVisible();
  await expect(preview.getByRole('columnheader', { name: 'Col B' })).toBeVisible();
  await expect(preview.locator('.katex').first()).toBeVisible();
  await expect(preview.getByText('callout body')).toBeVisible();
  await expect(preview.getByText('footnote body')).toBeVisible();
  await expect(preview.locator('li.task-list-item')).toHaveCount(2);
});

test('imported multi-line callouts render styled chrome, not raw [!TYPE] blockquotes', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByTestId('sidebar-file-tree')).toBeVisible();

  // Typing auto-continues "> " and nests the body, so inject the callout via storage as an import would.
  await page.evaluate(async () => {
    const ts = new Date().toISOString();
    const notes = [
      {
        id: 'callout-titled', title: 'CalloutTitled',
        content: '> [!NOTE] Callout Title\n> callout body\n',
        createdAt: ts, updatedAt: ts, folder: '', tags: [], links: [], linkRefs: [], source: 'noa',
      },
      {
        id: 'callout-untitled', title: 'CalloutUntitled',
        content: '> [!TIP]\n> tip body\n',
        createdAt: ts, updatedAt: ts, folder: '', tags: [], links: [], linkRefs: [], source: 'noa',
      },
    ];
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open('redaction-diary-notes-db');
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('notes', 'readwrite');
        for (const note of notes) tx.objectStore('notes').put(note, `note:${note.id}`);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      request.onerror = () => reject(request.error);
    });
  });
  await page.reload();
  await expect(page.getByTestId('sidebar-file-tree')).toBeVisible();

  // The raw [!NOTE] marker must be consumed, not leaked into a plain blockquote.
  await page.getByTestId('sidebar-file-tree').getByText('CalloutTitled', { exact: true }).click();
  await ensurePreviewMode(page);
  const titledPreview = page.locator('.prose').last();
  await expect(titledPreview.getByText('Callout Title', { exact: true })).toBeVisible();
  await expect(titledPreview.getByText('[!NOTE]')).toHaveCount(0);
  await expect(titledPreview.getByText('callout body')).toBeVisible();

  // Body line must not be promoted into the title.
  await ensureEditMode(page);
  await page.getByTestId('sidebar-file-tree').getByText('CalloutUntitled', { exact: true }).click();
  await ensurePreviewMode(page);
  const untitledPreview = page.locator('.prose').last();
  await expect(untitledPreview.getByText('Tip', { exact: true })).toBeVisible();
  await expect(untitledPreview.getByText('tip body')).toBeVisible();
});

test('invalid JSON import is blocked with readable error', async ({ page }) => {
  await page.goto('/');
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Data' }).click();

  const fileChooser = page.locator('input[type="file"][accept=".json"]');
  await fileChooser.setInputFiles({
    name: 'invalid.json',
    mimeType: 'application/json',
    buffer: Buffer.from('{"oops":true}'),
  });

  await expect(page.getByText(/backup file format is invalid|missing notes array/i)).toBeVisible();
});

test('export json button is available from backup section', async ({ page }) => {
  await page.goto('/');
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Data' }).click();
  await expect(page.getByRole('button', { name: 'Export JSON' })).toBeVisible();
});

test('reset and import recovery flow uses confirmation', async ({ page }) => {
  await page.goto('/');
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('group', { name: 'New Workspace', exact: true }).getByRole('button').click();
  await expect(page.getByText(/this will clear current data/i)).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByText(/this will clear current data/i)).toBeHidden();
});

test('recovery dialog isolates the writable application keyboard surface', async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('recovery-legacy-seeded')) return;
    sessionStorage.setItem('recovery-legacy-seeded', '1');
    localStorage.setItem('pixel-notes', '{invalid legacy json');
  });
  await page.goto('/');

  const dialog = page.getByRole('dialog', { name: 'Recovery Needed' });
  const appShell = page.locator('.noa-app-shell');
  await expect(dialog).toBeVisible();
  await expect(appShell).toHaveAttribute('inert', '');
  await expect(appShell).toHaveAttribute('aria-hidden', 'true');
  await expect(dialog.getByRole('button', { name: 'Retry Read' })).toBeFocused();

  for (let index = 0; index < 4; index += 1) {
    await page.keyboard.press('Tab');
    await expect.poll(() => page.evaluate(() => (
      document.querySelector('[role="dialog"]')?.contains(document.activeElement) ?? false
    ))).toBe(true);
  }

  await dialog.getByRole('button', { name: 'New Empty Workspace' }).click();
  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page.locator('.noa-app-shell')).not.toHaveAttribute('inert', '');
  await expect(page.getByRole('dialog', { name: 'Recovery Needed' })).toHaveCount(0);
  await expect(page.getByTestId('sidebar-file-tree')).toBeVisible();
});

test('successful recovery import clears corrupt legacy data across reloads', async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('recovery-import-legacy-seeded')) return;
    sessionStorage.setItem('recovery-import-legacy-seeded', '1');
    localStorage.setItem('pixel-notes', '{invalid legacy json');
  });
  await page.goto('/');

  const dialog = page.getByRole('dialog', { name: 'Recovery Needed' });
  await expect(dialog).toBeVisible();
  const timestamp = new Date().toISOString();
  await dialog.locator('input[type="file"][accept=".json"]').setInputFiles({
    name: 'recovery.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({
      notes: [{
        id: 'recovered-note',
        title: 'Recovered Note',
        content: '# Recovered',
        createdAt: timestamp,
        updatedAt: timestamp,
        folder: 'diary',
        tags: [],
        links: [],
        linkRefs: [],
      }],
      folders: [{ id: 'diary', name: 'Diary' }],
      workspaceName: 'Recovered Workspace',
    })),
  });

  await expect(dialog).toBeHidden();
  await page.reload();
  await expect(page.locator('.noa-app-shell')).not.toHaveAttribute('inert', '');
  await expect(page.getByRole('dialog', { name: 'Recovery Needed' })).toHaveCount(0);
  await expect(page.getByTestId('sidebar-file-tree').getByText('Recovered Note', { exact: true })).toBeVisible();
});

test('the title-bar panel menu switches right-column cards on and off', async ({ page }) => {
  await page.goto('/');
  const menuButton = page.getByRole('button', { name: 'Panels' });
  const item = (name: string) => page.getByRole('menuitemcheckbox', { name, exact: true });
  const openCards = page.locator('[data-pane][data-state="open"]');

  await expect(menuButton).toHaveAttribute('data-panel-open', 'true');
  await expect(openCards).toHaveCount(1);
  await menuButton.click();
  await expect(item('Tasks')).toHaveAttribute('aria-checked', 'true');
  await expect(item('Graph')).toHaveAttribute('aria-checked', 'false');

  await item('Graph').click();
  await expect(page.getByRole('menu')).toHaveCount(0);
  await expect(openCards).toHaveCount(2);

  await menuButton.click();
  await page.getByRole('menuitem', { name: 'Toggle right panel' }).click();
  await expect(menuButton).toHaveAttribute('data-panel-open', 'false');
  await menuButton.click();
  await expect(item('Tasks')).toHaveAttribute('aria-checked', 'false');

  await item('Graph').click();
  await expect(menuButton).toHaveAttribute('data-panel-open', 'true');
  await expect(openCards).toHaveCount(1);
  await expect(page.locator('[data-pane="graph"]')).toHaveAttribute('data-state', 'open');

  await page.locator('[data-pane="graph"]').getByRole('button', { name: 'Close panel' }).click();
  await expect(menuButton).toHaveAttribute('data-panel-open', 'false');
  await menuButton.click();
  await page.getByRole('menuitem', { name: 'Toggle right panel' }).click();
  await expect(menuButton).toHaveAttribute('data-panel-open', 'true');
});

test('dragging a card by its move handle swaps the two cards and keeps the order', async ({ page }) => {
  await page.goto('/');
  const menuButton = page.getByRole('button', { name: 'Panels' });
  await menuButton.click();
  await page.getByRole('menuitemcheckbox', { name: 'Backlinks', exact: true }).click();
  const tasks = page.locator('[data-pane="tasks"]');
  const backlinks = page.locator('[data-pane="backlinks"]');
  const top = async (card: typeof tasks) => (await card.boundingBox())!.y;
  expect(await top(tasks)).toBeLessThan(await top(backlinks));

  const handle = (await tasks.getByRole('button', { name: 'Move panel' }).boundingBox())!;
  const lower = (await backlinks.boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(handle.x + handle.width / 2, lower.y + lower.height, { steps: 10 });
  await page.mouse.up();

  // The swap commits after the settle animation; transforms alone already show the new order before that.
  await expect.poll(() => page.evaluate(() => localStorage.getItem('app-right-panes'))).toBe('["backlinks","tasks"]');
  expect(await top(backlinks)).toBeLessThan(await top(tasks));
  await page.reload();
  await expect.poll(async () => (await top(backlinks)) < (await top(tasks))).toBe(true);
});

test('image viewer zooms around the pointer, ignores sub-4px jitter, and closes on click', async ({ page }) => {
  // 400×300 solid PNG served from a fake origin, so the preview has a real image to open.
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#4a90d9"/></svg>';
  await page.route('https://img.test/pic.svg', route => route.fulfill({ contentType: 'image/svg+xml', body: svg }));
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').last().click();
  await page.keyboard.type('![pic](https://img.test/pic.svg)');
  await ensurePreviewMode(page);
  // The thumbnail grows into the viewer through a view transition; input reaches the page once it finishes.
  await page.evaluate(() => {
    const start = document.startViewTransition.bind(document);
    document.startViewTransition = ((cb: () => void) => {
      const transition = start(cb);
      (window as unknown as { vt: Promise<void> }).vt = transition.finished;
      return transition;
    }) as typeof document.startViewTransition;
  });
  await page.locator('.prose img[alt="pic"]').last().click();
  expect(await page.evaluate(() => (window as unknown as { vt?: Promise<void> }).vt?.then(() => true))).toBe(true);

  const viewer = page.getByRole('dialog', { name: 'pic' });
  const image = viewer.locator('img');
  await expect(image).toBeVisible();
  const before = (await image.boundingBox())!;

  // Zoom at a point left of centre: that point stays under the pointer, so the image grows rightwards.
  const px = before.x + before.width * 0.25;
  const py = before.y + before.height / 2;
  await page.mouse.move(px, py);
  await page.mouse.wheel(0, -300);
  await expect.poll(async () => (await image.boundingBox())!.width).toBeGreaterThan(before.width * 1.5);
  const after = (await image.boundingBox())!;
  const fractionUnderPointer = (px - after.x) / after.width;
  expect(Math.abs(fractionUnderPointer - 0.25)).toBeLessThan(0.02);

  // Past 4px it pans the zoomed image and the viewer stays open.
  await page.mouse.down();
  await page.mouse.move(px + 40, py, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await image.boundingBox())!.x).toBeGreaterThan(after.x + 30);
  await page.waitForTimeout(300);
  await expect(viewer).toBeVisible();

  // A 2px wobble while pressed is a click, not a pan: it closes rather than moving the image.
  await page.mouse.down();
  await page.mouse.move(px + 42, py + 1);
  await page.mouse.up();
  await expect(viewer).toHaveCount(0);
});

test('a checked task holds its place, done, before settling into Completed', async ({ page }) => {
  const marker = `settle-${Date.now()}`;
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').last().click();
  await page.keyboard.type(`- [ ] ${marker}`);
  const pane = page.locator('[data-pane="tasks"]');
  const row = pane.locator('.group', { hasText: marker });
  await row.getByRole('button', { name: 'Complete task' }).click();
  await expect(row.getByRole('button', { name: 'Reopen task' })).toBeVisible();
  await expect(pane.getByRole('button', { name: /completed$/ })).toHaveCount(0);
  await expect(pane.getByRole('button', { name: '1 completed' })).toBeVisible({ timeout: 3000 });
});

test('a backlink shows the linking line and opens the source note at it', async ({ page }) => {
  const marker = `mention-${Date.now()}`;
  await page.goto('/');
  await page.getByRole('button', { name: 'Panels' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Backlinks', exact: true }).click();
  await page.keyboard.press('Escape');
  await createNewNote(page);
  await page.locator('.cm-content').last().click();
  await page.keyboard.type(`intro\n\n${marker} [[Welcome to Noa]] here`);
  await page.locator('.editor-tab', { hasText: 'Welcome to Noa' }).click();
  const row = page.locator('[data-pane="backlinks"]').getByRole('button', { name: new RegExp(marker) });
  await expect(row).toContainText(`${marker} Welcome to Noa here`);
  await row.click();
  const landed = page.locator('.cm-line.noa-landed-line');
  await expect(landed).toHaveCount(1);
  await expect(landed).toContainText(marker);
});

test('the sidebar search field keeps every typed character and Escape clears it', async ({ page }) => {
  await page.goto('/');
  const field = page.getByPlaceholder('Search', { exact: true });
  await field.click();
  await page.keyboard.type('welcome');
  await expect(field).toHaveValue('welcome');
  await page.keyboard.press('Escape');
  await expect(field).toHaveValue('');
});

test('jumping to a task flashes the line it lands on, then clears', async ({ page }) => {
  const marker = `landme-${Date.now()}`;
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').last().click();
  await page.keyboard.type(`intro\n\n- [ ] ${marker}`);
  // Scoped to this note's row: first run also seeds the Welcome checklist into the Tasks pane.
  const row = page.locator('[data-pane="tasks"] .group', { hasText: marker });
  await row.hover();
  await row.getByRole('button', { name: /^Open source note/ }).click();
  const landed = page.locator('.cm-line.noa-landed-line');
  await expect(landed).toHaveCount(1);
  await expect(landed).toContainText(marker);
  await expect(landed).toHaveCount(0, { timeout: 3000 });
});

test('note rail opens beside the editor and its cards reorder by dragging the grip', async ({ page }) => {
  await page.goto('/');
  // Docked only once the right panel is out of the way.
  await page.getByRole('button', { name: 'Close panel' }).click();
  await page.getByRole('button', { name: 'Show calendar and tags' }).click();
  const rail = page.locator('[data-note-rail="true"]');
  await expect(rail).toBeVisible();
  // Visual order: cards are placed with CSS `order`, so DOM order never changes.
  const titles = () => rail.evaluate((el) => [...el.querySelectorAll('section')]
    .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
    .map((s) => s.querySelector('h3')?.textContent ?? ''));
  expect(await titles()).toEqual(['Calendar', 'Tags']);

  // Downward: the swap moves the held card's own DOM node, which must not cost it the pointer.
  const calendar = rail.locator('section', { has: page.getByRole('heading', { name: 'Calendar' }) });
  await calendar.hover();
  const grip = page.getByRole('button', { name: 'Move Calendar' });
  const box = (await grip.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + 500, { steps: 25 });
  // Still held after the swap: the card keeps following the pointer.
  const before = (await calendar.boundingBox())!.y;
  await page.mouse.move(box.x + box.width / 2, box.y + 540, { steps: 4 });
  expect((await calendar.boundingBox())!.y).toBeGreaterThan(before + 30);
  await page.mouse.up();
  await expect.poll(titles).toEqual(['Tags', 'Calendar']);
  // Reordering never moves a card's node: a moved node replays every entrance animation inside it.
  expect(await rail.locator('section h3').allTextContents()).toEqual(['Calendar', 'Tags']);

  await page.reload();
  await expect.poll(titles).toEqual(['Tags', 'Calendar']);
});

test('note rail steps aside for the right panel and opens over the editor instead', async ({ page }) => {
  await page.goto('/');
  const rail = page.locator('[data-note-rail="true"]');
  const toggle = page.locator('[data-note-rail-toggle]');
  // A fresh profile opens with the right panel showing; the docked rail stays out of its way.
  await expect(page.getByRole('button', { name: 'Panels' })).toHaveAttribute('data-panel-open', 'true');
  await toggle.click();
  await expect(rail).toHaveAttribute('data-overlay', 'true');
  await page.keyboard.press('Escape');
  await expect(rail).toHaveCount(0);

  await toggle.click();
  await expect(rail).toHaveAttribute('data-overlay', 'true');
  await page.mouse.click(120, 400);
  await expect(rail).toHaveCount(0);

  // The overlay never touched the docked preference: still closed once the panel goes.
  await page.getByRole('button', { name: 'Close panel' }).click();
  await expect(rail).toHaveCount(0);
  await toggle.click();
  await expect(rail).toBeVisible();
  await expect(rail).not.toHaveAttribute('data-overlay', 'true');
  await page.getByRole('button', { name: 'Panels' }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Tasks', exact: true }).click();
  await expect(rail).toHaveCount(0);
});

test('vault import entry is labeled as migration', async ({ page }) => {
  await page.goto('/');
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await expect(page.getByRole('group', { name: 'Import Vault Folder', exact: true }).getByRole('button')).toBeVisible();
});

test('folder import fallback keeps a real directory input when the picker API is unavailable', async ({ page }) => {
  await page.addInitScript(() => { Object.defineProperty(window, 'showDirectoryPicker', { value: undefined }); });
  await page.goto('/');
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  const input = page.getByTestId('vault-folder-input');
  await expect(input).toHaveAttribute('webkitdirectory', '');
  expect(await input.evaluate((element: HTMLInputElement) => element.webkitdirectory)).toBe(true);
});

test('vault import preserves nested folder structure', async ({ page }) => {
  const vaultSuffix = `vault-${Date.now()}`;
  await installMockDirectoryPicker(page);
  await page.goto('/');

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await expect(page.getByRole('group', { name: 'Import Vault Folder', exact: true }).getByRole('button')).toBeVisible();
  await page.evaluate((suffix) => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; dirs?: string[]; files?: Array<{ path: string; content?: string }> };
    }).__pickerSeed = {
      rootName: `Projects-${suffix}`,
      dirs: [
        `Projects-${suffix}/Noa`,
        `Projects-${suffix}/Noa/Specs`,
        `Projects-${suffix}/Noa/empty-folder`,
      ],
      files: [
        { path: `Projects-${suffix}/Noa/Specs/plan.md`, content: '# Plan\n\nVault import test.' },
        { path: `Projects-${suffix}/root-note.md`, content: '# Root Note\n\nVault import test.' },
      ],
    };
  }, vaultSuffix);
  await page.getByRole('group', { name: 'Import Vault Folder', exact: true }).getByRole('button').click();
  await page.waitForFunction(() => (window as typeof window & { __pickerInvoked?: boolean }).__pickerInvoked === true, null, { timeout: 5_000 });
  await expect(page.getByRole('button', { name: 'Confirm' })).toBeVisible();
  await page.getByRole('button', { name: 'Confirm' }).click();
  await waitForFoldersPersisted(page, [
    `Projects-${vaultSuffix}`,
    `Projects-${vaultSuffix}/Noa`,
    `Projects-${vaultSuffix}/Noa/Specs`,
    `Projects-${vaultSuffix}/Noa/empty-folder`,
  ]);

  const fileTree = page.getByTestId('sidebar-file-tree');
  await expect(fileTree.getByText(`Projects-${vaultSuffix}`, { exact: true }).first()).toBeVisible();
});

test('vault import keeps nested README notes and restores referenced image attachments', async ({ page }) => {
  const vaultSuffix = `vault-attachments-${Date.now()}`;
  await installMockDirectoryPicker(page);
  await page.goto('/');

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.evaluate((suffix) => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; dirs?: string[]; files?: Array<{ path: string; content?: string; base64?: string; type?: string }> };
    }).__pickerSeed = {
      rootName: `Vault-${suffix}`,
      dirs: [
        `Vault-${suffix}/Docs`,
        `Vault-${suffix}/assets`,
      ],
      files: [
        { path: `Vault-${suffix}/README.md`, content: '# Export Readme\n\nShould stay skipped.' },
        { path: `Vault-${suffix}/Docs/README.md`, content: '# Nested Readme\n\nnested-readme-marker' },
        { path: `Vault-${suffix}/Docs/guide.md`, content: '# Guide\n\n![[../assets/pixel.png]]' },
        {
          path: `Vault-${suffix}/assets/pixel.png`,
          base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wf5K5sAAAAASUVORK5CYII=',
          type: 'image/png',
        },
      ],
    };
  }, vaultSuffix);

  await page.getByRole('group', { name: 'Import Vault Folder', exact: true }).getByRole('button').click();
  await expect(page.getByRole('button', { name: 'Confirm' })).toBeVisible();
  await page.getByRole('button', { name: 'Confirm' }).click();

  await waitForMarkerPersisted(page, 'nested-readme-marker');
  await waitForAttachmentPersisted(page, 'pixel.png');
  await page.waitForFunction(async () => {
    const request = indexedDB.open('redaction-diary-notes-db');
    const db = await new Promise<IDBDatabase | null>((resolve) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
    if (!db) return false;

    const notes = await new Promise<any[]>((resolve) => {
      const tx = db.transaction('notes', 'readonly');
      const store = tx.objectStore('notes');
      const out: any[] = [];
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) {
          resolve(out);
          return;
        }
        out.push(cursor.value);
        cursor.continue();
      };
      cursorReq.onerror = () => resolve([]);
    });
    db.close();

    return notes.some((note) =>
      note?.title === 'guide'
      && typeof note?.content === 'string'
      && note.content.includes('![[../assets/pixel.png]]')
      && Array.isArray(note?.attachments)
      && note.attachments.some((attachment: { filename?: string; vaultPath?: string }) =>
        attachment.filename === 'pixel.png' && attachment.vaultPath === '../assets/pixel.png')
    );
  }, { timeout: 10_000 });
});

test('multi-tab content persists after closing and reopening tabs', async ({ page }) => {
  const markerA = `tab-a-${Date.now()}`;
  const markerB = `tab-b-${Date.now() + 1}`;
  await page.goto('/');

  // Create note A
  await createNewNote(page);
  await page.locator('.cm-content').last().click();
  await page.keyboard.type(`# ${markerA}`);
  await waitForMarkerPersisted(page, markerA);

  // Create note B in a new tab
  await createNewNote(page);
  await page.locator('.cm-content').last().click();
  await page.keyboard.type(`# ${markerB}`);
  await waitForMarkerPersisted(page, markerB);

  // Both note bodies should still exist in IndexedDB after reload.
  await page.reload();
  await waitForMarkerPersisted(page, markerA);
  await waitForMarkerPersisted(page, markerB);
});

test('filesystem sync control and status are visible in workspace settings', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.goto('/');
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await expect(page.getByText('Vault Folder', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: /Connect Folder|Disconnect/ })).toBeVisible();
});

test('filesystem sync status transitions from syncing to ready on retry', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.goto('/');
  await page.evaluate(() => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; dirs?: string[]; files?: Array<{ path: string; content?: string }> };
    }).__pickerSeed = {
      rootName: 'mock-vault',
      files: [{ path: 'Synced.md', content: '# Synced\n\nFrom vault.' }],
    };
  });
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Connect Folder' }).click();

  await expectVaultSyncStatus(page, 'ready');
  await page.getByRole('button', { name: 'Retry Sync' }).click();
  await expect(page.getByRole('button', { name: 'Disconnect', exact: true })).toBeDisabled();
  await expectVaultSyncStatus(page, 'ready');
});

test('filesystem sync status transitions from syncing to error on retry', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.goto('/');
  await page.evaluate(() => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; dirs?: string[]; files?: Array<{ path: string; content?: string }> };
    }).__pickerSeed = {
      rootName: 'mock-vault',
      files: [{ path: 'Synced.md', content: '# Synced\n\nFrom vault.' }],
    };
  });
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Connect Folder' }).click();

  await expectVaultSyncStatus(page, 'ready');
  await page.evaluate(() => {
    const syncMode = (window as typeof window & { __syncMode?: { failReads: boolean } }).__syncMode;
    if (syncMode) syncMode.failReads = true;
  });
  await page.getByRole('button', { name: 'Retry Sync' }).click();
  await expectVaultSyncStatus(page, 'error');
  await expect(page.getByText(/Sync error:/i)).toBeVisible();

  // The connected vault is the only workspace, so while it is read-only a new
  // note is refused instead of silently landing in the hidden Noa workspace.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'New note', exact: true }).click();
  await expect(page.getByText(/Vault is the source of truth/i)).toBeVisible();
  await expect(page.getByTestId('sidebar-file-tree').getByText('New Note', { exact: true })).toHaveCount(0);
});

test('failed vault write keeps the local edit and retry writes that edit to disk', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.goto('/');
  const marker = `recovered-${Date.now()}`;
  await page.evaluate(() => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; files?: Array<{ path: string; content: string }> };
    }).__pickerSeed = {
      rootName: 'mock-vault',
      files: [{ path: 'Synced.md', content: '# Synced\n\nOld disk content.' }],
    };
  });

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Connect Folder' }).click();
  await expectVaultSyncStatus(page, 'ready');
  await page.keyboard.press('Escape');

  await page.getByTestId('sidebar-file-tree').getByText('Synced', { exact: true }).click();
  await ensureEditMode(page);
  await expect(page.getByTitle('Manage vault attachments from the connected folder.')).toBeDisabled();
  await page.evaluate(() => {
    const syncMode = (window as typeof window & { __syncMode?: { failWrites: boolean } }).__syncMode;
    if (syncMode) syncMode.failWrites = true;
  });
  const editor = page.locator('.cm-content').last();
  await editor.click();
  await page.keyboard.press('Meta+A');
  await page.keyboard.type(`# Synced\n\n${marker}`);

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await expectVaultSyncStatus(page, 'error', { timeout: 5_000 });
  await page.getByLabel('Workspace').getByRole('button', { name: 'Disconnect', exact: true }).click();
  await expect(page.getByTestId('sidebar-file-tree').getByText('Synced', { exact: true })).toBeVisible();
  await expect(page.getByText('Disconnected from local folder. Using IndexedDB.', { exact: true })).toHaveCount(0);
  await page.evaluate(() => {
    const syncMode = (window as typeof window & { __syncMode?: { failWrites: boolean } }).__syncMode;
    if (syncMode) syncMode.failWrites = false;
  });
  await page.getByRole('button', { name: 'Retry Sync' }).click();
  await expectVaultSyncStatus(page, 'ready', { timeout: 5_000 });
  await expect.poll(() => page.evaluate((expected) => {
    const read = (window as typeof window & { __readMockVaultFile?: (path: string) => string | null }).__readMockVaultFile;
    return read?.('Synced.md')?.includes(expected) ?? false;
  }, marker)).toBe(true);

  await page.keyboard.press('Escape');
  await expect(page.locator('.cm-content').last()).toContainText(marker);
});

test('a later successful vault write does not hide an earlier failed note', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.goto('/');
  await page.evaluate(() => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; files?: Array<{ path: string; content: string }> };
    }).__pickerSeed = {
      rootName: 'mock-vault',
      files: [
        { path: 'Alpha.md', content: '# Alpha\n\nOld alpha.' },
        { path: 'Beta.md', content: '# Beta\n\nOld beta.' },
      ],
    };
  });

  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Connect Folder' }).click();
  await expectVaultSyncStatus(page, 'ready');
  await page.keyboard.press('Escape');

  await page.evaluate(() => {
    const mode = (window as typeof window & { __syncMode?: { failWriteNames: string[] } }).__syncMode;
    if (mode) mode.failWriteNames = ['Alpha.md'];
  });
  await page.getByTestId('sidebar-file-tree').getByText('Alpha', { exact: true }).click();
  await ensureEditMode(page);
  await page.locator('.cm-content').last().click();
  await page.keyboard.type('\nalpha edit');
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await expectVaultSyncStatus(page, 'error', { timeout: 5_000 });

  await page.keyboard.press('Escape');
  await page.getByTestId('sidebar-file-tree').getByText('Beta', { exact: true }).click();
  await ensureEditMode(page);
  await page.locator('.cm-content').last().click();
  await page.keyboard.type('\nbeta edit');
  await page.waitForTimeout(800);
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await expectVaultSyncStatus(page, 'error');

  await page.evaluate(() => {
    const mode = (window as typeof window & { __syncMode?: { failWriteNames: string[] } }).__syncMode;
    if (mode) mode.failWriteNames = [];
  });
  await page.getByRole('button', { name: 'Retry Sync' }).click();
  await expectVaultSyncStatus(page, 'ready', { timeout: 5_000 });
});

test('vault editor is read-only while a structural operation is pending', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.goto('/');
  await page.evaluate(() => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; files?: Array<{ path: string; content: string }> };
    }).__pickerSeed = {
      rootName: 'mock-vault',
      files: [
        { path: 'Folder/Inside.md', content: '# Inside' },
        { path: 'Root.md', content: '# Root' },
      ],
    };
  });
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Connect Folder' }).click();
  await expectVaultSyncStatus(page, 'ready');
  await page.keyboard.press('Escape');

  await page.getByTestId('sidebar-file-tree').getByText('Root', { exact: true }).click();
  await ensureEditMode(page);
  const editor = page.locator('.cm-content').last();
  await expect(editor).toHaveAttribute('contenteditable', 'true');

  await page.getByText('Folder', { exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Rename…' }).click();
  const folderName = page.locator('input[value="Folder"]');
  await folderName.fill('Renamed');
  await page.keyboard.press('Enter');

  await expect(editor).toHaveAttribute('contenteditable', 'false');
  await expect(editor).toHaveAttribute('contenteditable', 'true', { timeout: 5_000 });
});

test('disconnect removes every vault-origin cache row regardless of source provenance', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.goto('/');
  await page.evaluate(() => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; files?: Array<{ path: string; content: string }> };
    }).__pickerSeed = {
      rootName: 'mock-vault',
      files: [{
        path: 'Native.md',
        content: [
          '---',
          'id: native-vault-note',
          'createdAt: 2026-07-13T00:00:00.000Z',
          'noaSource: noa',
          '---',
          '# Native vault note',
        ].join('\n'),
      }],
    };
  });
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Connect Folder' }).click();
  await expectVaultSyncStatus(page, 'ready');
  await expect(page.getByTestId('sidebar-file-tree').getByText('Native', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Disconnect', exact: true }).click();

  await expect(page.getByTestId('sidebar-file-tree').getByText('Native', { exact: true })).toHaveCount(0);
  await expect.poll(async () => page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('redaction-diary-notes-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (!db.objectStoreNames.contains('notes')) {
      db.close();
      return false;
    }
    const exists = await new Promise<boolean>((resolve) => {
      const request = db.transaction('notes', 'readonly').objectStore('notes').get('note:native-vault-note');
      request.onsuccess = () => resolve(Boolean(request.result));
      request.onerror = () => resolve(true);
    });
    db.close();
    return exists;
  })).toBe(false);
});

test('attachment previews recycle object URLs when switching notes', async ({ page }) => {
  const statsScript = () => {
    const stats = { created: [] as string[], revoked: [] as string[] };
    const originalCreate = URL.createObjectURL.bind(URL);
    const originalRevoke = URL.revokeObjectURL.bind(URL);
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: ((blob: Blob) => {
        const url = originalCreate(blob);
        stats.created.push(url);
        return url;
      }) as typeof URL.createObjectURL,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: ((url: string) => {
        stats.revoked.push(url);
        return originalRevoke(url);
      }) as typeof URL.revokeObjectURL,
    });
    (window as typeof window & { __urlStats?: typeof stats }).__urlStats = stats;
  };

  await page.addInitScript(statsScript);
  await page.goto('/');

  await createNewNote(page);
  const attachmentInput = page.locator('input[type="file"][accept="image/*"]');
  await attachmentInput.setInputFiles({
    name: 'pixel.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wf5K5sAAAAASUVORK5CYII=',
      'base64',
    ),
  });

  await page.waitForFunction(() => {
    const stats = (window as typeof window & { __urlStats?: { created: string[] } }).__urlStats;
    return Boolean(stats && stats.created.length > 0);
  });

  const revokedBefore = await page.evaluate(() => {
    const stats = (window as typeof window & { __urlStats?: { revoked: string[] } }).__urlStats;
    return stats?.revoked.length ?? 0;
  });

  await createNewNote(page);

  await page.waitForFunction((previous) => {
    const stats = (window as typeof window & { __urlStats?: { revoked: string[] } }).__urlStats;
    return Boolean(stats && stats.revoked.length > previous);
  }, revokedBefore);
});

async function auditStoredNotes(page: import('@playwright/test').Page) {
  return page.evaluate(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('redaction-diary-notes-db');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return await new Promise<Array<{ id: string; title: string; content: string; attachments?: Array<{ id: string; filename: string }> }>>((resolve, reject) => {
        const request = db.transaction('notes').objectStore('notes').getAll();
        request.onsuccess = () => resolve(request.result.filter(note => note && typeof note.id === 'string'));
        request.onerror = () => reject(request.error);
      });
    } finally { db.close(); }

  });
}

async function auditImport(page: import('@playwright/test').Page, attachments: unknown[] = [], overwrite = false) {
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Data', exact: true }).click();
  await page.locator('input[type="file"][accept=".json"]').setInputFiles({
    name: 'audit-backup.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ workspaceName: 'Replacement', folders: [], notes: [{
      id: 'audit-import', title: 'Imported audit', content: 'Restored body ![[second.png]]',
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      folder: '', tags: [], links: [], attachments,
    }] })),
  });
  if (overwrite) await page.getByRole('radio', { name: /Overwrite/i }).check();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
}

test('audit: empty workspace removes old notes, tabs and persisted state', async ({ page }) => {
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').fill('- [ ] old workspace task');
  await waitForMarkerPersisted(page, 'old workspace task');
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(page.getByText(/Workspace switched/)).toBeVisible();
  expect(await auditStoredNotes(page)).toEqual([]);
  await page.getByRole('button', { name: 'Close settings' }).click();
  await expect(page.getByRole('button', { name: /Close .* tab/ })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => ({
    recent: JSON.parse(localStorage.getItem('redaction-diary-recent-notes') ?? '[]'),
    tabs: JSON.parse(localStorage.getItem('redaction-diary-open-tabs') ?? '[]'),
    active: localStorage.getItem('redaction-last-active-note-id'),
  }))).toEqual({ recent: [], tabs: [], active: null });

  await page.reload();
  expect(await auditStoredNotes(page)).toEqual([]);
});

test('audit: batch attachment upload retains every file across reload', async ({ page }) => {
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').fill('attachment batch body');
  await page.locator('input[type="file"][accept="image/*"]').setInputFiles(['first.png', 'second.png'].map(name => ({
    name, mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'),
  })));
  await expect(page.getByRole('button', { name: 'first.png', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'second.png', exact: true })).toBeVisible();
  await waitForAttachmentPersisted(page, 'first.png');
  await waitForAttachmentPersisted(page, 'second.png');
  await expect.poll(async () => (await auditStoredNotes(page)).find(n => n.content.includes('attachment batch body'))?.attachments?.length).toBe(2);
  await page.reload();
  const storedBatch = await auditStoredNotes(page);
  const note = storedBatch.find(n => n.content.includes('attachment batch body'));
  expect(note?.attachments?.map(a => a.filename)).toEqual(['first.png', 'second.png']);
});

test('audit: attachment import failure rejects and rolls back the whole batch', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'New note', exact: true }).click();
  await expect.poll(async () => (await auditStoredNotes(page)).some(note => note.title === 'New Note')).toBe(true);
  const previous = await auditStoredNotes(page);
  await page.evaluate(async () => {
    const original = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function(value, key) {
      if (this.name === 'attachments' && key === 'blob:audit-bad') {
        (window as any).__attachmentFailureReached = true;
        throw new DOMException('Injected storage full', 'QuotaExceededError');
      }
      return original.call(this, value, key!);
    };
  });
  await auditImport(page, ['audit-good', 'audit-bad'].map(id => ({ id, noteId: 'audit-import',
    filename: id === 'audit-good' ? 'first.png' : 'second.png', mimeType: 'image/png', size: 3,
    createdAt: '2026-01-01T00:00:00Z', dataBase64: 'YWJj',
  })));
  await expect.poll(() => page.evaluate(() => (window as any).__attachmentFailureReached)).toBe(true);
  await expect(page.getByText(/Imported 1 notes/)).toHaveCount(0);
  await expect(page.getByText(/Local storage is currently unavailable/i)).toBeVisible();
  expect(await auditStoredNotes(page)).toEqual(previous);
  expect(await page.evaluate(async () => {
    const modulePath = '/src/lib/storage.ts';
    return (await import(modulePath)).storage.listAttachmentBlobIds();
  })).not.toContain('audit-good');
});

test('audit: task markers stay in source but not preview or search snippets', async ({ page }) => {
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').fill('- [ ] audit milk\n\nAfter task');
  await page.locator('[data-pane="tasks"] .group', { hasText: 'audit milk' }).getByRole('button', { name: 'Complete task', exact: true }).click();
  await waitForMarkerPersisted(page, 'noa-task:');
  await ensurePreviewMode(page);
  await expect(page.locator('.prose').last()).toContainText('audit milk');
  await expect(page.locator('.prose').last()).not.toContainText('noa-task:');
  await page.getByRole('textbox', { name: 'Search notes' }).fill('audit milk');
  await expect(page.getByTestId('search-result').first()).toContainText('audit milk');
  await expect(page.getByTestId('search-result').first()).not.toContainText('noa-task:');
  await expect.poll(async () => (await auditStoredNotes(page)).find(n => n.content.includes('audit milk'))?.content).toMatch(/\[x\].*<!-- noa-task:/);
});

test('audit: external vault edits are automatically read on focus and interval', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.clock.install();
  await page.goto('/');
  await page.evaluate(() => {
    (window as any).__pickerSeed = { files: [{ path: 'External.md', content: '# External\nOriginal' }] };
    const picker = window.showDirectoryPicker!;
    window.showDirectoryPicker = async (...args) => {
      const root = await picker(...args);
      (window as any).__auditRoot = root;
      return root;
    };
  });
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace', exact: true }).click();
  await page.getByRole('button', { name: 'Connect Folder', exact: true }).click();
  await expectVaultSyncStatus(page, 'ready');
  await page.evaluate(async () => {
    const handle = await (window as any).__auditRoot.getFileHandle('External.md');
    handle.content = '# External\nChanged outside';
    window.dispatchEvent(new Event('focus'));
  });
  await expect.poll(async () => (await auditStoredNotes(page)).some(n => n.content.includes('Changed outside'))).toBe(true);
  await expect(page.getByRole('group', { name: 'Vault Folder', exact: true })).toContainText('every 60 seconds while visible');
  await page.evaluate(async () => {
    const handle = await (window as any).__auditRoot.getFileHandle('External.md');
    handle.content = '# External\nChanged on interval';
  });
  await page.clock.fastForward(60_000);
  await expect.poll(async () => (await auditStoredNotes(page)).some(n => n.content.includes('Changed on interval'))).toBe(true);

});

test('audit: JSON overwrite replaces old data while skip preserves it', async ({ page }) => {
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').fill('old workspace body');
  await waitForMarkerPersisted(page, 'old workspace body');
  await auditImport(page);
  await expect(page.getByText(/Imported 1 notes/)).toBeVisible();
  expect((await auditStoredNotes(page)).some(n => n.content.includes('old workspace body'))).toBe(true);
  await page.getByRole('button', { name: 'Close settings' }).click();
  await auditImport(page, [], true);
  await expect(page.getByText(/Imported 1 notes/)).toBeVisible();
  expect((await auditStoredNotes(page)).map(n => n.id)).toEqual(['audit-import']);
  await page.reload();
  await expect.poll(async () => (await auditStoredNotes(page)).map(n => n.id)).toEqual(['audit-import']);
});

test('audit: attachment completion preserves edits made while the write waits', async ({ page }) => {
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').fill('before upload');
  await waitForMarkerPersisted(page, 'before upload');
  // Hold the real Blob write before IndexedDB, using the module URL imported by
  // the currently served hook (Vite can append a hot-update timestamp).
  await page.evaluate(async () => {
    const source = await (await fetch('/src/hooks/useAttachments.ts')).text();
    const modulePath = source.match(/from "([^"]*\/lib\/storage\.ts[^"]*)"/)![1];
    const { storage } = await import(modulePath);
    const original = storage.saveAttachmentBlob.bind(storage);
    storage.saveAttachmentBlob = async (id: string, blob: Blob) => {
      await new Promise<void>(resolve => { (window as any).__releaseUpload = resolve; });
      await original(id, blob);
    };
  });
  await page.locator('input[type="file"][accept="image/*"]').setInputFiles({ name: 'delayed.png', mimeType: 'image/png', buffer: Buffer.from('image') });
  await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseUpload)).toBe('function');
  await page.locator('.cm-content').fill('edited during upload');
  await page.evaluate(() => (window as any).__releaseUpload());
  await waitForAttachmentPersisted(page, 'delayed.png');
  await expect(page.locator('.cm-content')).toContainText('edited during upload');
  await expect.poll(async () => (await auditStoredNotes(page)).find(n => n.attachments?.some(a => a.filename === 'delayed.png'))?.content).toContain('edited during upload');
});

test('audit: metadata failure rolls back a merge import before attachment cleanup', async ({ page }) => {
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').fill('retained before metadata failure');
  await expect.poll(async () => (await auditStoredNotes(page)).some(n => n.content.includes('retained before metadata failure'))).toBe(true);
  const before = await auditStoredNotes(page);
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put;
    let failed = false;
    IDBObjectStore.prototype.put = function(value, key) {
      if (!failed && this.name === 'folders' && key === 'all-folders') {
        failed = true;
        throw new DOMException('Injected metadata failure', 'QuotaExceededError');
      }
      return original.call(this, value, key!);
    };
  });
  await auditImport(page, [{ id: 'metadata-image', noteId: 'audit-import', filename: 'second.png',
    mimeType: 'image/png', size: 3, createdAt: '2026-01-01T00:00:00Z', dataBase64: 'YWJj' }]);
  await expect(page.getByText(/Local storage is currently unavailable/i)).toBeVisible();
  expect(await auditStoredNotes(page)).toEqual(before);
});

for (const recovery of ['reload', 'retry'] as const) {
  test(`closing audit: failed tab-switch save is recoverable by ${recovery}`, async ({ page }) => {
    await page.goto('/');
    await createNewNote(page);
    const marker = `flush-recovery-${recovery}`;
    await page.evaluate(() => {
      const win = window as any;
      win.__rejectFlush = true;
      win.__flushFailures = 0;
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function(value, key) {
        if (win.__rejectFlush && String(value?.content).includes('flush-recovery-')
          && (this.name === 'notes' || this.name === 'history')) {
          win.__flushFailures++;
          throw new DOMException('Injected storage full', 'QuotaExceededError');
        }
        return put.call(this, value, key!);
      };
    });
    await page.locator('.cm-content').fill(marker);
    // The tab, not the sidebar row: this exercises the tab-switch flush path.
    await page.locator('[data-tab-id]').filter({ hasText: 'Welcome to Noa' }).first().click();
    await expect.poll(() => page.evaluate(() => (window as any).__flushFailures)).toBeGreaterThan(0);
    await expect(page.getByText(/Failed to save note/)).toBeVisible();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('noa:rescued-import-edits') ?? '[]')))
      .toEqual(expect.arrayContaining([expect.objectContaining({ content: marker })]));
    if (recovery === 'retry') {
      await page.evaluate(() => { (window as any).__rejectFlush = false; });
      await page.keyboard.press('ControlOrMeta+s');
    } else {
      // Reload removes the injected failure; bootstrap restores the rescue copy.
      await page.reload();
    }
    await expect.poll(async () => (await auditStoredNotes(page)).some(n => n.content === marker)).toBe(true);
    await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('noa:rescued-import-edits') ?? '[]'))).toEqual([]);
    await page.reload();
    await expect.poll(async () => (await auditStoredNotes(page)).some(n => n.content === marker)).toBe(true);
  });
}

test('closing audit: code examples are excluded while real tasks still toggle', async ({ page }) => {
  await page.goto('/');
  await createNewNote(page);
  const code = '```markdown\n- [ ] same task\n```';
  await page.locator('.cm-content').fill(`${code}\n\n- [ ] same task`);
  // Scoped to this note's text: first run also seeds the Welcome checklist into the Tasks pane.
  const completeButtons = page.locator('[data-pane="tasks"] .group', { hasText: 'same task' }).getByRole('button', { name: 'Complete task', exact: true });
  await expect(completeButtons).toHaveCount(1);
  await completeButtons.click();
  await expect.poll(async () => (await auditStoredNotes(page)).find(n => n.content.startsWith(code))?.content)
    .toMatch(/```markdown\n- \[ \] same task\n```\n\n- \[x\] same task <!-- noa-task:/);
});

test.describe('keyboard flow into writing', () => {
  test('a new note takes the keyboard: its name first, then the body', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.cm-content')).toBeVisible();
    // Before, the keystrokes after Cmd+N went to <body> and were dropped.
    await page.keyboard.press('ControlOrMeta+n');
    await expect(page.locator('input:focus')).toHaveValue('New Note');
    await page.keyboard.type('Project ideas');
    await page.keyboard.press('Enter');
    await expect(page.locator('.cm-content')).toBeFocused();
    await page.keyboard.type('first line');
    await expect(page.getByRole('button', { name: 'Close Project ideas tab' })).toBeVisible();
    await expect(page.locator('.cm-content')).toContainText('first line');
  });

  test("today's daily note puts the caret on the empty task, after its space", async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.cm-content')).toBeVisible();
    await page.keyboard.press('ControlOrMeta+Shift+k');
    await expect(page.locator('.cm-content')).toBeFocused();
    await page.keyboard.type('write review');
    await expect(page.locator('.cm-content')).toContainText('- [ ] write review');
  });

  test('the command palette runs the row the arrow keys pick', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.cm-content')).toBeVisible();
    await page.keyboard.press('ControlOrMeta+k');
    await expect(page.getByRole('combobox')).toBeFocused();
    const selected = page.locator('[role="option"][aria-selected="true"]');
    // Rows also carry their shortcut, so match the label only.
    await expect(selected).toHaveText(/^New note/);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await expect(selected).toHaveText('Open settings');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    await page.keyboard.press('ArrowUp');
    // Wraps from the top to the last row.
    await expect(selected).toHaveId(/^command-palette-option-note-/);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
  });
});

test('phone width gives the editor the screen and keeps the right panel an overlay', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const editor = page.locator('.cm-editor').first();
  await expect(editor).toBeVisible();
  // Before, the in-flow right panel squeezed the editor to 78px wide.
  await expect(page.locator('.noa-top-scroll-fade')).toHaveCount(0);
  expect((await editor.boundingBox())!.width).toBeGreaterThan(300);
  await expect(page.getByRole('button', { name: 'Switch to Reading view' })).toBeVisible();

  await page.getByRole('button', { name: 'Toggle right panel' }).click();
  await expect(page.getByRole('button', { name: 'Tasks', exact: true })).toBeVisible();
  expect((await editor.boundingBox())!.width).toBeGreaterThan(300);
});

test('preview draws exactly one checkbox per task, empty or loose', async ({ page }) => {
  await page.goto('/');
  await createNewNote(page);
  await page.locator('.cm-content').first().click();
  await page.keyboard.insertText('- [ ]\n- [x]\n\n- [ ] loose\n\n- [x] loose done\n\n- [link]');
  await ensurePreviewMode(page);
  const preview = page.locator('.prose').last();
  const tasks = preview.locator('li.task-list-item');
  await expect(tasks).toHaveCount(4);
  // The custom renderer draws the box; a native <input> left behind is a
  // second box, and the only place a loose item's checked state lived.
  await expect(preview.locator('li.task-list-item input')).toHaveCount(0);
  await expect(preview.getByText('[link]', { exact: true })).toBeVisible();
});

async function importBackup(page: import('@playwright/test').Page, folders: unknown[], notes: Array<Record<string, unknown>>) {
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Data', exact: true }).click();
  await page.locator('input[type="file"][accept=".json"]').setInputFiles({
    name: 'backup.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ workspaceName: 'Imported', folders, notes: notes.map(note => ({
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', folder: '', tags: [], links: [], ...note,
    })) })),
  });
  await page.getByRole('radio', { name: /Overwrite/i }).check();
  await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  await expect(page.getByText(/^Imported \d+ notes/)).toBeVisible();
  await page.getByRole('button', { name: 'Close settings' }).click();
}

test('phone: creating a note from the sidebar closes it, so the focused name field is visible', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.getByRole('button', { name: 'Toggle sidebar' }).click();
  await page.getByRole('button', { name: 'New note', exact: true }).click();
  const nameField = page.locator('input:focus');
  await expect(nameField).toHaveValue('New Note');
  await expect(page.locator('[data-sidebar-container]')).toHaveAttribute('inert', '');
  // Hit-test the field once the slide-out settles: before, it was focused but
  // under the sidebar overlay.
  await expect.poll(() => nameField.evaluate((input) => {
    const rect = input.getBoundingClientRect();
    return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === input;
  })).toBe(true);
});

test('command palette survives a note id containing a quote', async ({ page }) => {
  await page.goto('/');
  await importBackup(page, [], [{ id: 'quote"id', title: 'Quoted id note', content: 'body' }]);
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('combobox')).toBeFocused();
  // Selecting the row scrolls it into view by its element id, which embeds
  // the note id; a selector built from it threw and unmounted the app.
  await page.keyboard.type('Quoted');
  await expect(page.locator('[role="option"][aria-selected="true"]')).toHaveText('Quoted id note');
  await page.keyboard.press('Enter');
  await expect(page.locator('.cm-noa-inline-title')).toHaveText('Quoted id note');
});

test("opening today's existing daily note focuses it without editing it", async ({ page }) => {
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  // An older template's empty task, saved with no space after `]`.
  const content = "## Today's Focus\n- [ ]\n\n## Notes\n";
  await page.goto('/');
  await importBackup(page, [{ id: 'daily', name: 'Daily Notes' }], [
    { id: 'other', title: 'Other note', content: 'other' },
    { id: 'today', title: today, content, folder: 'daily', tags: ['daily'] },
  ]);
  await page.keyboard.press('ControlOrMeta+Shift+k');
  await expect(page.locator('.cm-noa-inline-title')).toHaveText(today);
  await expect(page.locator('.cm-content')).toBeFocused();
  // Past the 500ms save debounce: nothing may have been written.
  await page.waitForTimeout(900);
  const stored = (await auditStoredNotes(page)).find(note => note.id === 'today') as { content: string; updatedAt?: string } | undefined;
  expect(stored?.content).toBe(content);
  expect(stored?.updatedAt).toBe('2026-01-01T00:00:00Z');
});

test('sidebar context menu duplicates a note and copies its wiki link', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  await page.getByRole('button', { name: 'New note', exact: true }).click();
  await expect(page.locator('input:focus')).toHaveValue('New Note');
  await page.keyboard.press('Escape');

  const tree = page.getByTestId('sidebar-file-tree');
  const row = tree.locator('[aria-haspopup="menu"]', { hasText: /^New Note$/ });
  await expect(row).toBeVisible();
  await row.focus();
  await page.keyboard.press('ContextMenu');
  await page.getByRole('menuitem', { name: 'Copy link' }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('[[New Note]]');

  await row.focus();
  await page.keyboard.press('ContextMenu');
  await page.getByRole('menuitem', { name: 'Duplicate' }).click();
  await expect(tree.getByText('New Note copy', { exact: true })).toBeVisible();
});

test('a note created inside a vault folder is written to that folder on disk', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.goto('/');
  await page.evaluate(() => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; files?: Array<{ path: string; content: string }> };
    }).__pickerSeed = {
      rootName: 'mock-vault',
      files: [{ path: 'Folder/Existing.md', content: '# Existing' }],
    };
  });
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Connect Folder' }).click();
  await expectVaultSyncStatus(page, 'ready');
  await page.keyboard.press('Escape');

  const folderRow = page.getByTestId('sidebar-file-tree').locator('[aria-haspopup="menu"]', { hasText: /^Folder$/ });
  await folderRow.focus();
  await page.keyboard.press('ContextMenu');
  await page.getByRole('menuitem', { name: 'New note' }).click();
  // A new note moves focus to its title field; let that land before the next row interaction.
  await expect(page.locator('input:focus')).toBeVisible();
  await page.keyboard.press('Escape');

  await expect.poll(() => page.evaluate(() => {
    const read = (window as typeof window & { __readMockVaultFile?: (path: string) => string | null }).__readMockVaultFile;
    return read?.('Folder/New Note.md') !== null && read?.('Folder/New Note.md') !== undefined;
  })).toBe(true);

  // A second note with the same default title must get its own file, not a
  // false "changed outside Noa" conflict against the first one.
  await folderRow.focus();
  await page.keyboard.press('ContextMenu');
  await page.getByRole('menuitem', { name: 'New note' }).click();
  // A new note moves focus to its title field; let that land before the next row interaction.
  await expect(page.locator('input:focus')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByText('Folder sync failed')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => {
    const read = (window as typeof window & { __readMockVaultFile?: (path: string) => string | null }).__readMockVaultFile;
    return ['Folder/Existing.md', 'Folder/New Note.md', 'Folder/New Note 1.md'].every((path) => read?.(path) != null);
  })).toBe(true);

  await folderRow.focus();
  await page.keyboard.press('ContextMenu');
  await page.getByRole('menuitem', { name: 'New folder' }).click();
  // A new folder opens straight into its rename field.
  await expect(page.getByTestId('sidebar-file-tree').locator('input:focus')).toHaveValue('New Folder');
  await expect(page.getByText('Folder sync failed')).toHaveCount(0);
});

test('right-clicking blank sidebar space offers New note and New folder', async ({ page }) => {
  await page.goto('/');
  const scroller = page.locator('.noa-sidebar-scroll');
  const box = await scroller.boundingBox();
  await scroller.click({ button: 'right', position: { x: 20, y: (box?.height ?? 300) - 10 } });
  await expect(page.getByRole('menuitem', { name: 'New folder' })).toBeVisible();
  await page.getByRole('menuitem', { name: 'New folder' }).click();
  // A new folder opens straight into its rename field.
  await expect(page.getByTestId('sidebar-file-tree').locator('input:focus')).toHaveValue('New Folder');
});

test('blank-space create lands in the vault root once a vault is connected', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.goto('/');
  await page.evaluate(() => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; files?: Array<{ path: string; content: string }> };
    }).__pickerSeed = {
      rootName: 'mock-vault',
      files: [{ path: 'Existing.md', content: '# Existing' }],
    };
  });
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Connect Folder' }).click();
  await expectVaultSyncStatus(page, 'ready');
  await page.keyboard.press('Escape');

  const scroller = page.locator('.noa-sidebar-scroll');
  const box = await scroller.boundingBox();
  await scroller.click({ button: 'right', position: { x: 20, y: (box?.height ?? 300) - 10 } });
  await page.getByRole('menuitem', { name: 'New note' }).click();

  await expect.poll(() => page.evaluate(() => {
    const read = (window as typeof window & { __readMockVaultFile?: (path: string) => string | null }).__readMockVaultFile;
    return read?.('New Note.md') != null;
  })).toBe(true);
  await expect(page.getByText('Folder sync failed')).toHaveCount(0);
});

test('connecting a vault makes it the only workspace and disconnecting restores Noa', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.goto('/');
  const tree = page.getByTestId('sidebar-file-tree');
  await page.getByRole('button', { name: 'New note', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(tree.getByText('New Note', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Close New Note tab' })).toBeVisible();
  const openTabCount = () => page.evaluate(() => {
    try { return (JSON.parse(localStorage.getItem('redaction-diary-open-tabs') ?? '[]') as string[]).length; } catch { return -1; }
  });
  await expect.poll(openTabCount).toBeGreaterThan(0);
  const tabCountBefore = await openTabCount();

  await page.evaluate(() => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; files?: Array<{ path: string; content: string }> };
    }).__pickerSeed = { rootName: 'mock-vault', files: [{ path: 'Only.md', content: '# Only' }] };
  });
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Connect Folder' }).click();
  await expectVaultSyncStatus(page, 'ready');

  // The Noa note is stored but hidden while the vault is the workspace.
  await expect(tree.getByText('Only', { exact: true })).toBeVisible();
  await expect(tree.getByText('New Note', { exact: true })).toHaveCount(0);
  // Hidden, not closed: the persisted tab list must not be pruned by connecting.
  await expect.poll(openTabCount).toBe(tabCountBefore);

  await page.getByLabel('Workspace').getByRole('button', { name: 'Disconnect', exact: true }).click();
  await page.keyboard.press('Escape');
  await tree.getByText('Getting Started', { exact: true }).click();
  await expect(tree.getByText('New Note', { exact: true })).toBeVisible();
  await expect(tree.getByText('Only', { exact: true })).toHaveCount(0);
  await expect.poll(openTabCount).toBe(tabCountBefore);
});

test('typing --- at the top of a note opens Properties', async ({ page }) => {
  const marker = `props-${Date.now()}`;
  await page.goto('/');
  await createNewNote(page);
  const editor = page.locator('.cm-content').last();
  await editor.click();
  await page.keyboard.type('---');
  await expect(page.getByPlaceholder('Property name')).toBeFocused();
  await page.keyboard.type('status');
  await page.keyboard.press('Enter');
  await editor.click();
  await page.keyboard.type(marker);
  await expect.poll(async () => (await auditStoredNotes(page)).find(note => note.content.includes(marker))?.content)
    .toMatch(new RegExp(`^---\\nstatus:.*\\n---\\n${marker}$`));
});

test('abandoning the first property leaves no frontmatter and no dashes', async ({ page }) => {
  const marker = `noprops-${Date.now()}`;
  await page.goto('/');
  await createNewNote(page);
  const editor = page.locator('.cm-content').last();
  await editor.click();
  await page.keyboard.type('---');
  await expect(page.getByPlaceholder('Property name')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.getByPlaceholder('Property name')).toHaveCount(0);
  await editor.click();
  await page.keyboard.type(marker);
  await expect.poll(async () => (await auditStoredNotes(page)).some(note => note.content === marker)).toBe(true);
});

test('--- opens Properties in a vault note and writes plain frontmatter', async ({ page }) => {
  await installMockDirectoryPicker(page);
  await page.goto('/');
  await page.evaluate(() => {
    (window as typeof window & {
      __pickerSeed?: { rootName?: string; files?: Array<{ path: string; content: string }> };
    }).__pickerSeed = { rootName: 'mock-vault', files: [{ path: 'Existing.md', content: '---\ncourse: x\n---\n# Existing' }] };
  });
  await page.getByTitle('Settings').click();
  await page.getByRole('tab', { name: 'Workspace' }).click();
  await page.getByRole('button', { name: 'Connect Folder' }).click();
  await expectVaultSyncStatus(page, 'ready');
  await page.keyboard.press('Escape');

  await page.evaluate(() => {
    (window as unknown as { __syncMode: { nextWriteDelayMs: number } }).__syncMode.nextWriteDelayMs = 2500;
  });
  await page.getByRole('button', { name: 'New note', exact: true }).click();
  await expect(page.locator('input:focus')).toHaveValue('New Note');
  await page.keyboard.press('Escape');
  const editor = page.locator('.cm-content').last();
  await editor.click();
  await page.keyboard.type('---', { delay: 80 });
  // Long enough for a focus fight between panes to have closed the input.
  await page.waitForTimeout(500);
  const keyInput = page.getByPlaceholder('Property name');
  await expect(keyInput).toBeFocused();
  await expect(page.getByRole('option').first()).toHaveText('aliases');
  await page.keyboard.type('status', { delay: 30 });
  await page.keyboard.press('Enter');
  await expect(page.locator('.cm-editor .noa-properties input[placeholder="Empty"]')).toBeFocused();
  await page.keyboard.type('draft');
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() =>
    (window as typeof window & { __readMockVaultFile?: (path: string) => string | null }).__readMockVaultFile?.('New Note.md'),
  )).toBe('---\nstatus: draft\n---\n');
});

test('property name: Enter takes the highlighted suggestion, Shift+Enter the typed text', async ({ page }) => {
  await page.goto('/');
  await importBackup(page, [], [{ id: 'board', title: 'Board', content: '---\nmoodboard: x\n---\nbody' }]);
  await createNewNote(page);
  const editor = page.locator('.cm-content').last();
  await editor.click();
  await page.keyboard.type('---');
  await expect(page.getByPlaceholder('Property name')).toBeFocused();
  await page.keyboard.type('mood');
  await expect(page.getByRole('option').first()).toHaveText('moodboard');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('calm');
  await page.keyboard.press('Enter');

  await editor.click();
  await page.keyboard.press('ControlOrMeta+;');
  await expect(page.getByPlaceholder('Property name')).toBeFocused();
  await page.keyboard.type('mood');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await auditStoredNotes(page)).find(note => note.content.includes('mood: calm'))?.content)
    .toMatch(/^---\nmood: calm\nmoodboard:.*\n---\n/);

  // Keys are case-insensitive: MOOD is the existing mood, not a second property.
  await editor.click();
  await page.keyboard.press('ControlOrMeta+;');
  await expect(page.getByPlaceholder('Property name')).toBeFocused();
  await page.keyboard.type('MOOD');
  await page.keyboard.press('Shift+Enter');
  await page.waitForTimeout(700);
  expect((await auditStoredNotes(page)).find(note => note.content.includes('mood: calm'))?.content).not.toMatch(/MOOD/);
});
