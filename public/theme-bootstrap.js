(function applyInitialTheme() {
  try {
    var settings = JSON.parse(localStorage.getItem('app-settings') || '{}');
    var theme = (settings.appearance && settings.appearance.theme) || 'system';
    var isDark = theme === 'dark'
      || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    var root = document.documentElement;
    if (isDark) {
      root.setAttribute('data-theme', 'dark');
      root.style.backgroundColor = '#2D2D2B';
    } else {
      root.style.backgroundColor = '#F9F9F7';
    }
  } catch {
    // ThemeInjector will apply the validated setting once React starts.
  }
})();
