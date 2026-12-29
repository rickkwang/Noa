import { useEffect, useState } from 'react';
import { linkDisplayText } from '../../lib/noteUtils';
import { X } from '@/src/lib/icons';
import { ICON_SIZE } from '@/src/lib/iconSize';

interface TocHeading {
  level: number;
  text: string;
  lineIndex: number;
}

interface TocPanelProps {
  headings: TocHeading[];
  onJumpToLine: (lineIndex: number) => void;
  onClose: () => void;
}

export function TocPanel({ headings, onJumpToLine, onClose }: TocPanelProps) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const id = requestAnimationFrame(() => setVisible(true));
    return () => cancelAnimationFrame(id);
  }, []);

  const handleClose = () => {
    setVisible(false);
    setTimeout(onClose, 100);
  };

  if (headings.length === 0) return null;
  // Indent from the shallowest level present, so a note that starts at H2 isn't pushed in a step.
  const topLevel = Math.min(...headings.map((h) => h.level));

  return (
    <div className={`absolute right-0 top-full mt-bond z-menu w-56 bg-sheet rounded-panel p-bond shadow-floating font-ui max-h-80 overflow-y-auto [scrollbar-gutter:stable] transition-opacity ${visible ? 'opacity-100' : 'opacity-0'}`}>
      <div className="flex h-7 items-center justify-between pl-item pr-bond text-caption text-ink-faint">
        <span>Outline</span>
        <button onClick={handleClose} className="noa-icon-button-sm text-ink-faint hover:text-ink noa-press" aria-label="Close outline">
          <X size={ICON_SIZE.glyph} />
        </button>
      </div>
      {headings.map((h) => (
        <button
          key={`${h.lineIndex}-${h.text}`}
          onClick={() => onJumpToLine(h.lineIndex)}
          className="noa-menu-row hover:bg-wash-strong text-ink-strong transition-colors"
          style={{ paddingLeft: `calc(var(--spacing-item) + ${h.level - topLevel} * var(--spacing-indent))` }}
          title={linkDisplayText(h.text)}
        >
          <span className="text-accent shrink-0 font-bold text-micro">
            {'#'.repeat(h.level)}
          </span>
          <span className="truncate">{linkDisplayText(h.text)}</span>
        </button>
      ))}
    </div>
  );
}
