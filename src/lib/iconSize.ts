/**
 * Every icon is one of these sizes, chosen by its role. The glyphs are drawn on a 16px grid, so sizes between the
 * steps blur their strokes on a 1x display; `nav` accepts that to match its row. Icons in note content are the exception: they take em sizes and follow the reader's font.
 */
export const ICON_SIZE = {
  /** A mark on something else: disclosure chevrons, a tab's close button, controls in a panel header, beside small text. */
  glyph: 12,
  /** The default, so call sites leave `size` out: toolbars, menus, lists, buttons. */
  icon: 16,
  /** Leading icons of the file tree's 28px rows, beside 13px labels. */
  nav: 18,
  /** The one illustration on an otherwise empty screen. */
  hero: 48,
} as const;
