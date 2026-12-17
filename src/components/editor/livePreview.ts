import { syntaxTree } from '@codemirror/language';
import { EditorState, Range, SelectionRange, StateEffect } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from '@codemirror/view';
import { decodeLinkPath, splitImageSize, TAG_REGEX } from '../../lib/noteUtils';
import { CALLOUT_TYPES } from './callouts';
import { frontmatterEnd } from './hiddenFrontmatter';
import { isTightHeading } from './livePreviewFold';
import { CalloutLabelWidget, CheckboxWidget, horizontalRule, MissingImageWidget, ImageWidget, InlineMathWidget, bullet } from './livePreviewWidgets';
import { INLINE_MATH, texTokens, type TexTokenType } from './texHighlight';

type SyntaxNode = ReturnType<typeof syntaxTree>['topNode'];

// Obsidian-style Live Preview. The document stays raw Markdown; these decorations only hide markup
// on the lines and spans the selection is not in, so the rendered form is what you see while typing.
// Saves always persist the source, so nothing here can change stored content.

export interface LivePreviewContext {
  isDark: () => boolean;
  /** Object URL for an image reference, '' while it loads, or undefined when the reference is not an attachment. */
  resolveImage: (target: string, wiki: boolean) => string | undefined;
}

// Dispatched when something outside the document changes what a widget shows (attachment URLs arriving).
export const livePreviewRefresh = StateEffect.define<null>();

const hideMarkup = Decoration.replace({});
const quoteLine = Decoration.line({ class: 'cm-lp-quote' });
// A quote inside a quote draws one more bar per level, as the Reading view's nested <blockquote>s do.
const nestedQuoteLines = new Map<number, Decoration>();
const nestedQuoteLine = (nest: number) => {
  let deco = nestedQuoteLines.get(nest);
  if (!deco) nestedQuoteLines.set(nest, deco = Decoration.line({ class: 'cm-lp-quote-nested', attributes: { style: `--quote-nest: ${nest}` } }));
  return deco;
};
// One line class per tone; the colours come from callouts.ts, shared with the Reading view.
const calloutLines = {
  neutral: Decoration.line({ class: 'cm-lp-callout cm-lp-callout-neutral' }),
  warn: Decoration.line({ class: 'cm-lp-callout cm-lp-callout-warn' }),
  alert: Decoration.line({ class: 'cm-lp-callout cm-lp-callout-alert' }),
};
// Wrapped list lines start under the item's text, as in the Reading view. Padding and a negative indent cancel out on
// the first line, so the width, an estimate in em, only places the lines after it. It stays the same while the cursor
// shows the marker's source, so nothing shifts.
const hangingIndents = new Map<string, Decoration>();
const hangingIndent = (leading: string, marker: string, isTask: boolean) => {
  const space = 0.28;
  const box = 1.4;
  const indent = leading.length * space;
  const bullet = /^[-*+]$/.test(marker);
  const width = (indent + (bullet ? box : (marker.length - 0.5) * 0.5) + (isTask && !bullet ? space + box : 0) + space).toFixed(2);
  let deco = hangingIndents.get(width);
  if (!deco) hangingIndents.set(width, deco = Decoration.line({ attributes: { style: `padding-left: ${width}em; text-indent: -${width}em` } }));
  return deco;
};
const taskDone = Decoration.mark({ class: 'cm-lp-task-done' });
const listNumber = Decoration.mark({ class: 'cm-lp-list-number' });
const footnoteDefLine = Decoration.line({ class: 'cm-lp-footnote-def' });
const commentText = Decoration.mark({ class: 'cm-lp-comment' });
// The heading's size sits on the line, as Obsidian does: sized on an inner span, the line keeps the body's line
// height as a strut and stands taller than the Reading view's heading.
const headingLines = [1, 2, 3, 4, 5, 6].map((level) => ({
  spaced: Decoration.line({ class: `cm-lp-h${level} cm-lp-heading` }),
  tight: Decoration.line({ class: `cm-lp-h${level}` }),
  // A heading inside a list item or quote sizes only its own text, so the bullet or quote bar keeps its size.
  nested: Decoration.mark({ class: `cm-lp-h${level}` }),
}));
const linkText = Decoration.mark({ class: 'cm-lp-link' });
const wikiLinkText = Decoration.mark({ class: 'cm-lp-wikilink' });
const highlightText = Decoration.mark({ class: 'cm-lp-highlight' });
const tagText = Decoration.mark({ class: 'cm-lp-tag' });
const footnoteText = Decoration.mark({ class: 'cm-lp-footnote' });
const calloutTitle = Decoration.mark({ class: 'cm-lp-callout-title' });
// Math source, shown while the cursor is in it: monospace italic, `$` delimiters in the accent, TeX tokens coloured.
const mathSource = Decoration.mark({ class: 'cm-lp-math-src' });
const mathDelimiter = Decoration.mark({ class: 'cm-lp-math-delim' });
const texMarks: Record<TexTokenType, Decoration> = {
  command: Decoration.mark({ class: 'cm-lp-tex-command' }),
  variable: Decoration.mark({ class: 'cm-lp-tex-variable' }),
  number: Decoration.mark({ class: 'cm-lp-tex-number' }),
  bracket: Decoration.mark({ class: 'cm-lp-tex-bracket' }),
  comment: Decoration.mark({ class: 'cm-lp-tex-comment' }),
};

