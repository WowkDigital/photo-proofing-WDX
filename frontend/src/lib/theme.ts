import { icon } from './icons';

export type Theme = 'dark' | 'light';

const THEME_STORAGE_KEY = 'pp_v2_theme';

export function getTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return saved === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function applyTheme(theme: Theme): void {
  document.documentElement.classList.toggle('dark', theme === 'dark');
}

export function setTheme(theme: Theme): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage quota / privacy mode errors
  }
  applyTheme(theme);
}

export function toggleTheme(): Theme {
  const next: Theme = getTheme() === 'dark' ? 'light' : 'dark';
  setTheme(next);
  return next;
}

export function initTheme(): Theme {
  const theme = getTheme();
  applyTheme(theme);
  return theme;
}

export function themeToggleButtonHtml(extraClass = ''): string {
  return `
    <button type="button" data-theme-toggle data-testid="theme-toggle"
      aria-label="Przełącz motyw (jasny / ciemny)" title="Przełącz motyw (jasny / ciemny)"
      class="inline-flex items-center justify-center p-2 text-xs font-medium text-neutral-600 hover:text-neutral-900 border border-neutral-200 rounded-lg hover:bg-neutral-100 dark:text-neutral-300 dark:hover:text-neutral-100 dark:border-neutral-700 dark:hover:bg-neutral-800 shrink-0 ${extraClass}">
      <span class="hidden dark:inline-flex">${icon('Sun', 'w-4 h-4')}</span>
      <span class="inline-flex dark:hidden">${icon('Moon', 'w-4 h-4')}</span>
    </button>
  `;
}
