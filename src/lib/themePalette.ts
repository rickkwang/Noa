// The app's surface colours for code that needs a literal (Electron window colour, inline SVG, canvas). index.css holds the
// same values as CSS variables, and public/theme-bootstrap.js restates primary; tests keep all three in sync.
export const THEME_SURFACES = {
  light: {
    primary: '#F9F9F7',
    secondary: '#F6F6F4',
    sidebar: '#F8F8F6',
    sidebarMaterial: '#F7F7F5',
    // Row highlight; moves with the floor so it stays distinct from it.
    sidebarRaised: '#ECEBE8',
    // Right-column cards and the graph canvas.
    card: '#FFFFFF',
  },
  dark: {
    primary: '#2D2D2B',
    secondary: '#252523',
    sidebar: '#323230',
    sidebarMaterial: '#3B3B39',
    sidebarRaised: 'rgba(249,249,247,0.08)',
    card: '#353533',
  },
} as const;

type ThemeSurfaces = (typeof THEME_SURFACES)[keyof typeof THEME_SURFACES];

export const themeSurfaces = (isDark: boolean): ThemeSurfaces =>
  isDark ? THEME_SURFACES.dark : THEME_SURFACES.light;
