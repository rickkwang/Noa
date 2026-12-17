import { Folder, Note } from '../types';
import { splitFrontmatter } from './frontmatter';
import { parseProperties, tagsFromProperties } from './frontmatterProperties';

// Keep line boundaries while removing text that is inactive in the preview.
const stripCodeSpans = (content: string): string => {
  // Runs on every keystroke, and most notes have neither comments nor code.
  if (!['`', '~~~', '%%', '<!--'].some((marker) => content.includes(marker))) return content;
  const blank = (value: string) => value.replace(/[^\r\n]/g, ' ');
  return content
    .replace(/%%[\s\S]*?%%|<!--[\s\S]*?-->/g, blank)
    .replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|``[^`]*``|`[^`\n]*`/g, blank);
};

// Tolerantly decode percent-escapes (Obsidian URL-encodes markdown link
// targets, e.g. %20 for spaces). Runs of valid %XX sequences decode together
// so multi-byte UTF-8 works; malformed escapes (a literal "%泄") are left as-is.
export const decodeLinkPath = (raw: string): string =>
  raw.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    try { return decodeURIComponent(seq); } catch { return seq; }
  });

const HREF_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

/**
 * Extract the note target from a markdown link destination — Obsidian treats
 * `[text](path/Note.md)` as an internal link. Returns the decoded target
 * (anchor stripped, `.md` kept) or null when the destination is external
 * (has a scheme), an in-page anchor, or not a `.md` file.
 */
export const parseMarkdownLinkTarget = (rawHref: string): string | null => {
  let href = rawHref.trim();
  if (href.startsWith('<') && href.endsWith('>')) href = href.slice(1, -1).trim();
  if (!href || href.startsWith('#') || HREF_SCHEME_RE.test(href)) return null;
  const withoutAnchor = href.split('#')[0];
  const decoded = decodeLinkPath(withoutAnchor).trim();
  if (!/\.md$/i.test(decoded)) return null;
  return decoded;
};

