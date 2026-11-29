import type { SelectionRecord } from './api';

function csvCell(value: string | number): string {
  const s = String(value ?? '');
  return `"${s.replaceAll('"', '""')}"`;
}

export function exportSelectionsCsv(selections: SelectionRecord[]): void {
  const headers = [
    'ID',
    'Data (UTC)',
    'Album',
    'Status',
    'Klient',
    'Telegram',
    'Email',
    'Telefon',
    'Instagram',
    'Facebook',
    'Notatka ogólna',
    'Liczba zdjęć',
    'Pliki i notatki',
  ];

  const rows: string[] = [headers.map(csvCell).join(',')];

  for (const sel of selections) {
    const itemsSummary = sel.items
      .map((it) => {
        const name = it.originalName || it.storageName;
        return it.note ? `${name} [${it.note}]` : name;
      })
      .join(' | ');

    rows.push(
      [
        sel.id,
        sel.createdAt,
        sel.albumInternalName || sel.albumSlug,
        sel.status,
        sel.client.name,
        sel.client.telegram,
        sel.client.email,
        sel.client.phone,
        sel.client.instagram,
        sel.client.facebook,
        sel.client.notes,
        sel.items.length,
        itemsSummary,
      ]
        .map(csvCell)
        .join(',')
    );
  }

  const blob = new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `wybory_klientow_${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
