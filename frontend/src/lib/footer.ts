import './wowk-digital-footer.js';
import { getTheme } from './theme';

export function mountAppFooter(): void {
  const mount = document.getElementById('wowk-footer-mount');
  if (!mount || !window.WowkDigitalFooter) return;

  const result = window.WowkDigitalFooter.init({
    siteName: 'Photo Proofing v2',
    container: '#wowk-footer-mount',
    brandName: 'Wowk Digital',
    brandUrl: 'https://github.com/WowkDigital',
    showHubLink: true,
    hubUrl: 'https://wowkdigital.github.io/WD_HUB/',
    theme: getTheme(),
  });

  const existingMeta = result.element.querySelector('[data-app-version-meta]');
  if (existingMeta) existingMeta.remove();

  const metaEl = document.createElement('div');
  metaEl.setAttribute('data-app-version-meta', '1');
  metaEl.className = 'wowk-footer__copyright';
  metaEl.style.marginTop = '4px';
  metaEl.style.opacity = '0.8';
  metaEl.textContent = `Wersja ${__APP_VERSION__} • Ostatnia modyfikacja: ${__APP_BUILD_TIME__}`;
  result.element.appendChild(metaEl);
}