export const extractLinks = (content: string): string[] => {
  if (!content.includes('[')) return [];
  const sanitized = stripCodeSpans(content);
  const targets = new Set<string>();

  Array.from(sanitized.matchAll(/\[\[(.*?)\]\]/g)).forEach((m) => {
    const raw = m[1];
    // Strip alias: [[Note|display]] → "Note". Inside Markdown tables Obsidian
    // escapes the pipe ([[Note\|display]]) — drop the trailing backslash too.
    const pipeIdx = raw.indexOf('|');
    const withoutAlias = (pipeIdx >= 0 ? raw.slice(0, pipeIdx) : raw).replace(/\\+$/, '');
    // Strip heading/block anchor: [[Note#Heading]] / [[Note#^block]] → "Note"
    const hashIdx = withoutAlias.indexOf('#');
    const target = (hashIdx >= 0 ? withoutAlias.slice(0, hashIdx) : withoutAlias).trim();
    if (target) targets.add(target);
  });

  // Markdown-style internal links: [text](Note.md), [text](./folder/Note.md).
  // The wikilink pass above can't match these (no ]( inside [[...]]).
  Array.from(sanitized.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)).forEach((m) => {
    let dest = m[1].trim();
    // Optional "title" suffix: [text](Note.md "tooltip"). Encoded targets
    // contain no spaces; <>-wrapped targets may.
    if (!dest.startsWith('<')) dest = dest.split(/\s/)[0];
    const target = parseMarkdownLinkTarget(dest);
    if (target) targets.add(target);
  });

  // Reference links need a `[label]: target` definition somewhere in the note.
  if (!sanitized.includes(']:')) return Array.from(targets);
  const definitions = new Map<string, string | null>();
  const referenceSource = sanitized.replace(/^ {0,3}(?:>[ \t]?)+/gm, '').replace(
    /^ {0,3}(?:[-+*][ \t]+|\d+[.)][ \t]+)?\[([^\]\n]+)\]:[ \t]*(?:\r?\n[ \t]*)?(<[^>\n]+>|[^\s]+)/gm,
    (definition, label: string, destination: string) => {
      const key = label.trim().replace(/\s+/g, ' ').toLowerCase();
      if (!definitions.has(key)) definitions.set(key, parseMarkdownLinkTarget(destination));
      return definition.replace(/[^\r\n]/g, ' ');
    },
  );
  for (const match of referenceSource.matchAll(/(?<!\[)\[([^\][\n]+)\](?:\[([^\]\n]*)\])?(?!\[|\()/g)) {
    const label = (match[2] || match[1]).trim().replace(/\s+/g, ' ').toLowerCase();
    const target = definitions.get(label);
    if (target) targets.add(target);
  }

  return Array.from(targets);
};

export const linksFromProperties = (block: string): string[] => {
  const targets = new Set<string>();
  for (const property of parseProperties(block)) {
    const values = Array.isArray(property.value) ? property.value : [property.value];
    for (const value of values) for (const target of extractLinks(value)) targets.add(target);
  }
  return [...targets];
};

export const rewriteWikiLinkTarget = (target: string, oldTitle: string, newTitle: string): string => {
  const slashIndex = target.lastIndexOf('/');
  const basename = target.slice(slashIndex + 1);
  if (normalizeLinkKey(basename) !== normalizeLinkKey(oldTitle)) return target;
  const extension = basename.toLowerCase().endsWith('.md') && !oldTitle.toLowerCase().endsWith('.md')
    ? basename.slice(-3)
    : '';
  return `${target.slice(0, slashIndex + 1)}${newTitle}${extension}`;
};

export const rewriteWikiLinkTitle = (
  content: string,
  oldTitle: string,
  newTitle: string,
  shouldRewrite: (target: string) => boolean = () => true,
): string => {
  let output = '';
  let last = 0;
  for (const match of stripCodeSpans(content).matchAll(/\[\[([^\]]+?)\]\]/g)) {
    const raw = match[1];
    const pipeIndex = raw.indexOf('|');
    const hashIndex = raw.indexOf('#');
    const targetEnd = Math.min(...[pipeIndex, hashIndex].filter((index) => index >= 0), raw.length);
    const target = raw.slice(0, targetEnd).trim().replace(/\\+$/, '').trim();
    if (!shouldRewrite(target)) continue;

    const updatedTarget = rewriteWikiLinkTarget(target, oldTitle, newTitle);
    if (updatedTarget === target) continue;
    const targetStart = raw.indexOf(target);
    const updatedRaw = `${raw.slice(0, targetStart)}${updatedTarget}${raw.slice(targetStart + target.length)}`;
    const matchStart = match.index ?? 0;
    output += `${content.slice(last, matchStart)}[[${updatedRaw}]]`;
    last = matchStart + match[0].length;
  }
  return last > 0 ? output + content.slice(last) : content;
};

/**
 * Slice the section of `content` under the heading whose text matches `heading`
 * (case-insensitive), from that heading line up to (excluding) the next heading
 * of the same or higher level. Returns null when the heading is not found.
 * Used by note embeds: ![[Note#Heading]].
 */
export const sliceHeadingSection = (content: string, heading: string): string | null => {
  const wanted = heading.trim().toLowerCase();
  // scanHeadings skips `#` lines in frontmatter and fenced code, so a shell comment can't start or cut the section.
  const headings = scanHeadings(content);
  const index = headings.findIndex((h) => h.text.trim().toLowerCase() === wanted);
  if (index === -1) return null;
  const { level, lineIndex: start } = headings[index];
  const end = headings.slice(index + 1).find((h) => h.level <= level)?.lineIndex;
  return content.split('\n').slice(start, end).join('\n');
};