// [[Target]] and [[Target|Alias]]. The lookbehind leaves embeds (![[file]]) to EMBED.
const WIKILINK = /(?<!!)\[\[([^[\]\n|]+)(?:\|([^[\]\n]+))?\]\]/g;
const EMBED = /!\[\[([^[\]\n|]+)(?:\|([^[\]\n]+))?\]\]/g;
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|svg|avif|bmp)$/i;
const HIGHLIGHT = /==([^=\n]+?)==/g;
const FOOTNOTE_REF = /\[\^([^\]\s]+)\](?!:)/g;
const FOOTNOTE_DEF = /^ {0,3}\[\^[^\]\s]+\]:/;

// Only at the start of a quote line: "> [!note]", not "> see [!note]".
const CALLOUT_MARKER = /(?<=^\s*>\s*)\[!([A-Za-z-]+)\][+-]?/;
const CODE_NODES = new Set(['InlineCode', 'FencedCode', 'CodeBlock', 'CodeText']);
const INLINE_MARKS: Record<string, string> = {
  Emphasis: 'EmphasisMark',
  StrongEmphasis: 'EmphasisMark',
  Strikethrough: 'StrikethroughMark',
  InlineCode: 'CodeMark',
};
const LINK_MARKUP = ['LinkMark', 'URL', 'LinkTitle'];

function childrenNamed(node: SyntaxNode, names: string[]): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (names.includes(child.name)) out.push(child);
  }
  return out;
}

function isInCode(state: EditorState, pos: number): boolean {
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (CODE_NODES.has(node.name)) return true;
  }
  return false;
}

const normalizeLabel = (label: string) => label.trim().replace(/\s+/g, ' ').toLowerCase();

interface DocScan {
  /** Reference definitions, `[label]: url`. The first definition of a label wins, as in CommonMark. */
  definitions: Map<string, string>;
  /** Lines containing `$$`. */
  mathLines: { from: number; to: number; text: string }[];
  /** `%%comments%%`, which the Reading view drops. */
  comments: { from: number; to: number }[];
}

// One pass over the lines for the document-wide constructs the syntax tree does not have.
// Cached per document: the plugins rebuild on every cursor move, and a document never changes in place.
const scans = new WeakMap<EditorState['doc'], DocScan>();
function scanDoc(doc: EditorState['doc']): DocScan {
  const cached = scans.get(doc);
  if (cached) return cached;
  const scan: DocScan = { definitions: new Map(), mathLines: [], comments: [] };
  let from = 0;
  let hasComments = false;
  for (const text of doc.iterLines()) {
    const to = from + text.length;
    if (text.includes('$$')) scan.mathLines.push({ from, to, text: text.trim() });
    if (text.includes('%%')) hasComments = true;
    const match = text.includes(']:') && /^ {0,3}\[([^\]]+)\]:\s*<?([^\s>]+)>?/.exec(text);
    if (match && !match[1].startsWith('^')) {
      const key = normalizeLabel(match[1]);
      if (!scan.definitions.has(key)) scan.definitions.set(key, match[2]);
    }
    from = to + 1;
  }
  if (hasComments) {
    scan.comments = [...doc.toString().matchAll(/%%[\s\S]*?%%/g)].map((m) => ({ from: m.index, to: m.index + m[0].length }));
  }
  scans.set(doc, scan);
  return scan;
}

