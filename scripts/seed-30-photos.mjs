import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

function encryptBytes(rawKey, plainBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', rawKey, iv);
  const enc = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, enc, tag]);
}

function generateFixturesWithPhp(outDir, count) {
  const phpCode = `
    $outDir = $argv[1];
    $count = (int)$argv[2];
    function hsvToRgb($h, $s, $v) {
      $c = $v * $s;
      $x = $c * (1 - abs(fmod($h / 60.0, 2) - 1));
      $m = $v - $c;
      if ($h < 60) { $r=$c; $g=$x; $b=0; }
      elseif ($h < 120) { $r=$x; $g=$c; $b=0; }
      elseif ($h < 180) { $r=0; $g=$c; $b=$x; }
      elseif ($h < 240) { $r=0; $g=$x; $b=$c; }
      elseif ($h < 300) { $r=$x; $g=0; $b=$c; }
      else { $r=$c; $g=0; $b=$x; }
      return [(int)(($r+$m)*255), (int)(($g+$m)*255), (int)(($b+$m)*255)];
    }
    for ($i = 1; $i <= $count; $i++) {
      $hue = (($i - 1) * (360.0 / max(1, $count)));
      [$r, $g, $b] = hsvToRgb($hue, 0.65, 0.72);
      [$r2, $g2, $b2] = hsvToRgb(fmod($hue + 150, 360), 0.75, 0.85);
      $im = imagecreatetruecolor(1600, 1066);
      $bg = imagecolorallocate($im, $r, $g, $b);
      $acc = imagecolorallocate($im, $r2, $g2, $b2);
      $dark = imagecolorallocate($im, 18, 18, 22);
      $white = imagecolorallocate($im, 255, 255, 255);
      imagefilledrectangle($im, 0, 0, 1600, 1066, $bg);
      imagefilledellipse($im, 350 + (($i * 73) % 900), 280 + (($i * 59) % 500), 420, 420, $acc);
      imagefilledrectangle($im, 0, 920, 1600, 1066, $dark);
      $num = str_pad((string)$i, 3, '0', STR_PAD_LEFT);
      $label = "PHOTO #$num / $count   |   IMG_$num.jpg";
      imagestring($im, 5, 60, 985, $label, $white);
      $mainPath = $outDir . DIRECTORY_SEPARATOR . "IMG_{$num}_main.jpg";
      $thumbPath = $outDir . DIRECTORY_SEPARATOR . "IMG_{$num}_thumb.jpg";
      imagejpeg($im, $mainPath, 88);
      $thumb = imagescale($im, 400, 267);
      imagejpeg($thumb, $thumbPath, 78);
    }
  `;
  execFileSync('php', ['-r', phpCode, outDir, String(count)], { stdio: 'pipe' });
}

export async function seedAlbumWithPhotos({
  baseUrl = 'http://127.0.0.1:8081',
  adminPassword = 'admin12345',
  albumName = 'Test Wydajnosci - 30 zdjec',
  publicTitle = 'Galeria Testowa (30 zdjec)',
  count = 30,
} = {}) {
  let cookie = '';
  let csrf = '';

  const apiReq = async (method, route, { json, formData } = {}) => {
    const headers = {};
    if (cookie) headers['Cookie'] = cookie;
    if (csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      headers['X-CSRF-Token'] = csrf;
    }
    let body;
    if (json !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (formData !== undefined) {
      body = formData;
    }

    const res = await fetch(`${baseUrl}${route}`, { method, headers, body });
    const setCookies = res.headers.getSetCookie?.() ?? [];
    for (const c of setCookies) {
      const pair = c.split(';')[0];
      if (pair) cookie = pair;
    }
    const text = await res.text();
    const data = text ? JSON.parse(text) : null;
    if (data?.csrfToken) csrf = data.csrfToken;
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} on ${method} ${route}: ${text}`);
    }
    return data;
  };

  const status = await apiReq('GET', '/api/v1/system/status');
  if (!status.installed) {
    await apiReq('POST', '/api/v1/system/setup', {
      json: { galleryTitle: 'Photo Proofing v2', adminPassword },
    });
  }

  await apiReq('GET', '/api/v1/auth/me');
  await apiReq('POST', '/api/v1/auth/login', { json: { password: adminPassword } });

  const { album } = await apiReq('POST', '/api/v1/albums', {
    json: { internalName: albumName, publicTitle, password: null },
  });

  const rawKey = crypto.randomBytes(32);
  const keyBase64 = rawKey.toString('base64');
  const keyHash = crypto.createHash('sha256').update(keyBase64, 'utf8').digest('hex');

  await apiReq('POST', '/api/v1/vault', { json: { key: keyBase64 } });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-v2-seed-'));
  try {
    generateFixturesWithPhp(tmpDir, count);

    let cursor = 1;
    const worker = async () => {
      while (cursor <= count) {
        const idx = cursor++;
        const num = String(idx).padStart(3, '0');
        const originalName = `IMG_${num}.jpg`;
        const mainBuf = fs.readFileSync(path.join(tmpDir, `IMG_${num}_main.jpg`));
        const thumbBuf = fs.readFileSync(path.join(tmpDir, `IMG_${num}_thumb.jpg`));
        const takenAt = `2026-11-29T06:${String(Math.floor(idx / 60)).padStart(2, '0')}:${String(idx % 60).padStart(2, '0')}Z`;

        const mainEnc = encryptBytes(rawKey, mainBuf);
        const thumbEnc = encryptBytes(rawKey, thumbBuf);
        const metaEnc = encryptBytes(
          rawKey,
          Buffer.from(
            JSON.stringify({
              originalName,
              takenAt,
              tags: [],
              caption: '',
              quality: null,
              group: null,
            }),
            'utf8'
          )
        ).toString('base64');

        const form = new FormData();
        form.append('main', new Blob([mainEnc], { type: 'application/octet-stream' }), 'main.enc');
        form.append('thumb', new Blob([thumbEnc], { type: 'application/octet-stream' }), 'thumb.enc');
        form.append('encrypted_meta', metaEnc);
        form.append('encryption_key_hash', keyHash);
        form.append('taken_at', takenAt);
        form.append('sort_order', String(idx));

        await apiReq('POST', `/api/v1/albums/${album.id}/photos`, { formData: form });
      }
    };

    await Promise.all([worker(), worker(), worker()]);

    return {
      albumId: album.id,
      slug: album.slug,
      key: keyBase64,
      shareUrl: `${baseUrl}/album/${album.slug}#${keyBase64}`,
      adminUrl: `${baseUrl}/admin/albums/${album.id}`,
      uploadedCount: count,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isCli) {
  const result = await seedAlbumWithPhotos({
    baseUrl: process.env.BASE_URL || 'http://127.0.0.1:8081',
    adminPassword: process.env.ADMIN_PASSWORD || 'admin12345',
    count: Number(process.env.COUNT || '30'),
  });
  console.log(JSON.stringify(result, null, 2));
}