// Obsidian image size: `![[img.png|300]]` or `![[img.png|300x200]]`. External
// images carry the same number in their alt text: `![250](url)`.
const IMAGE_SIZE_RE = /^\d+(?:x\d+)?$/;
export const isImageSize = (text: string): boolean => IMAGE_SIZE_RE.test(text);

export const splitImageSize = (alt: string): { alt: string; width?: number; height?: number } => {
  const match = /(?:^|\|)(\d+)(?:x(\d+))?$/.exec(alt);
  if (!match) return { alt };
  return {
    alt: alt.slice(0, match.index),
    width: Number(match[1]),
    height: match[2] ? Number(match[2]) : undefined,
  };
};

// CJK Unified Ideographs + Ext-A + Hiragana + Katakana + Hangul Syllables.
const TAG_CHAR = '\\w\\u3040-\\u309f\\u30a0-\\u30ff\\u3400-\\u4dbf\\u4e00-\\u9fff\\uac00-\\ud7af\\-';
export const TAG_REGEX = new RegExp(
  `(?:^|(?<=\\s))#([${TAG_CHAR}]+(?:\\/[${TAG_CHAR}]+)*)(?![${TAG_CHAR}#\\/])`,
  'g',
);
// Body #tags plus the frontmatter `tags` property, which the Properties UI edits.
export const extractTags = (content: string): string[] => {
  const { rawBlock, body, eol } = splitFrontmatter(content);
  const sanitized = stripCodeSpans(eol ? body : content);
  const matches = Array.from(sanitized.matchAll(TAG_REGEX));
  return Array.from(new Set([...(eol ? tagsFromProperties(rawBlock) : []), ...matches.map(m => m[1])]));
};

type InlineRefToken =
  | { kind: 'text'; text: string }
  | { kind: 'link'; text: string }
  | { kind: 'tag'; text: string };

// Splits one line of Markdown into plain text, [[wikilinks]] and #tags, for
// surfaces that show a line outside the editor (the tasks panel). A link shows
// its alias, else its target with any #anchor dropped. Matching runs on the
// code-stripped line (length-preserving, so indices map back onto the original)
// with TAG_REGEX's boundaries — exactly what extractTags/extractLinks index, so
// `#x` or `[[X]]` inside backticks stays plain text.
const INLINE_REF_REGEX = new RegExp(`\\[\\[([^\\]]+?)\\]\\]|${TAG_REGEX.source}`, 'g');
export const tokenizeInlineRefs = (line: string): InlineRefToken[] => {
  const tokens: InlineRefToken[] = [];
  let last = 0;
  for (const m of stripCodeSpans(line).matchAll(INLINE_REF_REGEX)) {
    const start = m.index ?? 0;
    if (start > last) tokens.push({ kind: 'text', text: line.slice(last, start) });
    if (m[1] !== undefined) {
      const [target, alias] = m[1].split('|');
      const [page, anchor] = target.split('#');
      tokens.push({ kind: 'link', text: (alias ?? (page || anchor || target)).trim() });
    } else {
      tokens.push({ kind: 'tag', text: `#${m[2]}` });
    }
    last = start + m[0].length;
  }
  if (last < line.length) tokens.push({ kind: 'text', text: line.slice(last) });
  return tokens;
};

// ── Obsidian-aligned link resolution ─────────────────────────────────────────
// Wikilinks resolve the way Obsidian resolves file paths: case-insensitively,
// tolerating a trailing ".md", treating [[Folder/Note]] as an exact path, and
// picking a SINGLE target for duplicate titles — root-level note first, then a
// stable (folder name, id) order. Resolution never depends on where the
// linking note lives (Obsidian is deliberately source-independent).

const lowerKey = (value: string): string => value.trim().toLowerCase();

// Dedup key for link targets: case-insensitive with one trailing ".md"
// stripped, so [[foo]] and [[Foo.md]] collapse to the same target.
export const normalizeLinkKey = (raw: string): string => {
  const key = lowerKey(raw);
  return key.endsWith('.md') ? key.slice(0, -3) : key;
};

