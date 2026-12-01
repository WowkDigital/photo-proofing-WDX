import { api, ApiClientError, type ApiTokenRecord } from '../lib/api';
import { copyToClipboard, escHtml, formatUtcDate } from '../lib/dom';
import { icon, renderIcons } from '../lib/icons';

export async function renderAdminTokens(container: HTMLElement): Promise<void> {
  container.innerHTML = `<div class="text-sm text-neutral-500 dark:text-neutral-400">Ładowanie tokenów API...</div>`;

  const data = await api.listTokens();
  let tokens: ApiTokenRecord[] = data.tokens;
  const allowedScopes = data.allowedScopes;
  let newlyCreatedToken: string | null = null;

  const render = (banner = ''): void => {
    container.innerHTML = `
      <div class="space-y-6">
        <div>
          <h1 class="text-xl font-semibold">Tokeny API (Bearer dla MCP / AI Companion)</h1>
          <p class="text-xs text-neutral-500 dark:text-neutral-400">Używaj tokenów do automatycznego uploadu z laptopa, synchronizacji tagów AI oraz odczytu wyborów przez serwer MCP.</p>
        </div>

        <div class="${banner ? '' : 'hidden'} p-3 text-sm bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-lg">${escHtml(banner)}</div>

        ${
          newlyCreatedToken
            ? `<div class="p-4 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-xl space-y-2">
                 <div class="text-xs font-semibold text-emerald-900 dark:text-emerald-200">Nowy token wygenerowany — skopiuj go teraz (nie będzie pokazany ponownie):</div>
                 <div class="flex items-center gap-2">
                   <code data-testid="new-token-value" class="flex-1 p-2 bg-white dark:bg-neutral-950 border border-emerald-200 dark:border-emerald-800/70 rounded text-xs font-mono break-all">${escHtml(newlyCreatedToken)}</code>
                   <button id="copy-new-token" type="button" class="px-3 py-2 text-xs font-medium bg-emerald-700 text-white rounded-lg hover:bg-emerald-800 inline-flex items-center gap-1">
                     ${icon('Copy', 'w-3.5 h-3.5')} Kopiuj
                   </button>
                 </div>
               </div>`
            : ''
        }

        <form id="create-token-form" data-testid="create-token-form" class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl p-4 space-y-3">
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div>
              <label class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Nazwa tokena *</label>
              <input name="name" type="text" required placeholder="np. Laptop RTX 5070 MCP"
                class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
            </div>
            <div>
              <label class="block text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1">Data wygaśnięcia (opcjonalna)</label>
              <input name="expiresAt" type="date" class="w-full px-3 py-2 text-sm bg-white dark:bg-neutral-950 border border-neutral-300 dark:border-neutral-700 rounded-lg" />
            </div>
          </div>
          <div>
            <div class="text-xs font-medium text-neutral-700 dark:text-neutral-300 mb-1.5">Uprawnienia (scopes) *</div>
            <div class="flex flex-wrap gap-2">
              ${allowedScopes
                .map(
                  (scope) => `
                <label class="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs border border-neutral-200 dark:border-neutral-700 rounded-lg bg-neutral-50 dark:bg-neutral-800 cursor-pointer">
                  <input type="checkbox" name="scopes" value="${escHtml(scope)}" ${scope !== '*' ? 'checked' : ''} />
                  <code>${escHtml(scope)}</code>
                </label>`
                )
                .join('')}
            </div>
          </div>
          <button type="submit" class="px-4 py-2 text-xs font-medium bg-neutral-900 dark:bg-neutral-100 text-white dark:text-neutral-900 rounded-lg hover:bg-neutral-800 dark:hover:bg-neutral-200 inline-flex items-center gap-1.5">
            ${icon('Plus', 'w-4 h-4')}
            Utwórz token
          </button>
        </form>

        <div class="bg-white dark:bg-neutral-900 border border-neutral-200 dark:border-neutral-800 rounded-xl overflow-hidden">
          ${
            tokens.length === 0
              ? `<div class="p-8 text-center text-sm text-neutral-500 dark:text-neutral-400">Brak utworzonych tokenów.</div>`
              : `<div class="divide-y divide-neutral-200 dark:divide-neutral-800">
                  ${tokens
                    .map(
                      (tok) => `
                    <div class="p-4 flex flex-wrap items-center justify-between gap-3">
                      <div class="space-y-1">
                        <div class="flex items-center gap-2">
                          <span class="font-medium text-sm">${escHtml(tok.name)}</span>
                          <code class="text-xs text-neutral-500 dark:text-neutral-400">${escHtml(tok.tokenPrefix)}...</code>
                          ${
                            tok.revokedAt
                              ? `<span class="px-2 py-0.5 text-[11px] bg-red-100 dark:bg-red-900/50 text-red-700 dark:text-red-300 rounded">Unieważniony</span>`
                              : `<span class="px-2 py-0.5 text-[11px] bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 rounded">Aktywny</span>`
                          }
                        </div>
                        <div class="text-xs text-neutral-500 dark:text-neutral-400">
                          Uprawnienia: ${tok.scopes.map((s) => `<code class="mr-1">${escHtml(s)}</code>`).join('')}
                        </div>
                        <div class="text-[11px] text-neutral-400 dark:text-neutral-500">
                          Utworzono: ${escHtml(formatUtcDate(tok.createdAt))} • Ostatnio użyty: ${escHtml(formatUtcDate(tok.lastUsedAt))}
                        </div>
                      </div>
                      ${
                        !tok.revokedAt
                          ? `<button type="button" data-revoke-token="${tok.id}"
                               class="px-3 py-1.5 text-xs border border-red-200 dark:border-red-800/70 text-red-700 dark:text-red-300 rounded-lg hover:bg-red-50 dark:hover:bg-red-950/50 inline-flex items-center gap-1">
                               ${icon('Trash2', 'w-3.5 h-3.5')} Unieważnij
                             </button>`
                          : ''
                      }
                    </div>`
                    )
                    .join('')}
                </div>`
          }
        </div>
      </div>
    `;
    renderIcons();

    container.querySelector('#copy-new-token')?.addEventListener('click', async () => {
      if (!newlyCreatedToken) return;
      await copyToClipboard(newlyCreatedToken);
      render('Skopiowano token do schowka.');
    });

    container.querySelector<HTMLFormElement>('#create-token-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const form = e.currentTarget as HTMLFormElement;
      const fd = new FormData(form);
      const name = String(fd.get('name') ?? '').trim();
      const expiresAtRaw = String(fd.get('expiresAt') ?? '').trim();
      const scopes = fd.getAll('scopes').map(String);

      try {
        const created = await api.createToken({
          name,
          scopes,
          expiresAt: expiresAtRaw ? `${expiresAtRaw}T23:59:59Z` : null,
        });
        newlyCreatedToken = created.token;
        const refreshed = await api.listTokens();
        tokens = refreshed.tokens;
        render('Utworzono nowy token API.');
      } catch (err) {
        render(err instanceof ApiClientError ? err.message : 'Błąd tworzenia tokena.');
      }
    });

    container.querySelectorAll<HTMLButtonElement>('[data-revoke-token]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = Number(btn.dataset.revokeToken);
        if (!confirm('Unieważnić ten token API?')) return;
        try {
          await api.revokeToken(id);
          const refreshed = await api.listTokens();
          tokens = refreshed.tokens;
          render('Token został unieważniony.');
        } catch (err) {
          render(err instanceof ApiClientError ? err.message : 'Błąd unieważniania tokena.');
        }
      });
    });
  };

  render();
}
