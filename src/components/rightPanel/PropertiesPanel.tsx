import { memo } from 'react';
import { useNoteProperties } from '../../hooks/useNoteProperties';
import { buildLinkIndex, resolveLinkTarget } from '../../lib/noteUtils';
import { Folder, Note } from '../../types';
import { PropertiesBlock } from '../editor/PropertiesBlock';

interface PropertiesPanelProps {
  activeNote?: Note;
  notes: Note[];
  folders?: Folder[];
  onNavigateToNoteById?: (id: string) => void;
  onUpdateNote?: (content: string) => void;
  onFrontmatterChange?: (rawFrontmatter: string | undefined) => void;
  /** Editor font size, so properties read at the same size here as under the note title. */
  fontSize?: number;
}

// Same editor as the one under the note title, so both stay in sync and write through the same paths.
export const PropertiesPanel = memo(function PropertiesPanel({ activeNote, notes, folders, onNavigateToNoteById, onUpdateNote, onFrontmatterChange, fontSize }: PropertiesPanelProps) {
  const { frontmatter, onChange, canWrite, getSuggestions } = useNoteProperties(activeNote, notes, {
    onUpdate: onUpdateNote,
    onFrontmatterChange,
  });

  if (!activeNote || !frontmatter) {
    return (
      <div className="flex-1 overflow-y-auto noa-panel-scroll px-group pb-group pt-item">
        <div className="noa-hint-in text-xs font-ui text-center py-page text-ink-solid-muted">No note selected</div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto noa-panel-scroll noa-edge-fade-y px-group pb-group pt-item" style={fontSize ? { fontSize: `${fontSize}px` } : undefined}>
      <PropertiesBlock
        compact
        block={frontmatter.block}
        readOnly={!canWrite}
        onChange={onChange}
        getSuggestions={getSuggestions}
        onOpenLink={onNavigateToNoteById ? (target) => {
          const id = resolveLinkTarget(target.split('#')[0].trim(), buildLinkIndex(notes, folders ?? []), activeNote.folder);
          if (id) onNavigateToNoteById(id);
        } : undefined}
      />
    </div>
  );
});