interface LinkCandidate {
  id: string;
  folderId: string;
}

interface LinkIndex {
  byTitle: Map<string, LinkCandidate[]>;
  folderKeyToIds: Map<string, Set<string>>;
  folderIdToKey: Map<string, string>;
}

export const buildLinkIndex = (
  notes: Array<Pick<Note, 'id' | 'title' | 'folder'>>,
  folders: Array<Pick<Folder, 'id' | 'name'>> = [],
): LinkIndex => {
  const byTitle = new Map<string, LinkCandidate[]>();
  notes.forEach((note) => {
    const key = lowerKey(note.title);
    const list = byTitle.get(key) ?? [];
    list.push({ id: note.id, folderId: note.folder ?? '' });
    byTitle.set(key, list);
  });
  const folderKeyToIds = new Map<string, Set<string>>();
  const folderIdToKey = new Map<string, string>();
  folders.forEach((folder) => {
    const key = lowerKey(folder.name);
    const ids = folderKeyToIds.get(key) ?? new Set<string>();
    ids.add(folder.id);
    folderKeyToIds.set(key, ids);
    folderIdToKey.set(folder.id, key);
  });
  return { byTitle, folderKeyToIds, folderIdToKey };
};

// Duplicate titles: root-level note wins ([[A]] resolves to /A.md over
// Folder/A.md no matter where the link is written); remaining ties break by
// stable (folder name, id) order so resolution is deterministic.
const pickCandidate = (candidates: LinkCandidate[], index: LinkIndex): string => {
  if (candidates.length === 1) return candidates[0].id;
  const rootCandidates = candidates.filter((candidate) => candidate.folderId === '');
  const pool = rootCandidates.length > 0 ? rootCandidates : candidates;
  const ranked = [...pool].sort((a, b) => {
    const folderA = index.folderIdToKey.get(a.folderId) ?? '';
    const folderB = index.folderIdToKey.get(b.folderId) ?? '';
    if (folderA !== folderB) return folderA < folderB ? -1 : 1;
    return a.id < b.id ? -1 : 1;
  });
  return ranked[0].id;
};

