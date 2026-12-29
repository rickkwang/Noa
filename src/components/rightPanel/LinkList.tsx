import React from 'react';
import { Folder, Note } from '../../types';

/**
 * Shared chrome for the two link panels (backlinks and outgoing), so they can't drift apart.
 * A row, not a card: a bordered card spends its first line on chrome. Hover is the only surface drawn.
 */
export function linkSubtitle(note: Note, folders?: Folder[]): string {
  // Vault-imported folder names already carry their full path, which disambiguates same-titled notes.
  if (!note.folder) return '';
  return folders?.find((folder) => folder.id === note.folder)?.name ?? '';
}

// Must match PropertiesPanel's "no note" state. Distinct from "a real note with zero links" (the header shows 0).
export function LinkNoNoteState() {
  return <div className="noa-hint-in text-xs font-ui text-center py-page text-ink-solid-muted">No note selected</div>;
}

export function LinkSectionHeader({ label, count }: { label: string; count: number }) {
  // Sentence-case label with its count beside it: same size as the card title, quieter only by colour.
  return (
    <div className="flex items-baseline gap-bond px-item pb-bond text-body text-ink-solid-muted">
      <span>{label}</span>
      <span className="tabular-nums">{count}</span>
    </div>
  );
}

export function LinkRow({
  title,
  subtitle,
  snippet,
  icon: Icon,
  onClick,
  dimmed = false,
}: {
  title: string;
  subtitle?: string;
  /** The line the link sits on, shown under the title; the folder then rides beside the title instead. */
  snippet?: string;
  icon: React.ComponentType<{ size?: number; className?: string }>;
  onClick?: () => void;
  dimmed?: boolean;
}) {
  const titleColor = dimmed ? 'text-ink-solid-muted' : 'text-ink';
  const subtitleColor = 'text-ink-solid-muted';
  // Matches the app-wide hover convention (a 5% ink wash, as noa-sidebar-hover-surface uses).
  // Hover only lifts the surface; the title keeps its colour.
  const hover = onClick ? 'hover:bg-wash' : '';

  const body = (
    <>
      <span className="flex items-center gap-item">
        <Icon className={`shrink-0 ${subtitleColor}`} />
        <span className={`truncate text-body ${titleColor}`} data-capture-redact>
          {title}
        </span>
        {snippet && subtitle && (
          <span className={`ml-auto shrink-0 max-w-[40%] truncate text-caption ${subtitleColor}`} data-capture-redact>{subtitle}</span>
        )}
      </span>
      {/* Indented past the icon column so the second line hangs off the title. */}
      {(snippet || subtitle) && (
        <span className={`block text-caption pl-hang ${subtitleColor} ${snippet ? 'line-clamp-2 break-words' : 'truncate'}`} data-capture-redact>{snippet || subtitle}</span>
      )}
    </>
  );

  if (!onClick) {
    return <div className="w-full px-item py-bond rounded-lg">{body}</div>;
  }

  return (
    <button
      type="button"
      onClick={onClick}
      className={`group w-full text-left px-item py-bond rounded-lg transition-colors ${hover}`}
    >
      {body}
    </button>
  );
}