// Markdown `$$` blocks: a `$$` line opens one, the next `$$` line closes it, or a single `$$…$$` line.
// Lines inside code are not math.
export function mathBlocks(state: EditorState, bodyStart: number): { from: number; to: number; tex: string }[] {
  const { doc } = state;
  const blocks: { from: number; to: number; tex: string }[] = [];
  let open: { from: number; to: number } | null = null;
  for (const line of scanDoc(doc).mathLines) {
    if (line.from < bodyStart) continue;
    if (open === null) {
      if (line.text === '$$' && !isInCode(state, line.from)) {
        open = line;
        continue;
      }
      const single = /^\$\$(.+)\$\$$/.exec(line.text);
      if (single && !isInCode(state, line.from)) blocks.push({ from: line.from, to: line.to, tex: single[1] });
    } else if (line.text === '$$') {
      if (line.from - 1 > open.to) {
        blocks.push({ from: open.from, to: line.to, tex: doc.sliceString(open.to + 1, line.from - 1) });
      }
      open = null;
    }
  }
  return blocks;
}

// A long note is parsed in the background. Each step arrives as an update that changes neither text nor cursor, and
// the markup it uncovers must be drawn then, not on the next key press.
export const parsedFurther = (from: EditorState, to: EditorState): boolean => syntaxTree(from) !== syntaxTree(to);