// Apply "." / ".." dir segments on top of a (normalized) base folder path.
// Returns the resulting normalized path ('' = vault root), or null when ".."
// escapes above the vault root.
const resolveRelativeDir = (baseDir: string, dirSegments: string[]): string | null => {
  const out = baseDir ? baseDir.split('/') : [];
  for (const segment of dirSegments) {
    if (segment === '.') continue;
    if (segment === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(lowerKey(segment));
  }
  return out.join('/');
};

export const resolveLinkTarget = (rawTarget: string, index: LinkIndex, sourceFolderId?: string): string | null => {
  const segments = rawTarget.split('/').map((segment) => segment.trim()).filter(Boolean);
  if (segments.length === 0) return null;
  const basename = segments[segments.length - 1];
  if (basename === '.' || basename === '..') return null;
  const dirSegments = segments.slice(0, -1);

  // Exact (case-insensitive) title lookup runs before ".md" stripping, so a
  // note literally titled "Note.md" beats "Note" for [[Note.md]].
  const candidates = index.byTitle.get(lowerKey(basename))
    ?? index.byTitle.get(normalizeLinkKey(basename))
    ?? [];
  if (candidates.length === 0) return null;

  if (dirSegments.length === 0) return pickCandidate(candidates, index);

  // Path link. Obsidian tries the vault-absolute path first, then the path
  // relative to the linking note's folder (absolute has higher precedence);
  // a leading "./" or "../" forces relative-only. No basename fallback — a
  // path that matches nothing stays unresolved.
  const isExplicitRelative = dirSegments[0] === '.' || dirSegments[0] === '..';
  const sourceDir = sourceFolderId ? (index.folderIdToKey.get(sourceFolderId) ?? '') : '';
  const dirPathsToTry: Array<string | null> = [];
  if (!isExplicitRelative) {
    dirPathsToTry.push(dirSegments.map(lowerKey).join('/'));
  }
  if (sourceFolderId !== undefined) {
    dirPathsToTry.push(resolveRelativeDir(sourceDir, dirSegments));
  }

  for (const dirPath of dirPathsToTry) {
    if (dirPath === null) continue;
    const filtered = dirPath === ''
      ? candidates.filter((candidate) => candidate.folderId === '')
      : (() => {
          const folderIds = index.folderKeyToIds.get(dirPath);
          return folderIds ? candidates.filter((candidate) => folderIds.has(candidate.folderId)) : [];
        })();
    if (filtered.length > 0) return pickCandidate(filtered, index);
  }
  return null;
};

// Returns the same object when the links still resolve to the same notes: caches and memoised rows key on identity.
const withLinkRefs = (note: Note, index: LinkIndex): Note => {
  const refs = new Set<string>();
  (note.links ?? []).forEach((target) => {
    const id = resolveLinkTarget(target, index, note.folder ?? '');
    if (id) refs.add(id);
  });
  const linkRefs = Array.from(refs);
  return sameValues(note.linkRefs, linkRefs) ? note : { ...note, linkRefs };
};

export const recomputeLinkRefsForNotes = (notes: Note[], folders: Array<Pick<Folder, 'id' | 'name'>> = []): Note[] => {
  const index = buildLinkIndex(notes, folders);
  return notes.map((note) => withLinkRefs(note, index));
};

export const recomputeLinkRefsForSubset = (notes: Note[], targetIds: Set<string>, folders: Array<Pick<Folder, 'id' | 'name'>> = []): Note[] => {
  if (targetIds.size === 0) return notes;
  const index = buildLinkIndex(notes, folders);
  return notes.map((note) => (targetIds.has(note.id) ? withLinkRefs(note, index) : note));
};

type TopologyNote = Pick<Note, 'id' | 'title' | 'links' | 'linkRefs'> & Partial<Pick<Note, 'tags' | 'folder'>>;
type TopologyFolder = Pick<Folder, 'id' | 'name'>;

const sameValues = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean => {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, index) => value === b[index]);
};

export const hasSameTopology = (
  previousNotes: readonly TopologyNote[],
  nextNotes: readonly TopologyNote[],
  previousFolders: readonly TopologyFolder[] = [],
  nextFolders: readonly TopologyFolder[] = [],
): boolean => {
  if (previousNotes.length !== nextNotes.length || previousFolders.length !== nextFolders.length) return false;
  for (let index = 0; index < previousNotes.length; index += 1) {
    const previous = previousNotes[index];
    const next = nextNotes[index];
    if (previous === next) continue;
    if (
      previous.id !== next.id
      || previous.title !== next.title
      || (previous.folder ?? '') !== (next.folder ?? '')
      || !sameValues(previous.links, next.links)
      || !sameValues(previous.linkRefs, next.linkRefs)
      || !sameValues(previous.tags, next.tags)
    ) return false;
  }
  for (let index = 0; index < previousFolders.length; index += 1) {
    const previous = previousFolders[index];
    const next = nextFolders[index];
    if (previous !== next && (previous.id !== next.id || previous.name !== next.name)) return false;
  }
  return true;
};

// Notes that link INTO `activeNote`, via resolved linkRefs. Every path into
// notes state (initial load, import, vault merge, every mutation) recomputes
// linkRefs with the shared resolver, so refs are authoritative — a raw-title
// fallback here would only add backlinks Obsidian doesn't show (duplicate
// titles resolve to ONE note; path links may resolve elsewhere). Single source
// of truth shared by the Backlinks panel and its tab badge.
export const getBacklinks = (activeNote: Note | undefined, notes: Note[]): Note[] => {
  if (!activeNote) return [];
  return notes.filter(n =>
    n.id !== activeNote.id && (n.linkRefs ?? []).includes(activeNote.id)
  );
};

