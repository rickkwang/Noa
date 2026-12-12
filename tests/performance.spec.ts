import { expect, test } from './fixtures';

const openDatabase = async (page: import('@playwright/test').Page, name: string) => {
  await page.evaluate(async (dbName) => {
    const request = indexedDB.open(dbName);
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    (window as unknown as { __perfDbs?: IDBDatabase[] }).__perfDbs ??= [];
    (window as unknown as { __perfDbs: IDBDatabase[] }).__perfDbs.push(db);
  }, name);
};

test('content typing latency with active search', async ({ page }, testInfo) => {
  const noteCount = Number(process.env.NOA_PERF_NOTES ?? 1_000);
  await page.goto('/');
  await expect(page.locator('.cm-content')).toBeVisible();
  await openDatabase(page, 'redaction-diary-notes-db');
  await openDatabase(page, 'redaction-diary-folders-db');

  await page.evaluate((count) => {
    const dbs = (window as unknown as { __perfDbs: IDBDatabase[] }).__perfDbs;
    const [notesDb, foldersDb] = dbs;
    const notesTx = notesDb.transaction('notes', 'readwrite');
    const store = notesTx.objectStore('notes');
    store.clear();
    for (let index = 0; index < count; index += 1) {
      store.put({
        id: `note-${index}`,
        title: `Note ${index}`,
        content: `A repeatable body with needle ${index}.\n`.repeat(20),
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        folder: '',
        tags: [`tag-${index % 20}`],
        links: [`Note ${(index + 1) % count}`],
        linkRefs: [`note-${(index + 1) % count}`],
        source: 'noa',
      }, `note:note-${index}`);
    }
    const foldersTx = foldersDb.transaction('folders', 'readwrite');
    foldersTx.objectStore('folders').put([], 'all-folders');
    return Promise.all([
      new Promise<void>((resolve, reject) => {
        notesTx.oncomplete = () => resolve();
        notesTx.onerror = () => reject(notesTx.error);
      }),
      new Promise<void>((resolve, reject) => {
        foldersTx.oncomplete = () => resolve();
        foldersTx.onerror = () => reject(foldersTx.error);
      }),
    ]);
  }, noteCount);

  await page.reload();
  await page.getByText('Note 0', { exact: true }).first().click();
  await expect(page.locator('.cm-content')).toBeVisible();
  const search = page.locator('input[placeholder*="Search" i]').first();
  await search.fill('needle');
  const editor = page.locator('.cm-content');
  await editor.click();
  await page.keyboard.press('ControlOrMeta+End');

  await page.evaluate(() => {
    const perf = window as unknown as { __typingSamples: number[]; __longTasks: number[] };
    perf.__typingSamples = [];
    perf.__longTasks = [];
    document.addEventListener('keydown', (event) => {
      if (event.key.length !== 1) return;
      const started = performance.now();
      requestAnimationFrame(() => requestAnimationFrame(() => {
        perf.__typingSamples.push(performance.now() - started);
      }));
    });
    new PerformanceObserver((list) => {
      perf.__longTasks.push(...list.getEntries().map((entry) => entry.duration));
    }).observe({ type: 'longtask' });
  });

  for (let run = 0; run < 5; run += 1) {
    await page.keyboard.type(' typing-benchmark', { delay: 0 });
    await page.waitForTimeout(100);
  }
  await expect.poll(() => page.evaluate(() => (window as unknown as { __typingSamples: number[] }).__typingSamples.length)).toBe(85);

  const result = await page.evaluate(() => {
    const perf = window as unknown as { __typingSamples: number[]; __longTasks: number[] };
    const samples = [...perf.__typingSamples].sort((a, b) => a - b);
    const percentile = (fraction: number) => samples[Math.min(samples.length - 1, Math.floor(samples.length * fraction))];
    return {
      samples: samples.length,
      p50: percentile(0.5),
      p95: percentile(0.95),
      max: samples[samples.length - 1],
      longTasks: perf.__longTasks,
      userAgent: navigator.userAgent,
    };
  });
  await testInfo.attach('typing-performance', { body: JSON.stringify({ noteCount, ...result }, null, 2), contentType: 'application/json' });
  console.log('Typing performance', JSON.stringify({ noteCount, ...result }));
});