// `pointerSelection`: the caret came from a mouse click. Markup stays hidden then, so the text under the pointer does not move.
function build(view: EditorView, bodyStart: number, context: LivePreviewContext, pointerSelection: boolean): { decorations: DecorationSet; atomic: DecorationSet } {
  const { state } = view;
  const { doc, selection } = state;
  if (view.visibleRanges.length === 0) return { decorations: Decoration.none, atomic: Decoration.none };
  const from = view.visibleRanges[0].from;
  const to = view.visibleRanges[view.visibleRanges.length - 1].to;

  const all: Range<Decoration>[] = [];
  const atomic: Range<Decoration>[] = [];
  const hide = (start: number, end: number) => {
    if (end <= start) return;
    // A plugin-supplied replace may not cross a line break (CodeMirror throws), so a multi-line range is hidden line by line.
    for (let n = doc.lineAt(start).number; n <= doc.lineAt(end).number; n++) {
      const line = doc.line(n);
      const s = Math.max(start, line.from);
      const e = Math.min(end, line.to);
      if (e <= s) continue;
      const deco = hideMarkup.range(s, e);
      all.push(deco);
      atomic.push(deco);
    }
  };
  // Math and images stay non-atomic: the cursor can step into them, which is how their source is revealed.
  const replaceWith = (start: number, end: number, widget: WidgetType, stepInto = false) => {
    const deco = Decoration.replace({ widget }).range(start, end);
    all.push(deco);
    if (!stepInto) atomic.push(deco);
  };
  const mark = (start: number, end: number, deco: Decoration) => {
    if (end > start) all.push(deco.range(start, end));
  };

  // Block markup reveals per line: the line the cursor (or any part of the selection) sits on.
  const touchesLine = (pos: number) => {
    if (pointerSelection) return false;
    const line = doc.lineAt(pos);
    return selection.ranges.some((r: SelectionRange) => r.from <= line.to && r.to >= line.from);
  };
  // Inline markup reveals only while the cursor is inside the span, so typing past a closing ** hides it again.
  const touchesSpan = (start: number, end: number) =>
    !pointerSelection && selection.ranges.some((r: SelectionRange) => r.from < end && r.to > start);
  const trailingSpace = (end: number) => (doc.sliceString(end, end + 1) === ' ' ? 1 : 0);
  const markTex = (start: number, tex: string) => {
    for (const token of texTokens(tex)) mark(start + token.from, start + token.to, texMarks[token.type]);
  };

  const { definitions: defs, comments } = scanDoc(doc);
  const mathLines = mathBlocks(state, bodyStart);
  const inMathBlock = (line: { from: number; to: number }) =>
    mathLines.some((block) => line.from >= block.from && line.to <= block.to);
  // A `src` that resolves to something displayable: a web image, or an attachment's object URL.
  const imageSource = (src: string, wiki: boolean) =>
    /^https?:\/\//i.test(src) ? src : context.resolveImage(src, wiki);

  // The label a reference or shortcut link looks up: `[text][label]`, `[label][]`, or `[text]`.
  const referenceLabel = (node: SyntaxNode): string | null => {
    const [labelNode] = childrenNamed(node, ['LinkLabel']);
    if (labelNode) {
      const inner = doc.sliceString(labelNode.from + 1, labelNode.to - 1);
      if (inner.trim()) return normalizeLabel(inner);
    }
    const [open, close] = childrenNamed(node, ['LinkMark']);
    return open && close ? normalizeLabel(doc.sliceString(open.to, close.from)) : null;
  };

  const quoteNest = new Map<number, number>();
  syntaxTree(state).iterate({
    from,
    to,
    enter: (node) => {
      if (node.from < bodyStart) return;
      const { name } = node;

      if (/^SetextHeading[12]$/.test(name)) {
        // "Title" over "===" or "---": the text lines take the heading size, the underline hides off the cursor.
        const deco = headingLines[Number(name.slice(-1)) - 1];
        const [underline] = childrenNamed(node.node, ['HeaderMark']);
        const lastText = underline ? doc.lineAt(underline.from).number - 1 : doc.lineAt(node.to).number;
        for (let n = doc.lineAt(node.from).number; n <= lastText; n++) all.push(deco.spaced.range(doc.line(n).from));
        if (underline && !touchesLine(underline.from)) hide(underline.from, underline.to);
      } else if (name === 'Escape') {
        // "\*" reads as "*", as in the Reading view; the backslash shows while the cursor is on it. TeX is not
        // Markdown: "\{" or "\\" inside math keeps its backslash.
        const line = doc.lineAt(node.from);
        const offset = node.from - line.from;
        const inMath = inMathBlock(line) || [...line.text.matchAll(INLINE_MATH)].some((m) => (m.index ?? 0) < offset && offset < (m.index ?? 0) + m[0].length);
        if (!inMath && !touchesSpan(node.from, node.to)) hide(node.from, node.from + 1);
      } else if (/^ATXHeading[1-6]$/.test(name)) {
        const line = doc.lineAt(node.from);
        const deco = headingLines[Number(name.slice(-1)) - 1];
        if (node.from !== line.from) mark(node.from, node.to, deco.nested);
        else all.push((isTightHeading(doc, line.number) ? deco.tight : deco.spaced).range(line.from));
        if (touchesLine(node.from)) return;
        const [headerMark] = childrenNamed(node.node, ['HeaderMark']);
        if (headerMark) hide(headerMark.from, headerMark.to + trailingSpace(headerMark.to));
      } else if (name in INLINE_MARKS) {
        if (touchesSpan(node.from, node.to)) return;
        for (const markNode of childrenNamed(node.node, [INLINE_MARKS[name]])) hide(markNode.from, markNode.to);
      } else if (name === 'Link') {
        if (childrenNamed(node.node, ['URL']).length > 0) {
          // Inline link: [text](url). Its label is styled by the highlight style; the syntax is hidden off the cursor.
          if (touchesSpan(node.from, node.to)) return;
          for (const child of childrenNamed(node.node, LINK_MARKUP)) hide(child.from, child.to);
          return;
        }
        // Reference or shortcut link: a link only when its label has a definition. Footnote refs are handled below.
        const label = referenceLabel(node.node);
        if (!label || !defs.has(label)) return;
        mark(node.from, node.to, linkText);
        if (touchesSpan(node.from, node.to)) return;
        for (const child of childrenNamed(node.node, ['LinkMark', 'LinkLabel'])) hide(child.from, child.to);
      } else if (name === 'Autolink') {
        // <https://example.com>: the angle brackets hide off the cursor.
        mark(node.from, node.to, linkText);
        if (touchesSpan(node.from, node.to)) return;
        for (const child of childrenNamed(node.node, ['LinkMark'])) hide(child.from, child.to);
      } else if (name === 'URL') {
        // A bare URL is a link too; URLs inside a link, image or autolink belong to that node.
        const parent = node.node.parent?.name;
        // A footnote definition (`[^1]: text`) parses as a link reference; its text is not a URL.
        const footnoteDef = parent === 'LinkReference' && FOOTNOTE_DEF.test(doc.lineAt(node.from).text);
        if (parent !== 'Link' && parent !== 'Image' && parent !== 'Autolink' && !footnoteDef) mark(node.from, node.to, linkText);
      } else if (name === 'Image') {
        const [url] = childrenNamed(node.node, ['URL']);
        // An image split across lines stays as source: a plugin replace may not cover a line break.
        if (!url || touchesSpan(node.from, node.to) || doc.lineAt(node.from).number !== doc.lineAt(node.to).number) return;
        const [open, close] = childrenNamed(node.node, ['LinkMark']);
        const alt = open && close ? doc.sliceString(open.to, close.from) : '';
        // Same destination handling as the Reading view: angle brackets dropped, percent escapes decoded for local files.
        const raw = doc.sliceString(url.from, url.to).replace(/^<|>$/g, '');
        const src = imageSource(/^https?:\/\//i.test(raw) ? raw : decodeLinkPath(raw), false);
        if (src) replaceWith(node.from, node.to, new ImageWidget(src, alt), true);
      } else if (name === 'Blockquote') {
        const startLine = doc.lineAt(Math.max(node.from, from)).number;
        const endLine = doc.lineAt(Math.min(node.to, to)).number;
        const first = doc.lineAt(node.from);
        const marker = CALLOUT_MARKER.exec(first.text);
        // An unknown type is a plain quote, as in the Reading view.
        const config = marker ? CALLOUT_TYPES[marker[1].toUpperCase()] : undefined;
        let nest = 0;
        for (let p = node.node.parent; p; p = p.parent) if (p.name === 'Blockquote') nest++;
        for (let n = startLine; n <= endLine; n++) {
          const lineFrom = doc.line(n).from;
          all.push((config ? calloutLines[config.tone] : quoteLine).range(lineFrom));
          // Each line keeps its deepest level; one line decoration carries it, so the style attributes never merge.
          if (nest && !config) quoteNest.set(lineFrom, Math.max(nest, quoteNest.get(lineFrom) ?? 0));
        }
        if (marker && config) {
          const markerFrom = first.from + marker.index;
          const markerTo = markerFrom + marker[0].length;
          const titleFrom = markerTo + trailingSpace(markerTo);
          // Off the cursor the marker becomes the icon, plus the type's label when no title follows.
          if (!touchesLine(first.from)) {
            const hasTitle = first.to > titleFrom;
            replaceWith(markerFrom, titleFrom, new CalloutLabelWidget(config.icon, hasTitle ? '' : config.label));
          }
          mark(Math.min(titleFrom, first.to), first.to, calloutTitle);
        }
      } else if (name === 'QuoteMark') {
        // Lazy continuation lines keep their ">" inside the paragraph, not directly under the blockquote.
        if (touchesLine(node.from)) return;
        hide(node.from, node.to + trailingSpace(node.to));
      } else if (name === 'ListItem') {
        const [listMark] = childrenNamed(node.node, ['ListMark']);
        if (!listMark) return;
        const [task] = childrenNamed(node.node, ['Task']);
        const [taskMarker] = task ? childrenNamed(task, ['TaskMarker']) : [];
        const marker = doc.sliceString(listMark.from, listMark.to);
        const markedLine = doc.lineAt(listMark.from);
        const leading = markedLine.text.slice(0, listMark.from - markedLine.from);
        // Not for a list in a quote, whose lines carry the quote's own padding, or one nested on its parent's line. Nor
        // for a line with a tab: a negative text-indent moves the stops tabs run to, pulling the first line out of place.
        if (!leading.trim() && !markedLine.text.includes('\t')) all.push(hangingIndent(leading, marker, Boolean(taskMarker)).range(markedLine.from));
        if (touchesLine(listMark.from)) return;
        const isBullet = /^[-*+]$/.test(marker);
        if (taskMarker) {
          // Bullets fold into the checkbox; ordered markers ("1.") stay visible, as in Obsidian.
          const checked = doc.sliceString(taskMarker.from, taskMarker.to) !== '[ ]';
          // A done task's text is struck and dimmed, as in the Reading view.
          // Continuation lines are struck from their text, not across their indent.
          if (checked) {
            for (let n = doc.lineAt(taskMarker.to).number; n <= doc.lineAt(task.to).number; n++) {
              const line = doc.line(n);
              const start = n === doc.lineAt(taskMarker.to).number ? taskMarker.to : line.from + /^\s*/.exec(line.text)![0].length;
              mark(start, Math.min(line.to, task.to), taskDone);
            }
          }
          if (!isBullet) mark(listMark.from, listMark.to, listNumber);
          replaceWith(isBullet ? listMark.from : taskMarker.from, taskMarker.to, new CheckboxWidget(taskMarker.from, checked));
        } else if (isBullet) {
          replaceWith(listMark.from, listMark.to, bullet);
        } else {
          mark(listMark.from, listMark.to, listNumber);
        }
      } else if (name === 'HorizontalRule') {
        if (touchesLine(node.from)) return;
        replaceWith(node.from, node.to, horizontalRule);
      }
    },
  });

  // Plain-text syntax the GFM parser does not produce (wikilinks, embeds, highlights, tags, footnotes, math) is matched line by line.
  const firstLine = doc.lineAt(Math.max(from, bodyStart)).number;
  const lastLine = doc.lineAt(to).number;
  for (let n = firstLine; n <= lastLine; n++) {
    const line = doc.line(n);
    if (inMathBlock(line)) {
      // Drawn only while the block shows its source; otherwise the block widget covers these lines.
      mark(line.from, line.to, mathSource);
      let segmentFrom = 0;
      for (const match of line.text.matchAll(/\$\$/g)) {
        const at = match.index ?? 0;
        markTex(line.from + segmentFrom, line.text.slice(segmentFrom, at));
        mark(line.from + at, line.from + at + 2, mathDelimiter);
        segmentFrom = at + 2;
      }
      markTex(line.from + segmentFrom, line.text.slice(segmentFrom));
      continue;
    }

    // Footnote definitions read as the Reading view's footnote section: smaller and muted.
    if (FOOTNOTE_DEF.test(line.text) && !isInCode(state, line.from)) all.push(footnoteDefLine.range(line.from));

    for (const match of line.text.matchAll(WIKILINK)) {
      const start = line.from + (match.index ?? 0);
      const end = start + match[0].length;
      if (isInCode(state, start)) continue;
      const [, target, alias] = match;
      // The alias form hides "[[Target|" and shows only the alias; the plain form shows the target.
      const textFrom = alias === undefined ? start + 2 : start + 3 + target.length;
      const textTo = end - 2;
      if (!touchesSpan(start, end)) {
        hide(start, textFrom);
        hide(textTo, end);
      }
      all.push(wikiLinkText.range(textFrom, textTo));
    }

    for (const match of line.text.matchAll(EMBED)) {
      const start = line.from + (match.index ?? 0);
      const end = start + match[0].length;
      if (isInCode(state, start) || touchesSpan(start, end)) continue;
      const [, target, size] = match;
      if (!IMAGE_FILE.test(target)) continue;
      const src = imageSource(target, true);
      if (src === undefined) {
        // An image embed with no file behind it shows the Reading view's placeholder.
        replaceWith(start, end, new MissingImageWidget(target), true);
        continue;
      }
      // Still loading: the source stays until the object URL arrives.
      if (!src) continue;
      const { width } = splitImageSize(size ?? '');
      replaceWith(start, end, new ImageWidget(src, target, width), true);
    }

    for (const match of line.text.matchAll(HIGHLIGHT)) {
      const start = line.from + (match.index ?? 0);
      const end = start + match[0].length;
      if (isInCode(state, start)) continue;
      mark(start + 2, end - 2, highlightText);
      if (!touchesSpan(start, end)) {
        hide(start, start + 2);
        hide(end - 2, end);
      }
    }

    for (const match of line.text.matchAll(FOOTNOTE_REF)) {
      const start = line.from + (match.index ?? 0);
      const end = start + match[0].length;
      if (isInCode(state, start)) continue;
      mark(start + 2, end - 1, footnoteText);
      if (!touchesSpan(start, end)) {
        hide(start, start + 2);
        hide(end - 1, end);
      }
    }

    for (const match of line.text.matchAll(TAG_REGEX)) {
      const start = line.from + (match.index ?? 0);
      if (isInCode(state, start)) continue;
      mark(start, start + match[0].length, tagText);
    }

    for (const match of line.text.matchAll(INLINE_MATH)) {
      const start = line.from + (match.index ?? 0);
      const end = start + match[0].length;
      if (isInCode(state, start)) continue;
      if (!touchesSpan(start, end)) {
        replaceWith(start, end, new InlineMathWidget(match[1]), true);
        continue;
      }
      mark(start, end, mathSource);
      mark(start, start + 1, mathDelimiter);
      mark(end - 1, end, mathDelimiter);
      markTex(start + 1, match[1]);
    }
  }

  for (const [lineFrom, nest] of quoteNest) all.push(nestedQuoteLine(nest).range(lineFrom));

  for (const comment of comments) {
    if (comment.to < from || comment.from > to || isInCode(state, comment.from)) continue;
    mark(Math.max(comment.from, bodyStart), comment.to, commentText);
  }

  return {
    decorations: Decoration.set(all, true),
    atomic: Decoration.set(atomic, true),
  };
}

export const livePreview = (getContext: () => LivePreviewContext) => ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    atomic: DecorationSet;
    // Frontmatter's end depends only on the document, so it is not rescanned on cursor moves.
    bodyStart: number;
    // Set by the last caret move: a click keeps markup hidden, a key press or an edit reveals it again.
    pointerSelection = false;
    constructor(view: EditorView) {
      this.bodyStart = frontmatterEnd(view.state) ?? 0;
      ({ decorations: this.decorations, atomic: this.atomic } = build(view, this.bodyStart, getContext(), false));
    }
    update(update: ViewUpdate) {
      if (update.docChanged) this.bodyStart = frontmatterEnd(update.state) ?? 0;
      if (update.docChanged || update.selectionSet) {
        this.pointerSelection = !update.docChanged && update.transactions.some((tr) => tr.isUserEvent('select.pointer'));
      }
      const refresh = update.transactions.some((tr) => tr.effects.some((e) => e.is(livePreviewRefresh)));
      if (update.docChanged || update.viewportChanged || update.selectionSet || refresh || parsedFurther(update.startState, update.state)) {
        ({ decorations: this.decorations, atomic: this.atomic } = build(update.view, this.bodyStart, getContext(), this.pointerSelection));
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    // The cursor skips hidden markup, so arrow keys never stop on characters that are not drawn.
    provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomic ?? Decoration.none),
  },
);