/** Links as a reader sees them: wikilinks by their alias or target, markdown links by their text. */
export const linkDisplayText = (text: string): string => text
  .replace(/\[\[([^\]|]*?)(?:\\?\|([^\]]*))?\]\]/g, (_, target: string, alias?: string) => alias ?? target.split('#')[0])
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');

/**
 * The first line of `content` that links to `title`, for a backlink's context: its index into
 * content.split('\n') (the editor's line-jump unit) and the line as a reader sees it — list, quote and heading
 * markers dropped, wikilinks shown by their alias or target. A path-style target ("folder/Title") matches on
 * its last segment, the same leniency resolution gives it.
 */
export function findMentionLine(content: string, title: string): { lineIndex: number; excerpt: string } | null {
  const want = normalizeLinkKey(title);
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.includes('[[') && !line.includes('](')) continue;
    const hit = extractLinks(line).some((target) => {
      const key = normalizeLinkKey(target);
      return key === want || key.split('/').pop() === want;
    });
    if (!hit) continue;
    const excerpt = linkDisplayText(line)
      .replace(/^\s*(?:>\s*)*(?:#{1,6}\s+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)?/, '')
      .trim();
    return { lineIndex: i, excerpt };
  }
  return null;
}

/** Unique title: "New Note", "New Note 1", "New Note 2"… (case-insensitive, like macOS filenames). */
export function nextAvailableTitle(base: string, taken: string[]): string {
  const used = new Set(taken.map(normalizeLinkKey));
  if (!used.has(normalizeLinkKey(base))) return base;
  let n = 1;
  while (used.has(normalizeLinkKey(`${base} ${n}`))) n += 1;
  return `${base} ${n}`;
}

// Heading anchors: `[[#Setup]]` and `[text](#setup)` match a heading by its text or by its slug, ignoring case.
export const headingSlug = (text: string): string =>
  text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');

export const headingMatches = (text: string, anchor: string): boolean =>
  text.trim().toLowerCase() === anchor.trim().toLowerCase() || headingSlug(text) === headingSlug(anchor);

interface HeadingLine {
  level: number;
  text: string;
  lineIndex: number;
}

// The note's ATX headings in order, text without the closing `##` (a `#` with no space before it, as in "C#", stays).
// Frontmatter and lines inside fenced code are not headings.
export const scanHeadings = (content: string): HeadingLine[] => {
  const lines = content.split('\n');
  const { body } = splitFrontmatter(content);
  const firstBodyLine = content.slice(0, content.length - body.length).split('\n').length - 1;
  const headings: HeadingLine[] = [];
  let fence: string | null = null;
  for (let i = firstBodyLine; i < lines.length; i++) {
    const line = lines[i];
    const opener = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      // A fence closes with the same character, at least as long as the opener.
      const t = line.trim();
      const ch = fence[0];
      if (t.length >= fence.length && [...t].every((c) => c === ch)) fence = null;
      continue;
    }
    if (opener) {
      fence = opener;
      continue;
    }
    const match = /^(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (match && match[2]) headings.push({ level: match[1].length, text: match[2], lineIndex: i });
  }
  return headings;
};

// Line index of the first heading the anchor names.
export const headingLineIndex = (content: string, anchor: string): number | null =>
  scanHeadings(content).find((heading) => headingMatches(heading.text, anchor))?.lineIndex ?? null;

// The #anchor of a markdown note link, decoded; null when the link names no heading.
export const parseMarkdownLinkAnchor = (rawHref: string): string | null => {
  const hash = rawHref.indexOf('#');
  const anchor = hash < 0 ? '' : decodeLinkPath(rawHref.slice(hash + 1).replace(/>$/, '')).trim();
  return anchor || null;
};
