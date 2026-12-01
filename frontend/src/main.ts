import './style.css';
import { initTheme, toggleTheme } from './lib/theme';
import { mountAppFooter } from './lib/footer';
import { ensureAdminShell } from './views/AdminLayout';
import { renderAdminAlbums } from './views/AdminAlbumsView';
import { renderAdminAlbumDetail } from './views/AdminAlbumDetailView';
import { renderAdminVault } from './views/AdminVaultView';
import { renderAdminTokens } from './views/AdminTokensView';
import { renderAdminSettings } from './views/AdminSettingsView';
import { renderClientAlbum } from './views/ClientAlbumView';
import { renderSetupOrLanding } from './views/SetupView';

const appRootEl = document.querySelector<HTMLElement>('#app');
if (!appRootEl) {
  throw new Error('Brak elementu #app');
}
const appRoot: HTMLElement = appRootEl;

let activeCleanup: (() => void) | null = null;

let lastRouteKey = window.location.pathname + window.location.search;

function navigate(target: string): void {
  if (target !== window.location.pathname + window.location.search + window.location.hash) {
    window.history.pushState(null, '', target);
  }
  lastRouteKey = window.location.pathname + window.location.search;
  void renderRoute();
}

async function renderRoute(): Promise<void> {
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }

  const url = new URL(window.location.href);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const slugParam = url.searchParams.get('s');

  if (path === '/' && slugParam) {
    activeCleanup = await renderClientAlbum(appRoot, slugParam);
    return;
  }

  const albumMatch = path.match(/^\/album\/([a-zA-Z0-9_-]{1,128})$/);
  if (albumMatch) {
    activeCleanup = await renderClientAlbum(appRoot, albumMatch[1]);
    return;
  }

  if (path === '/admin' || path.startsWith('/admin/')) {
    const content = await ensureAdminShell(appRoot, path, navigate);
    if (!content) return;

    if (path === '/admin') {
      activeCleanup = await renderAdminAlbums(content, navigate);
      return;
    }

    const detailMatch = path.match(/^\/admin\/albums\/(\d+)$/);
    if (detailMatch) {
      activeCleanup = await renderAdminAlbumDetail(content, Number(detailMatch[1]), navigate);
      return;
    }

    if (path === '/admin/vault') {
      await renderAdminVault(content);
      return;
    }

    if (path === '/admin/tokens') {
      await renderAdminTokens(content);
      return;
    }

    if (path === '/admin/settings') {
      await renderAdminSettings(content);
      return;
    }

    navigate('/admin');
    return;
  }

  await renderSetupOrLanding(appRoot, navigate);
}

document.addEventListener('click', (e) => {
  const target = e.target as HTMLElement | null;
  if (target?.closest('[data-theme-toggle]')) {
    toggleTheme();
    mountAppFooter();
    return;
  }
  const anchor = target?.closest<HTMLAnchorElement>('a[data-nav]');
  if (!anchor) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigate(anchor.dataset.nav || anchor.getAttribute('href') || '/');
});

window.addEventListener('popstate', () => {
  const nextRouteKey = window.location.pathname + window.location.search;
  if (nextRouteKey === lastRouteKey) return;
  lastRouteKey = nextRouteKey;
  void renderRoute();
});

initTheme();
mountAppFooter();
void renderRoute();
