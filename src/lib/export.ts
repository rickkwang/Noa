import { Folder, Note } from '../types';
import { blobToBase64, type ImportedNote } from './attachmentUtils';
import { splitFrontmatter } from './frontmatter';
import { storage } from './storage';
import { selectNoaOwnedWorkspace } from './workspaceOwnership';

interface BackupPayload {
  version: 2;
  notes: ImportedNote[];
  folders: Folder[];
  workspaceName: string;
}

export function cloneNotesForBackup(notes: Note[]): ImportedNote[] {
  return notes.map((note) => ({
    ...note,
    attachments: note.attachments?.map((attachment) => ({ ...attachment })),
  }));
}

async function hydrateAttachmentPayloads(notes: ImportedNote[]): Promise<ImportedNote[]> {
  return Promise.all(
    notes.map(async (note) => {
      if (!note.attachments?.length) return note;
      const attachments = await Promise.all(
        note.attachments.map(async (attachment) => {
          const blob = await storage.getAttachmentBlob(attachment.id);
          if (!blob) throw new Error(`Could not read attachment "${attachment.filename}" in note "${note.title}". Remove it from the note's attachments or re-add the file. Backup was not created.`);
          const dataBase64 = await blobToBase64(blob);
          return { ...attachment, dataBase64 };
        }),
      );
      return {
        ...note,
        attachments,
      };
    }),
  );
}

/**
 * Build a complete backup payload with all attachment blobs hydrated as base64.
 * Shared between manual JSON export and automatic backup so the two paths
 * cannot diverge in format or content.
 */
export async function buildBackupPayload(
  notes: Note[],
  folders: Folder[],
  workspaceName: string,
): Promise<BackupPayload> {
  const ownedWorkspace = selectNoaOwnedWorkspace(notes, folders);
  return {
    version: 2,
    notes: await hydrateAttachmentPayloads(cloneNotesForBackup(ownedWorkspace.notes)),
    folders: ownedWorkspace.folders,
    workspaceName,
  };
}

/**
 * Write a snapshot JSON file into an already-authorized directory handle.
 * Caller is responsible for permission checks; this function only writes.
 */
export async function writeSnapshotToDirectory(
  dirHandle: FileSystemDirectoryHandle,
  filename: string,
  payload: BackupPayload,
): Promise<void> {
  const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    await writable.write(JSON.stringify(payload, null, 2));
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}


function downloadFile(content: string, filename: string, type: string) {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeHref(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('mailto:') ||
    trimmed.startsWith('#')
  ) {
    return escapeHtml(trimmed);
  }
  return '#';
}

// Safe-by-default markdown to HTML transformer.
// It intentionally supports a minimal subset and escapes all raw HTML.
export function mdToHtml(md: string): string {
  const escaped = escapeHtml(md);
  const lines = escaped.split('\n');
  const out: string[] = [];
  let inList = false;

  const closeList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  const inline = (text: string) =>
    text
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.+?)\*/g, '<em>$1</em>')
      .replace(/`(.+?)`/g, '<code>$1</code>')
      .replace(/\[(.+?)\]\((.+?)\)/g, (_m, label, href) => `<a href="${safeHref(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`);

  lines.forEach((line) => {
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      return;
    }

    const taskChecked = line.match(/^- \[x\]\s+(.+)$/i);
    const taskUnchecked = line.match(/^- \[ \]\s+(.+)$/);
    const bullet = line.match(/^- (.+)$/);
    if (taskChecked || taskUnchecked || bullet) {
      if (!inList) {
        out.push('<ul>');
        inList = true;
      }
      const content = taskChecked?.[1] ?? taskUnchecked?.[1] ?? bullet?.[1] ?? '';
      const prefix = taskChecked ? '☑ ' : taskUnchecked ? '☐ ' : '';
      out.push(`<li>${prefix}${inline(content)}</li>`);
      return;
    }

    closeList();
    if (!line.trim()) {
      // A run of blank lines is one break; an empty <p> has no height, so this only keeps the markup flat.
      if (out[out.length - 1] !== '<p></p>') out.push('<p></p>');
      return;
    }
    out.push(`<p>${inline(line)}</p>`);
  });

  closeList();
  return out.join('\n');
}

export function noteToMarkdown(note: Note): string {
  // Match the Properties editor: a complete block in the body owns the metadata.
  if (note.rawFrontmatter === undefined || splitFrontmatter(note.content).eol) return note.content;
  const eol = note.frontmatterEol ?? (note.rawFrontmatter.includes('\r\n') ? '\r\n' : '\n');
  return `---${eol}${note.rawFrontmatter}${eol}---${eol}${note.content}`;
}

export function exportNoteAsMd(note: Note): void {
  downloadFile(noteToMarkdown(note), `${note.title || 'untitled'}.md`, 'text/markdown');
}

// A standalone page for one note, shared by single-note and ZIP export. Heading sizes, weight and spacing mirror
// `.prose h1…h6` in index.css; without them the browser's defaults draw h5/h6 smaller than body text.
export function noteToHtmlDocument(note: Note): string {
  const title = note.title || 'Untitled';
  const safeTitle = escapeHtml(title);
  // A body that opens with `# <title>` repeats the page's own <h1>; that line is dropped so the title stays on top.
  const lines = note.content.split('\n');
  const firstIndex = lines.findIndex((line) => line.trim() !== '');
  const opensWithTitle = firstIndex !== -1 && lines[firstIndex].match(/^#\s+(.*?)(?:\s+#+)?\s*$/)?.[1] === title.trim();
  const body = opensWithTitle ? lines.slice(firstIndex + 1).join('\n') : note.content;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, "PingFang SC", "Microsoft YaHei", "Helvetica Neue", Arial, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; color: #2D2D2B; background: #FCFCFB; line-height: 1.7; }
    h1,h2,h3,h4,h5,h6 { margin-block: 1rem; }
    /* mdToHtml writes a run of blank lines as one empty <p>; only real body text earns the section break. */
    :is(p:not(:empty),ul) + :is(h1,h2,h3,h4,h5,h6),
    :is(p:not(:empty),ul) + p:empty + :is(h1,h2,h3,h4,h5,h6) { margin-top: 2.5rem; }
    h1 { font-size: 1.618em; line-height: 1.2; font-weight: 700; }
    h2 { font-size: 1.462em; line-height: 1.2; font-weight: 680; }
    h3 { font-size: 1.318em; line-height: 1.3; font-weight: 660; }
    h4 { font-size: 1.188em; line-height: 1.4; font-weight: 640; }
    h5 { font-size: 1.076em; line-height: 1.5; font-weight: 620; }
    h6 { font-size: 1em; line-height: 1.5; font-weight: 600; }
    pre { background: #EFEAE3; padding: 12px; border: 1px solid #2D2D2B; overflow-x: auto; }
    code { background: #EFEAE3; padding: 0 4px; font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace; color: #CC7D5E; }
    a { color: #CC7D5E; }
    li { margin: 4px 0; }
  </style>
</head>
<body>
  <h1>${safeTitle}</h1>
  <p><small>Updated: ${new Date(note.updatedAt).toLocaleString()}</small></p>
  <hr />
  ${mdToHtml(body)}
</body>
</html>`;
}

export function exportNoteAsHtml(note: Note): void {
  downloadFile(noteToHtmlDocument(note), `${note.title || 'untitled'}.html`, 'text/html');
}