export type OpenableLink =
  | { kind: 'wiki'; target: string }
  | { kind: 'url'; href: string }
  | { kind: 'anchor'; anchor: string };

// The link under a position, resolved the way the Reading view resolves it: wikilinks by text, inline and
// reference links by the syntax tree and their definitions, bare URLs and autolinks by their text.
export function linkAt(state: EditorState, pos: number): OpenableLink | null {
  const line = state.doc.lineAt(pos);
  for (const match of line.text.matchAll(WIKILINK)) {
    const start = line.from + (match.index ?? 0);
    const end = start + match[0].length;
    if (pos < start || pos > end) continue;
    if (isInCode(state, start)) return null;
    const target = match[1];
    return target.startsWith('#') ? { kind: 'anchor', anchor: target.slice(1).trim() } : { kind: 'wiki', target };
  }
  for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (node.name === 'URL' && node.parent?.name !== 'Link' && node.parent?.name !== 'Image') {
      return hrefLink(state.doc.sliceString(node.from, node.to));
    }
    if (node.name === 'Link') {
      const [url] = childrenNamed(node, ['URL']);
      if (url) return hrefLink(state.doc.sliceString(url.from, url.to));
      const [labelNode] = childrenNamed(node, ['LinkLabel']);
      const inner = labelNode ? state.doc.sliceString(labelNode.from + 1, labelNode.to - 1) : '';
      const label = inner.trim() ? normalizeLabel(inner) : normalizeLabel(state.doc.sliceString(node.from + 1, node.to - 1).replace(/\[[^\]]*\]$/, ''));
      const href = scanDoc(state.doc).definitions.get(label);
      return href ? hrefLink(href) : null;
    }
    if (node.name === 'Autolink') {
      const [url] = childrenNamed(node, ['URL']);
      return url ? hrefLink(state.doc.sliceString(url.from, url.to)) : null;
    }
  }
  return null;
}

function hrefLink(href: string): OpenableLink {
  if (!href.startsWith('#')) return { kind: 'url', href };
  let anchor = href.slice(1);
  try {
    anchor = decodeURIComponent(anchor);
  } catch {
    // A malformed escape is kept as written.
  }
  return { kind: 'anchor', anchor };
}

// Cmd (Ctrl off macOS) + click follows a link in place, as in Obsidian; a plain click still places the caret.
export const followLinkOnClick = (getOpen: () => ((link: OpenableLink) => void) | undefined) =>
  EditorView.domEventHandlers({
    mousedown(event, view) {
      const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
      if (event.button !== 0 || !(isMac ? event.metaKey : event.ctrlKey)) return false;
      const open = getOpen();
      const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
      if (!open || pos === null) return false;
      const link = linkAt(view.state, pos);
      if (!link) return false;
      event.preventDefault();
      open(link);
      return true;
    },
  });
