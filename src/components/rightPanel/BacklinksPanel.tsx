import { memo, useMemo } from 'react';
import { findMentionLine, getBacklinks } from '../../lib/noteUtils';
import { Folder, Note } from '../../types';
import { LinkNoNoteState, LinkRow, LinkSectionHeader, linkSubtitle } from './LinkList';
import { Link } from '@/src/lib/icons';

interface BacklinksPanelProps {
  activeNote?: Note;
  notes: Note[];
  topologyNotes: Note[];
  folders?: Folder[];
  onNavigateToNoteById: (id: string, lineIndex?: number) => void;
}

export const BacklinksPanel = memo(function BacklinksPanel({ activeNote, notes, topologyNotes, folders, onNavigateToNoteById }: BacklinksPanelProps) {
  const activeNoteId = activeNote?.id;
  const activeNoteTitle = activeNote?.title;
  const structuralBacklinks = useMemo(() => {
    const topologyActiveNote = activeNoteId ? topologyNotes.find((note) => note.id === activeNoteId) : undefined;
    return getBacklinks(topologyActiveNote, topologyNotes);
  }, [activeNoteId, topologyNotes]);
  // Membership comes from the stable topology; excerpts and navigation use live content.
  const backlinks = useMemo(() => structuralBacklinks.map((structuralNote) => {
    const note = notes.find((current) => current.id === structuralNote.id) ?? structuralNote;
    return {
      note,
      mention: activeNoteTitle !== undefined ? findMentionLine(note.content, activeNoteTitle) : null,
    };
  }), [activeNoteTitle, notes, structuralBacklinks]);

  return (
    <div className="flex-1 overflow-y-auto noa-panel-scroll noa-edge-fade-y px-bond pb-group pt-item font-ui">
      {!activeNote ? (
        <LinkNoNoteState />
      ) : (
        <>
          <LinkSectionHeader label="Linked from" count={backlinks.length} />
          {backlinks.length > 0 && (
            <div className="space-y-px">
              {backlinks.map(({ note, mention }) => (
                <LinkRow
                  key={note.id}
                  icon={Link}
                  title={note.title}
                  subtitle={linkSubtitle(note, folders)}
                  snippet={mention?.excerpt}
                  onClick={() => onNavigateToNoteById(note.id, mention?.lineIndex)}
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
});
