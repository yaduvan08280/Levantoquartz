// ============================================================
//  Mono Sheets — spreadsheet themes (Format -> Theme, and scripts'
//  SpreadsheetTheme). wb.theme is null for Standard, else
//  { font, colors: { TEXT, BACKGROUND, ACCENT1..6, HYPERLINK } }.
//  A cell colour of "theme:ACCENT1" follows the theme.
// ============================================================
export const THEME_TYPES = ['TEXT', 'BACKGROUND', 'ACCENT1', 'ACCENT2', 'ACCENT3', 'ACCENT4', 'ACCENT5', 'ACCENT6', 'HYPERLINK'];
// Google Sheets' "Standard" theme.
export const STANDARD_THEME = { name: 'Standard', font: 'Arial', colors: { TEXT: '#000000', BACKGROUND: '#ffffff', ACCENT1: '#4285f4', ACCENT2: '#ea4335', ACCENT3: '#fbbc04', ACCENT4: '#34a853', ACCENT5: '#ff6d01', ACCENT6: '#46bdc6', HYPERLINK: '#1155cc' } };
/** The effective theme: the workbook's settings over Standard. */
export function themeOf(wb) {
  const t = wb && wb.theme;
  return { name: (t && t.name) || 'Standard', font: (t && t.font) || STANDARD_THEME.font, colors: { ...STANDARD_THEME.colors, ...((t && t.colors) || {}) } };
}
/** "theme:ACCENT1" -> its colour in this workbook; anything else unchanged. */
export function resolveColor(wb, c) {
  if (typeof c !== 'string' || !c.startsWith('theme:')) return c;
  return themeOf(wb).colors[c.slice(6)] || null;
}
export const accentPalette = (wb) => { const c = themeOf(wb).colors; return [c.ACCENT1, c.ACCENT2, c.ACCENT3, c.ACCENT4, c.ACCENT5, c.ACCENT6]; };
