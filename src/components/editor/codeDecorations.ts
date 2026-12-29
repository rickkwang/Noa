import { syntaxTree } from '@codemirror/language';
import { Range } from '@codemirror/state';
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate, WidgetType } from '@codemirror/view';
import hljs from 'highlight.js/lib/common';
import { parsedFurther } from './livePreview';
import { ICON_SIZE } from '@/src/lib/iconSize';

// Full-width background + left rule on each line of a code block; first/last lines add padding so fences aren't glued to the edge.
const codeLineDeco = Decoration.line({ class: 'cm-code-line' });
const codeLineFirstDeco = Decoration.line({ class: 'cm-code-line cm-code-line-first' });
const codeLineLastDeco = Decoration.line({ class: 'cm-code-line cm-code-line-last' });
const codeLineSoloDeco = Decoration.line({ class: 'cm-code-line cm-code-line-first cm-code-line-last' });
// Subtle pill behind inline `code`.
const inlineCodeDeco = Decoration.mark({ class: 'cm-inline-code' });
// A hidden fence keeps a short line, the block's top or bottom padding, like the Reading view's <pre> padding.
const hiddenFenceDeco = Decoration.line({ class: 'cm-code-fence-hidden' });
const hljsMarks = new Map<string, Decoration>();
const hljsMark = (className: string) => {
  let deco = hljsMarks.get(className);
  if (!deco) hljsMarks.set(className, deco = Decoration.mark({ class: className }));
  return deco;
};

// The fence line off the cursor: the fence text is hidden and a copy button sits where the Reading view has its own.
class CodeCopyWidget extends WidgetType {
  constructor(readonly code: string) { super(); }
  eq(other: CodeCopyWidget) { return other.code === this.code; }
  toDOM() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'cm-code-copy';
    button.title = 'Copy';
    button.setAttribute('aria-label', 'Copy code');
    button.innerHTML = `<svg width="${ICON_SIZE.icon}" height="${ICON_SIZE.icon}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
    // mousedown, not click: a click would first move the caret into the fence and reveal it.
    button.addEventListener('mousedown', (event) => {
      event.preventDefault();
      navigator.clipboard.writeText(this.code).then(() => {
        button.classList.add('cm-code-copied');
        setTimeout(() => button.classList.remove('cm-code-copied'), 1500);
      }).catch(() => {});
    });
    return button;
  }
  ignoreEvent() { return true; }
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#x27;': "'", '&#39;': "'" };

type CodePiece = { from: number; to: number };

// Inside a quote or list the code is split into one CodeText per line, between the container markup ("> ", indent).
// Joined, they are the block's code; toDoc maps an offset in it back to the document.
function joinPieces(pieces: CodePiece[], doc: EditorView['state']['doc']) {
  const code = pieces.map((p) => doc.sliceString(p.from, p.to)).join('');
  const starts: number[] = [];
  let length = 0;
  for (const p of pieces) { starts.push(length); length += p.to - p.from; }
  const mark = (deco: Decoration, from: number, to: number, out: Range<Decoration>[]) => {
    pieces.forEach((p, i) => {
      const a = Math.max(from, starts[i]);
      const b = Math.min(to, starts[i] + p.to - p.from);
      if (b > a) out.push(deco.range(p.from + a - starts[i], p.from + b - starts[i]));
    });
  };
  return { code, mark };
}

// highlight.js returns HTML; walk its spans back to source offsets so the editor colours the same tokens the Reading
// view (rehype-highlight) does, with the same .hljs-* classes and so the same palette.
function highlightRanges(code: string, language: string, mark: (deco: Decoration, from: number, to: number) => void) {
  let html: string;
  try {
    html = hljs.highlight(code, { language, ignoreIllegals: true }).value;
  } catch {
    return;
  }
  const stack: { className: string; from: number }[] = [];
  let pos = 0;
  for (const token of html.matchAll(/<span class="([^"]+)">|<\/span>|&[#\w]+;|[^<&]+/g)) {
    const [text, className] = token;
    if (className !== undefined) {
      stack.push({ className: className.split(' ').map((c) => (c.startsWith('hljs-') ? c : `hljs-${c}`)).join(' '), from: pos });
    } else if (text === '</span>') {
      const open = stack.pop();
      if (open && pos > open.from) mark(hljsMark(open.className), open.from, pos);
    } else {
      pos += text[0] === '&' ? (ENTITIES[text] ?? text).length : text.length;
    }
  }
}

function buildDecorations(view: EditorView): DecorationSet {
  const { doc, selection } = view.state;
  const out: Range<Decoration>[] = [];
  const touches = (from: number, to: number) => selection.ranges.some((r) => r.from <= to && r.to >= from);
  for (const { from, to } of view.visibleRanges) {
    syntaxTree(view.state).iterate({
      from,
      to,
      enter: (node) => {
        if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
          const startLine = doc.lineAt(Math.max(node.from, from)).number;
          const endLine = doc.lineAt(Math.min(node.to, to)).number;
          const blockFirst = doc.lineAt(node.from).number;
          const blockLast = doc.lineAt(node.to).number;
          for (let n = startLine; n <= endLine; n++) {
            const line = doc.line(n);
            const deco =
              blockFirst === blockLast ? codeLineSoloDeco :
              n === blockFirst ? codeLineFirstDeco :
              n === blockLast ? codeLineLastDeco :
              codeLineDeco;
            out.push(deco.range(line.from));
          }
          if (node.name !== 'FencedCode') return false;
          const { code, mark } = joinPieces(node.node.getChildren('CodeText'), doc);
          const info = node.node.getChild('CodeInfo');
          const language = info ? doc.sliceString(info.from, info.to).trim().toLowerCase() : '';
          if (code && language && hljs.getLanguage(language)) {
            highlightRanges(code, language, (deco, a, b) => mark(deco, a, b, out));
          }
          // Fences hide off the cursor, as the Reading view shows none; the opening one carries the copy button.
          const open = doc.line(blockFirst);
          const close = doc.line(blockLast);
          // Inside a quote or callout the fence carries the quote's "> " too.
          const closed = blockLast > blockFirst && /^\s*(?:>\s?)*\s*(`{3,}|~{3,})\s*$/.test(close.text);
          if (!touches(open.from, close.to)) {
            out.push(hiddenFenceDeco.range(open.from));
            if (open.to > open.from) out.push(Decoration.replace({ widget: new CodeCopyWidget(code) }).range(open.from, open.to));
            if (closed) {
              out.push(hiddenFenceDeco.range(close.from));
              if (close.to > close.from) out.push(Decoration.replace({}).range(close.from, close.to));
            }
          }
          return false;
        } else if (node.name === 'InlineCode') {
          out.push(inlineCodeDeco.range(node.from, node.to));
        }
      },
    });
  }
  return Decoration.set(out, true);
}

// View-only: a unified background per code block (per-token backgrounds look ragged). Styling lives in the theme's .cm-code-line rules.
export const codeDecorations = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildDecorations(view);
    }
    update(update: ViewUpdate) {
      if (update.docChanged || update.viewportChanged || update.selectionSet || parsedFurther(update.startState, update.state)) {
        this.decorations = buildDecorations(update.view);
      }
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
  },
);
