// Shared by the Reading view (PreviewPane) and Live Preview (livePreview.ts, the editor theme).
// Three tones, drawn from the app palette (ink / gold / coral) rather than a
// per-type colour scale. Backgrounds are tints of the tone itself, so a callout
// never introduces a hue the rest of the app doesn't already use. The gold and
// coral get a lightened variant for dark mode, where the light-mode value fails
// against #2D2D2B.
export const CALLOUT_TONES = {
  neutral: { light: '#2D2D2B', dark: '#F0EFEC', lightBg: 'rgba(45,45,43,0.04)',   darkBg: 'rgba(249,249,247,0.05)' },
  warn:    { light: '#A26721', dark: '#C9913F', lightBg: 'rgba(162,103,33,0.07)', darkBg: 'rgba(201,145,63,0.09)'  },
  alert:   { light: '#CC7D5E', dark: '#D8907A', lightBg: 'rgba(204,125,94,0.08)', darkBg: 'rgba(216,144,122,0.10)' },
} as const;

// Callout type config — type names match Obsidian's callout spec
// https://help.obsidian.md/Editing+and+formatting/Callouts
// Icons are single-colour glyphs; emoji would be the only colour glyphs in the app.
export const CALLOUT_TYPES: Record<string, { tone: keyof typeof CALLOUT_TONES; icon: string; label: string }> = {
  NOTE:      { tone: 'neutral', icon: 'ℹ', label: 'Note' },
  INFO:      { tone: 'neutral', icon: 'ℹ', label: 'Info' },
  TIP:       { tone: 'neutral', icon: '✦', label: 'Tip' },
  HINT:      { tone: 'neutral', icon: '✦', label: 'Hint' },
  SUCCESS:   { tone: 'neutral', icon: '✓', label: 'Success' },
  CHECK:     { tone: 'neutral', icon: '✓', label: 'Check' },
  DONE:      { tone: 'neutral', icon: '✓', label: 'Done' },
  WARNING:   { tone: 'warn',    icon: '⚠', label: 'Warning' },
  WARN:      { tone: 'warn',    icon: '⚠', label: 'Warning' },
  ATTENTION: { tone: 'warn',    icon: '⚠', label: 'Attention' },
  CAUTION:   { tone: 'warn',    icon: '⚠', label: 'Caution' },
  IMPORTANT: { tone: 'alert',   icon: '★', label: 'Important' },
  DANGER:    { tone: 'alert',   icon: '‼', label: 'Danger' },
  ERROR:     { tone: 'alert',   icon: '✖', label: 'Error' },
  BUG:       { tone: 'alert',   icon: '⊗', label: 'Bug' },
  EXAMPLE:   { tone: 'neutral', icon: '▤', label: 'Example' },
  QUOTE:     { tone: 'neutral', icon: '❝', label: 'Quote' },
  CITE:      { tone: 'neutral', icon: '❝', label: 'Cite' },
  QUESTION:  { tone: 'neutral', icon: '?', label: 'Question' },
  FAQ:       { tone: 'neutral', icon: '?', label: 'FAQ' },
  HELP:      { tone: 'neutral', icon: '?', label: 'Help' },
  ABSTRACT:  { tone: 'neutral', icon: '≡', label: 'Abstract' },
  SUMMARY:   { tone: 'neutral', icon: '≡', label: 'Summary' },
  TLDR:      { tone: 'neutral', icon: '≡', label: 'TL;DR' },
  TODO:      { tone: 'neutral', icon: '☑', label: 'Todo' },
};
