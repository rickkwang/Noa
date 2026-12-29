import { useDialogKeyboard } from '../hooks/useDialogKeyboard';
import { applyTemplate, builtinTemplates, type Template } from '../lib/templates';

interface TemplatePickerDialogProps {
  noteTitle: string;
  dateFormat: string;
  userTemplates: Template[];
  onApply: (content: string) => void;
  onClose: () => void;
}

export default function TemplatePickerDialog({
  noteTitle,
  dateFormat,
  userTemplates,
  onApply,
  onClose,
}: TemplatePickerDialogProps) {
  const { dialogRef, onKeyDown } = useDialogKeyboard(onClose);
  const allTemplates = [...builtinTemplates, ...userTemplates];
  return (
    <div className="fixed inset-0 z-dialog bg-scrim flex items-center justify-center px-surface" onClick={onClose}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Choose template" tabIndex={-1} onKeyDown={onKeyDown} className="outline-none w-full max-w-sm bg-page shadow-dialog slide-down rounded-dialog overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <div className="border-b-[0.5px] border-divider px-surface py-group bg-raised flex items-center justify-between">
          <div>
            <div className="text-sm text-ink font-bold">Choose template</div>
          </div>
          <button aria-label="Close template picker" onClick={onClose} className="text-ink-faint hover:text-ink text-lg leading-none noa-press">×</button>
        </div>
        <div className="p-surface space-y-item max-h-80 overflow-y-auto [scrollbar-gutter:stable]">
          {allTemplates.map(t => (
            <button
              key={t.id}
              onClick={() => {
                if (t.id !== 'blank') {
                  onApply(applyTemplate(t, noteTitle, dateFormat));
                }
                onClose();
              }}
              className="w-full text-left border border-divider rounded-md px-group py-item bg-page hover:bg-wash"
            >
              <div className="text-sm font-bold text-ink">{t.name}</div>
              {t.content && (
                <div className="text-xs text-ink-faint mt-bond truncate">{t.content.slice(0, 60)}{t.content.length > 60 ? '…' : ''}</div>
              )}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
