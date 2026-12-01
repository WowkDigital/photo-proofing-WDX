import { api, ApiClientError, setCsrfToken } from '../lib/api';
import { escHtml } from '../lib/dom';
import { icon, renderIcons } from '../lib/icons';
import { themeToggleButtonHtml } from '../lib/theme';

export async function ensureAdminShell(
  root: HTMLElement,
  currentPath: string,
  navigate: (path: string) => void
): Promise<HTMLElement | null> {
  const status = await api.getStatus();
  if (!status.installed) {
    navigate('/');
    return null;
  }

  const me = await api.authMe();
  setCsrfToken(me.csrfToken);

  if (!me.authenticated) {
    root.innerHTML = `
      <div class="flex-1 flex items-center justify-center p-4 relative">
        <div class="absolute top-4 right-4">
          ${themeToggleButtonHtml()}
        </div>
        <div class="w-full max-w-sm bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-6 space-y-5">
          <div class="flex items-center gap-3">
            <div class="p-2.5 bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg">${icon('Lock', 'w-5 h-5')}</div>
            <div>
              <h1 class="text-base font-semibold">Panel Administratora</h1>
              <p class="text-xs text-neutral-500 dark:text-neutral-400">Zaloguj się, aby zarządzać albumami</p>
            </div>
          </div>
          <div id="login-error" class="hidden p-3 text-sm text-red-700 dark:text-red-300 bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800/70 rounded-lg"></div>
          <form id="admin-login-form" data-testid="admin-login-form" class="space-y-3">
            <div>
              <label for="admin-password" class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Hasło administratora</label>
              <div class="relative">
                <input id="admin-password" type="password" required autocomplete="current-password"
                  class="w-full pl-3 pr-10 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg focus:outline-none focus:border-neutral-900 dark:focus:border-neutral-400 focus-visible:ring-2 focus-visible:ring-neutral-900/20 dark:focus-visible:ring-neutral-100/20" />
                <button type="button" id="toggle-pw-vis" aria-label="Pokaż lub ukryj hasło"
                  class="absolute inset-y-0 right-0 px-2.5 flex items-center text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100">
                  <span id="pw-eye-show">${icon('Eye', 'w-4 h-4')}</span>
                  <span id="pw-eye-hide" class="hidden">${icon('EyeOff', 'w-4 h-4')}</span>
                </button>
              </div>
            </div>
            <button id="login-submit" data-testid="admin-login-submit" type="submit"
              class="w-full py-2 px-4 text-sm font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200 inline-flex items-center justify-center gap-2">
              ${icon('LogIn', 'w-4 h-4')}
              Zaloguj
            </button>
          </form>
          <div class="pt-3 border-t border-neutral-200 dark:border-neutral-800 text-center">
            <a href="/" data-nav="/" class="text-xs text-neutral-500 dark:text-neutral-400 hover:text-neutral-900 dark:hover:text-neutral-100">
              ← Wróć na stronę główną
            </a>
          </div>
        </div>
      </div>
    `;
    renderIcons();

    const form = root.querySelector<HTMLFormElement>('#admin-login-form');
    const pwInput = root.querySelector<HTMLInputElement>('#admin-password');
    const errBox = root.querySelector<HTMLDivElement>('#login-error');
    const submitBtn = root.querySelector<HTMLButtonElement>('#login-submit');
    const togglePwBtn = root.querySelector<HTMLButtonElement>('#toggle-pw-vis');
    const eyeShow = root.querySelector<HTMLElement>('#pw-eye-show');
    const eyeHide = root.querySelector<HTMLElement>('#pw-eye-hide');
    togglePwBtn?.addEventListener('click', () => {
      if (!pwInput) return;
      const isPw = pwInput.type === 'password';
      pwInput.type = isPw ? 'text' : 'password';
      eyeShow?.classList.toggle('hidden', isPw);
      eyeHide?.classList.toggle('hidden', !isPw);
    });
    pwInput?.focus();

    form?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!pwInput || !errBox || !submitBtn) return;
      errBox.classList.add('hidden');
      submitBtn.disabled = true;
      try {
        const res = await api.login(pwInput.value);
        setCsrfToken(res.csrfToken);
        navigate(currentPath);
      } catch (err) {
        errBox.textContent = err instanceof ApiClientError ? err.message : 'Błąd logowania.';
        errBox.classList.remove('hidden');
        submitBtn.disabled = false;
      }
    });
    return null;
  }

  const navItems = [
    { href: '/admin', label: 'Albumy', ico: 'LayoutGrid', testId: 'nav-albums' },
    { href: '/admin/vault', label: 'Sejf kluczy', ico: 'KeyRound', testId: 'nav-vault' },
    { href: '/admin/tokens', label: 'Tokeny API', ico: 'Terminal', testId: 'nav-tokens' },
    { href: '/admin/settings', label: 'Ustawienia', ico: 'Settings', testId: 'nav-settings' },
  ];

  const isActive = (href: string): boolean => {
    if (href === '/admin') {
      return currentPath === '/admin' || currentPath.startsWith('/admin/albums');
    }
    return currentPath === href;
  };

  root.innerHTML = `
    <div class="min-h-screen flex flex-col">
      <header class="bg-white dark:bg-neutral-900 border-b border-neutral-200 dark:border-neutral-800 sticky top-0 z-30">
        <div class="max-w-6xl mx-auto px-4 h-14 flex items-center justify-between gap-4">
          <div class="flex items-center gap-6 overflow-x-auto">
            <a href="/admin" data-nav="/admin" class="inline-flex items-center gap-2 font-semibold text-sm shrink-0">
              ${icon('Camera', 'w-4 h-4')}
              <span>Photo Proofing v2</span>
            </a>
            <nav class="flex items-center gap-1">
              ${navItems
                .map(
                  (item) => `
                <a href="${escHtml(item.href)}" data-nav="${escHtml(item.href)}" data-testid="${escHtml(item.testId)}"
                  class="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium shrink-0 ${
                    isActive(item.href)
                      ? 'bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900'
                      : 'text-neutral-600 dark:text-neutral-400 hover:bg-neutral-100 dark:hover:bg-neutral-800 hover:text-neutral-900 dark:hover:text-neutral-100'
                  }">
                  ${icon(item.ico, 'w-3.5 h-3.5')}
                  <span>${escHtml(item.label)}</span>
                </a>`
                )
                .join('')}
            </nav>
          </div>
          <div class="flex items-center gap-2 shrink-0">
            ${themeToggleButtonHtml()}
            <button id="admin-logout-btn" data-testid="admin-logout-btn" type="button"
              class="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium text-neutral-600 dark:text-neutral-300 hover:text-neutral-900 dark:hover:text-neutral-100 border border-neutral-200 dark:border-neutral-700 rounded-lg hover:bg-neutral-100 dark:hover:bg-neutral-800 shrink-0">
              ${icon('LogOut', 'w-3.5 h-3.5')}
              <span>Wyloguj</span>
            </button>
          </div>
        </div>
      </header>
      <main id="admin-content" class="flex-1 max-w-6xl w-full mx-auto px-4 py-6"></main>
    </div>
  `;
  renderIcons();

  root.querySelector('#admin-logout-btn')?.addEventListener('click', async () => {
    try {
      await api.logout();
    } finally {
      navigate('/admin');
    }
  });

  return root.querySelector<HTMLElement>('#admin-content');
}
