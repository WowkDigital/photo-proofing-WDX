import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const v2Root = path.resolve(__dirname, '..');
const publicRoot = path.join(v2Root, 'public');
const routerScript = path.join(publicRoot, 'router.php');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForServer(baseUrl) {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`${baseUrl}/api/v1/system/status`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('PHP test server did not start in time');
}

class HttpClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = '';
    this.csrf = '';
  }

  async request(method, route, { json, formData, headers = {}, bearer } = {}) {
    const reqHeaders = { ...headers };
    if (this.cookie) reqHeaders['Cookie'] = this.cookie;
    if (bearer) {
      reqHeaders['Authorization'] = `Bearer ${bearer}`;
    } else if (this.csrf && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
      if (!('X-CSRF-Token' in reqHeaders)) {
        reqHeaders['X-CSRF-Token'] = this.csrf;
      }
    }

    let body;
    if (json !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      body = JSON.stringify(json);
    } else if (formData !== undefined) {
      body = formData;
    }

    const res = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers: reqHeaders,
      body,
    });

    const setCookie = res.headers.getSetCookie?.() ?? [];
    for (const c of setCookie) {
      const pair = c.split(';')[0];
      if (pair) this.cookie = pair;
    }

    const contentType = res.headers.get('content-type') || '';
    const buf = Buffer.from(await res.arrayBuffer());
    let data = null;
    if (contentType.includes('application/json') && buf.length > 0) {
      data = JSON.parse(buf.toString('utf8'));
    }

    if (data?.csrfToken) {
      this.csrf = data.csrfToken;
    }

    return { status: res.status, headers: res.headers, data, buf };
  }
}

function makeEncryptedBlob(rawKey, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', rawKey, iv);
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, enc, tag]);
}

function makeKeyPair() {
  const raw = crypto.randomBytes(32);
  const base64 = raw.toString('base64');
  const hex = raw.toString('hex');
  const url64 = raw.toString('base64url');
  const hash = crypto.createHash('sha256').update(base64, 'utf8').digest('hex');
  return { raw, base64, hex, url64, hash };
}

function buildUploadForm(keyPair, metaObj, rawImageByte = 0x41) {
  const metaJson = Buffer.from(JSON.stringify(metaObj), 'utf8');
  const encryptedMeta = makeEncryptedBlob(keyPair.raw, metaJson).toString('base64');
  const mainEnc = makeEncryptedBlob(keyPair.raw, Buffer.alloc(128, rawImageByte));
  const thumbEnc = makeEncryptedBlob(keyPair.raw, Buffer.alloc(64, rawImageByte));

  const form = new FormData();
  form.append('main', new Blob([mainEnc], { type: 'application/octet-stream' }), 'main.enc');
  form.append('thumb', new Blob([thumbEnc], { type: 'application/octet-stream' }), 'thumb.enc');
  form.append('encrypted_meta', encryptedMeta);
  form.append('encryption_key_hash', keyPair.hash);
  if (metaObj.takenAt) {
    form.append('taken_at', metaObj.takenAt);
  }
  return { form, mainEnc, thumbEnc };
}

test('Photo Proofing v2 REST API end-to-end suite', async (t) => {
  const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-v2-test-'));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let stderrOutput = '';

  const proc = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', publicRoot, routerScript], {
    env: {
      ...process.env,
      PROOFING_STORAGE_DIR: tmpStorage,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', (chunk) => {
    stderrOutput += chunk.toString('utf8');
  });

  t.after(() => {
    proc.kill();
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  });

  await waitForServer(baseUrl);
  const admin = new HttpClient(baseUrl);
  const clientA = new HttpClient(baseUrl);
  const clientB = new HttpClient(baseUrl);

  let bearerWriteToken = '';
  let tokenId = 0;
  let publicAlbum = null;
  let protectedAlbum = null;
  const keyA = makeKeyPair();
  const keyB = makeKeyPair();
  let uploadedAIds = [];
  let uploadedBIds = [];

  await t.test('1. System status, one-time setup, and duplicate setup rejection', async () => {
    const s1 = await admin.request('GET', '/api/v1/system/status');
    assert.equal(s1.status, 200);
    assert.equal(s1.data.installed, false);

    const weak = await admin.request('POST', '/api/v1/system/setup', {
      json: { galleryTitle: 'Test', adminPassword: 'short' },
    });
    assert.equal(weak.status, 400);

    const setup = await admin.request('POST', '/api/v1/system/setup', {
      json: {
        galleryTitle: 'Studio Wowk v2',
        adminPassword: 'AdminPassword123!',
        contactTelegram: '@wowk_studio',
        contactWhatsapp: '+48 600 700 800',
        contactInstagram: 'https://instagram.com/wowk',
        contactFacebook: '',
        contactSignal: 'javascript:alert(1)',
      },
    });
    assert.equal(setup.status, 201);
    assert.equal(setup.data.installed, true);

    const setupAgain = await admin.request('POST', '/api/v1/system/setup', {
      json: { galleryTitle: 'Hack', adminPassword: 'AnotherPassword123!' },
    });
    assert.equal(setupAgain.status, 409);
    assert.equal(setupAgain.data.error.code, 'ALREADY_INSTALLED');
  });

  await t.test('2. Admin login, session auth, and CSRF enforcement', async () => {
    const me0 = await admin.request('GET', '/api/v1/auth/me');
    assert.equal(me0.status, 200);
    assert.equal(me0.data.authenticated, false);
    assert.ok(me0.data.csrfToken);

    const bad = await admin.request('POST', '/api/v1/auth/login', {
      json: { password: 'wrong-password' },
    });
    assert.equal(bad.status, 401);

    const login = await admin.request('POST', '/api/v1/auth/login', {
      json: { password: 'AdminPassword123!' },
    });
    assert.equal(login.status, 200);
    assert.equal(login.data.authenticated, true);
    assert.equal(login.data.hasVaultKey, true);

    // State-changing request without CSRF fails with 403
    const noCsrf = await admin.request('POST', '/api/v1/albums', {
      json: { internalName: 'No CSRF', publicTitle: 'No CSRF' },
      headers: { 'X-CSRF-Token': '' },
    });
    assert.equal(noCsrf.status, 403);
    assert.equal(noCsrf.data.error.code, 'INVALID_CSRF');
  });

  await t.test('3. API Token lifecycle, Bearer auth without CSRF, scope & session-only enforcement', async () => {
    const createTok = await admin.request('POST', '/api/v1/tokens', {
      json: {
        name: 'RTX 5070 MCP Agent',
        scopes: ['albums:read', 'albums:write', 'photos:read', 'photos:write', 'selections:read'],
      },
    });
    assert.equal(createTok.status, 201);
    assert.ok(createTok.data.token.startsWith('ppk_'));
    bearerWriteToken = createTok.data.token;
    tokenId = createTok.data.id;

    // Session-only routes reject Bearer tokens
    const vaultByToken = await clientA.request('GET', '/api/v1/vault', { bearer: bearerWriteToken });
    assert.equal(vaultByToken.status, 403);
    assert.equal(vaultByToken.data.error.code, 'SESSION_ONLY');

    const tokenListByToken = await clientA.request('GET', '/api/v1/tokens', { bearer: bearerWriteToken });
    assert.equal(tokenListByToken.status, 403);

    // Insufficient scope rejected (settings:read not granted)
    const diagByToken = await clientA.request('GET', '/api/v1/diagnostics', { bearer: bearerWriteToken });
    assert.equal(diagByToken.status, 403);
    assert.equal(diagByToken.data.error.code, 'INSUFFICIENT_SCOPE');

    // Authorized Bearer request works without CSRF
    const albumsByToken = await clientA.request('GET', '/api/v1/albums', { bearer: bearerWriteToken });
    assert.equal(albumsByToken.status, 200);
  });

  await t.test('4. Album CRUD, optional notes, sensitive flag, contact link normalization & admin preview / per-album password isolation', async () => {
    const pubCreate = await admin.request('POST', '/api/v1/albums', {
      json: { publicTitle: 'Kasia & Tomek' },
    });
    assert.equal(pubCreate.status, 201);
    publicAlbum = pubCreate.data.album;
    assert.equal(publicAlbum.internalName, '');
    assert.equal(publicAlbum.publicTitle, 'Kasia & Tomek');
    assert.equal(publicAlbum.hasPassword, false);
    assert.equal(publicAlbum.isSensitive, false);

    // Create protected + sensitive album via Bearer token (simulating MCP agent)
    const protCreate = await clientA.request('POST', '/api/v1/albums', {
      bearer: bearerWriteToken,
      json: {
        internalName: 'Sesja Prywatna VIP - uwagi admina',
        publicTitle: 'VIP Gallery',
        password: 'vip-secret-99',
        isSensitive: true,
      },
    });
    assert.equal(protCreate.status, 201);
    protectedAlbum = protCreate.data.album;
    assert.equal(protectedAlbum.hasPassword, true);
    assert.equal(protectedAlbum.isSensitive, true);

    // Toggle sensitive flag via PATCH and toggle back
    const unsens = await admin.request('PATCH', `/api/v1/albums/${protectedAlbum.id}`, {
      json: { isSensitive: false },
    });
    assert.equal(unsens.status, 200);
    assert.equal(unsens.data.album.isSensitive, false);
    const resens = await admin.request('PATCH', `/api/v1/albums/${protectedAlbum.id}`, {
      json: { isSensitive: true },
    });
    assert.equal(resens.status, 200);
    assert.equal(resens.data.album.isSensitive, true);

    // Logged-in admin has direct preview access to password-protected public album
    const adminAsClientShow = await admin.request('GET', `/api/v1/public/albums/${protectedAlbum.slug}`);
    assert.equal(adminAsClientShow.status, 200);
    assert.equal(adminAsClientShow.data.album.requiresPassword, true);
    assert.equal(adminAsClientShow.data.album.isUnlocked, true);
    const adminAsClientPhotos = await admin.request('GET', `/api/v1/public/albums/${protectedAlbum.slug}/photos`);
    assert.equal(adminAsClientPhotos.status, 200);

    // Public album endpoint exposes normalized contactLinks & hides encryptionKeyHash on locked album
    const pubView = await clientA.request('GET', `/api/v1/public/albums/${publicAlbum.slug}`);
    assert.equal(pubView.status, 200);
    assert.equal(pubView.data.album.requiresPassword, false);
    assert.equal(pubView.data.album.isUnlocked, true);
    assert.equal(pubView.data.contactLinks.telegram, 'https://t.me/wowk_studio');
    assert.equal(pubView.data.contactLinks.whatsapp, 'https://wa.me/48600700800');
    assert.equal(pubView.data.contactLinks.instagram, 'https://instagram.com/wowk');
    assert.equal(pubView.data.contactLinks.facebook, null);
    assert.equal(pubView.data.contactLinks.signal, null);

    // Protected album blocks public photos list before unlock
    const lockedList = await clientA.request('GET', `/api/v1/public/albums/${protectedAlbum.slug}/photos`);
    assert.equal(lockedList.status, 403);
    assert.equal(lockedList.data.error.code, 'ALBUM_LOCKED');

    // Wrong password rejected
    const wrongUnlock = await clientA.request('POST', `/api/v1/public/albums/${protectedAlbum.slug}/unlock`, {
      json: { password: 'wrong' },
    });
    assert.equal(wrongUnlock.status, 401);

    // Correct password unlocks protected album for clientA ONLY (clientB remains locked)
    const okUnlock = await clientA.request('POST', `/api/v1/public/albums/${protectedAlbum.slug}/unlock`, {
      json: { password: 'vip-secret-99' },
    });
    assert.equal(okUnlock.status, 200);
    assert.equal(okUnlock.data.unlocked, true);

    const clientAList = await clientA.request('GET', `/api/v1/public/albums/${protectedAlbum.slug}/photos`);
    assert.equal(clientAList.status, 200);

    const clientBList = await clientB.request('GET', `/api/v1/public/albums/${protectedAlbum.slug}/photos`);
    assert.equal(clientBList.status, 403);

    // Rotating album password revokes clientA's previously unlocked session
    const rotPw = await admin.request('PATCH', `/api/v1/albums/${protectedAlbum.id}`, {
      json: { password: 'vip-rotated-77' },
    });
    assert.equal(rotPw.status, 200);
    const clientAAfterRot = await clientA.request('GET', `/api/v1/public/albums/${protectedAlbum.slug}/photos`);
    assert.equal(clientAAfterRot.status, 403);
    const reUnlock = await clientA.request('POST', `/api/v1/public/albums/${protectedAlbum.slug}/unlock`, {
      json: { password: 'vip-rotated-77' },
    });
    assert.equal(reUnlock.status, 200);
  });

  await t.test('5. Per-session storage, concurrent uploads, key enforcement, thumb bundles, immutable/sessionless headers, AI meta PATCH & deletes', async () => {
    // 6 concurrent uploads to publicAlbum via Bearer token
    const uploadPromises = Array.from({ length: 6 }, (_, i) => {
      const { form } = buildUploadForm(keyA, {
        originalName: `DSC_000${i + 1}.ARW`,
        takenAt: `2026-11-20T12:00:0${i}Z`,
        tags: [],
        caption: '',
        quality: null,
        group: null,
      }, 0x50 + i);
      return clientA.request('POST', `/api/v1/albums/${publicAlbum.id}/photos`, {
        bearer: bearerWriteToken,
        formData: form,
      });
    });

    const results = await Promise.all(uploadPromises);
    for (const r of results) {
      assert.equal(r.status, 201);
      uploadedAIds.push(r.data.photo.id);
    }

    // Per-session directories created cleanly on disk
    const pubFullDir = path.join(tmpStorage, 'photos', publicAlbum.slug, 'full');
    const pubThumbsDir = path.join(tmpStorage, 'photos', publicAlbum.slug, 'thumbs');
    const pubBundlesDir = path.join(tmpStorage, 'photos', publicAlbum.slug, 'bundles');
    assert.equal(fs.readdirSync(pubFullDir).length, 6);
    assert.equal(fs.readdirSync(pubThumbsDir).length, 6);

    // Mismatched encryption key rejected with 409 and leaves no orphan .enc files
    const fullFilesBefore = fs.readdirSync(pubFullDir).length;
    const { form: badKeyForm } = buildUploadForm(keyB, { originalName: 'BAD.JPG' });
    const mismatch = await admin.request('POST', `/api/v1/albums/${publicAlbum.id}/photos`, {
      formData: badKeyForm,
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.data.error.code, 'KEY_MISMATCH');
    const fullFilesAfter = fs.readdirSync(pubFullDir).length;
    assert.equal(fullFilesAfter, fullFilesBefore);

    // Upload 1 photo to protectedAlbum with keyB
    const { form: formB } = buildUploadForm(keyB, { originalName: 'VIP_001.JPG' });
    const upB = await admin.request('POST', `/api/v1/albums/${protectedAlbum.id}/photos`, {
      formData: formB,
    });
    assert.equal(upB.status, 201);
    uploadedBIds.push(upB.data.photo.id);
    assert.equal(fs.readdirSync(path.join(tmpStorage, 'photos', protectedAlbum.slug, 'full')).length, 1);

    // Cross-album file download blocked (photo from protectedAlbum requested via publicAlbum slug -> 404)
    const crossFile = await clientB.request('GET', `/api/v1/public/albums/${publicAlbum.slug}/photos/${uploadedBIds[0]}/file?variant=thumb`);
    assert.equal(crossFile.status, 404);

    // Passwordless album file request returns immutable Cache-Control, ETag -> 304, and NO Set-Cookie (no session_start)
    const fileUrl = `${baseUrl}/api/v1/public/albums/${publicAlbum.slug}/photos/${uploadedAIds[0]}/file?variant=thumb`;
    const freshFileRes = await fetch(fileUrl);
    assert.equal(freshFileRes.status, 200);
    assert.equal(freshFileRes.headers.get('set-cookie'), null);
    assert.equal(freshFileRes.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    const etag = freshFileRes.headers.get('etag');
    assert.ok(etag);
    const cachedRes = await clientB.request('GET', `/api/v1/public/albums/${publicAlbum.slug}/photos/${uploadedAIds[0]}/file?variant=thumb`, {
      headers: { 'If-None-Match': etag },
    });
    assert.equal(cachedRes.status, 304);

    // Admin & public photo lists return thumbBundles manifest and build PPB1 bundle on disk
    const adminListRes = await admin.request('GET', `/api/v1/albums/${publicAlbum.id}/photos`);
    assert.equal(adminListRes.status, 200);
    assert.equal(adminListRes.data.thumbBundles.length, 1);
    const initialBundleHash = adminListRes.data.thumbBundles[0].hash;
    assert.equal(adminListRes.data.thumbBundles[0].count, 6);
    assert.ok(fs.existsSync(path.join(pubBundlesDir, `bundle_${initialBundleHash}.bin`)));

    const publicListRes = await clientB.request('GET', `/api/v1/public/albums/${publicAlbum.slug}/photos`);
    assert.equal(publicListRes.status, 200);
    assert.equal(publicListRes.data.thumbBundles[0].hash, initialBundleHash);

    // Download PPB1 bundle for passwordless album without Set-Cookie, verify immutable header & decrypt all items
    const bundleRes = await fetch(`${baseUrl}/api/v1/public/albums/${publicAlbum.slug}/thumb-bundles/${initialBundleHash}`);
    assert.equal(bundleRes.status, 200);
    assert.equal(bundleRes.headers.get('set-cookie'), null);
    assert.equal(bundleRes.headers.get('cache-control'), 'private, max-age=31536000, immutable');
    const bundleBuf = Buffer.from(await bundleRes.arrayBuffer());
    assert.equal(bundleBuf.subarray(0, 4).toString('ascii'), 'PPB1');
    const hdrLen = bundleBuf.readUInt32BE(4);
    const hdrJson = JSON.parse(bundleBuf.subarray(8, 8 + hdrLen).toString('utf8'));
    assert.equal(hdrJson.v, 1);
    assert.equal(hdrJson.items.length, 6);
    const payloadStart = 8 + hdrLen;
    for (const item of hdrJson.items) {
      const encSlice = bundleBuf.subarray(payloadStart + item.offset, payloadStart + item.offset + item.length);
      const iv = encSlice.subarray(0, 12);
      const tag = encSlice.subarray(encSlice.length - 16);
      const ciphertext = encSlice.subarray(12, encSlice.length - 16);
      const decipher = crypto.createDecipheriv('aes-256-gcm', keyA.raw, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      assert.equal(plain.length, 64);
    }

    // Protected album thumb bundle requires unlock (403 for clientB, 200 for unlocked clientA)
    const protListA = await clientA.request('GET', `/api/v1/public/albums/${protectedAlbum.slug}/photos`);
    assert.equal(protListA.status, 200);
    const protBundleHash = protListA.data.thumbBundles[0].hash;
    const protBundleLocked = await clientB.request('GET', `/api/v1/public/albums/${protectedAlbum.slug}/thumb-bundles/${protBundleHash}`);
    assert.equal(protBundleLocked.status, 403);
    const protBundleUnlocked = await clientA.request('GET', `/api/v1/public/albums/${protectedAlbum.slug}/thumb-bundles/${protBundleHash}`);
    assert.equal(protBundleUnlocked.status, 200);
    assert.equal(protBundleUnlocked.buf.subarray(0, 4).toString('ascii'), 'PPB1');

    // PATCH /photos/{id}/meta simulating future RTX 5070 AI tagging sync
    const aiMetaEnc = makeEncryptedBlob(keyA.raw, Buffer.from(JSON.stringify({
      originalName: 'DSC_0001.ARW',
      takenAt: '2026-11-20T12:00:00Z',
      tags: ['portret', 'plener', 'usmiech'],
      caption: 'Para młoda w plenerze',
      quality: 0.96,
      group: 'plener',
    }), 'utf8')).toString('base64');

    const patchMeta = await clientA.request('PATCH', `/api/v1/photos/${uploadedAIds[0]}/meta`, {
      bearer: bearerWriteToken,
      json: { encryptedMeta: aiMetaEnc },
    });
    assert.equal(patchMeta.status, 200);
    assert.equal(patchMeta.data.photo.metaVersion, 2);
    assert.equal(patchMeta.data.photo.encryptedMeta, aiMetaEnc);

    // Set cover photo then bulk-delete 2 photos including the cover -> cover resets cleanly, files deleted, bundle rebuilt & stale pruned
    const setCover = await admin.request('PATCH', `/api/v1/albums/${publicAlbum.id}`, {
      json: { coverPhotoId: uploadedAIds[4] },
    });
    assert.equal(setCover.status, 200);
    assert.equal(setCover.data.album.explicitCoverPhotoId, uploadedAIds[4]);

    const bulkDel = await admin.request('POST', `/api/v1/albums/${publicAlbum.id}/photos/bulk-delete`, {
      json: { photoIds: [uploadedAIds[4], uploadedAIds[5]] },
    });
    assert.equal(bulkDel.status, 200);
    assert.equal(bulkDel.data.deletedCount, 2);
    uploadedAIds = uploadedAIds.slice(0, 4);

    const albumAfterBulk = await admin.request('GET', `/api/v1/albums/${publicAlbum.id}`);
    assert.equal(albumAfterBulk.status, 200);
    assert.equal(albumAfterBulk.data.album.explicitCoverPhotoId, null);
    assert.equal(albumAfterBulk.data.album.photoCount, 4);
    assert.equal(fs.readdirSync(pubFullDir).length, 4);

    const listAfterBulk = await clientB.request('GET', `/api/v1/public/albums/${publicAlbum.slug}/photos`);
    assert.equal(listAfterBulk.status, 200);
    const updatedBundleHash = listAfterBulk.data.thumbBundles[0].hash;
    assert.notEqual(updatedBundleHash, initialBundleHash);
    assert.equal(listAfterBulk.data.thumbBundles[0].count, 4);
    assert.equal(fs.existsSync(path.join(pubBundlesDir, `bundle_${initialBundleHash}.bin`)), false);
    assert.equal(fs.existsSync(path.join(pubBundlesDir, `bundle_${updatedBundleHash}.bin`)), true);
  });

  await t.test('6. Key Vault canonicalization & atomic password rotation', async () => {
    // Store Hex key and Base64URL key -> canonicalized to standard Base64 with matching SHA-256 hash
    const storeA = await admin.request('POST', '/api/v1/vault', {
      json: { key: keyA.hex },
    });
    assert.equal(storeA.status, 201);
    assert.equal(storeA.data.keyHash, keyA.hash);
    assert.equal(storeA.data.key, keyA.base64);

    const storeB = await admin.request('POST', '/api/v1/vault', {
      json: { key: `https://example.com/album?s=abc#${keyB.url64}` },
    });
    assert.equal(storeB.status, 201);
    assert.equal(storeB.data.keyHash, keyB.hash);
    assert.equal(storeB.data.key, keyB.base64);

    // Wrong current password rejected
    const badPw = await admin.request('PUT', '/api/v1/settings/password', {
      json: { currentPassword: 'nope', newPassword: 'NewAdminPassword456!' },
    });
    assert.equal(badPw.status, 403);

    // Valid password change atomically re-encrypts vault
    const okPw = await admin.request('PUT', '/api/v1/settings/password', {
      json: { currentPassword: 'AdminPassword123!', newPassword: 'NewAdminPassword456!' },
    });
    assert.equal(okPw.status, 200);

    // Logout & login with new password, verify vault still decrypts both keys
    await admin.request('POST', '/api/v1/auth/logout', {});
    const relogin = await admin.request('POST', '/api/v1/auth/login', {
      json: { password: 'NewAdminPassword456!' },
    });
    assert.equal(relogin.status, 200);

    const vaultGet = await admin.request('GET', '/api/v1/vault');
    assert.equal(vaultGet.status, 200);
    assert.equal(vaultGet.data.keys[keyA.hash], keyA.base64);
    assert.equal(vaultGet.data.keys[keyB.hash], keyB.base64);

    // Delete keyB from vault
    const delVault = await admin.request('DELETE', `/api/v1/vault/${keyB.hash}`);
    assert.equal(delVault.status, 200);
  });

  await t.test('7. Client selections with per-photo notes, validation, JSONL backup, status update & delete', async () => {
    // Missing contact field rejected
    const noContact = await clientB.request('POST', `/api/v1/public/albums/${publicAlbum.slug}/selections`, {
      json: {
        client: { name: 'Jan Kowalski' },
        items: [{ photoId: uploadedAIds[0], originalName: 'DSC_0001.ARW' }],
      },
    });
    assert.equal(noContact.status, 400);
    assert.equal(noContact.data.error.code, 'MISSING_CONTACT');

    // Invalid email rejected
    const badEmail = await clientB.request('POST', `/api/v1/public/albums/${publicAlbum.slug}/selections`, {
      json: {
        client: { name: 'Jan Kowalski', email: 'not-an-email' },
        items: [{ photoId: uploadedAIds[0], originalName: 'DSC_0001.ARW' }],
      },
    });
    assert.equal(badEmail.status, 400);
    assert.equal(badEmail.data.error.code, 'INVALID_EMAIL');

    // Cross-album photoId rejected
    const crossSel = await clientB.request('POST', `/api/v1/public/albums/${publicAlbum.slug}/selections`, {
      json: {
        client: { name: 'Jan Kowalski', telegram: '@janek' },
        items: [{ photoId: uploadedBIds[0], originalName: 'VIP_001.JPG' }],
      },
    });
    assert.equal(crossSel.status, 400);
    assert.equal(crossSel.data.error.code, 'PHOTOS_NOT_IN_ALBUM');

    // Array input in JSON scalar field returns clean 400 without PHP warning
    const arrayInput = await admin.request('POST', '/api/v1/albums', {
      json: { internalName: ['bad'], publicTitle: 'Test' },
    });
    assert.equal(arrayInput.status, 400);
    assert.equal(arrayInput.data.error.code, 'INVALID_INPUT');

    // Valid submission with Telegram + per-photo retouch notes (Telegram bot disabled -> telegramNotified: false)
    const okSel = await clientB.request('POST', `/api/v1/public/albums/${publicAlbum.slug}/selections`, {
      json: {
        client: {
          name: 'Kasia Nowak',
          telegram: '@kasia_n',
          instagram: 'kasia.photo',
          notes: 'Proszę o naturalny retusz',
        },
        items: [
          { photoId: uploadedAIds[0], originalName: 'DSC_0001.ARW', note: 'Usunąć znak w tle' },
          { photoId: uploadedAIds[1], originalName: 'DSC_0002.ARW', note: 'Wersja B&W' },
        ],
      },
    });
    assert.equal(okSel.status, 201);
    const selId = okSel.data.selection.id;
    assert.equal(okSel.data.selection.itemCount, 2);
    assert.equal(okSel.data.selection.telegramNotified, false);

    // Admin list returns all contact channels and per-photo notes
    const listSel = await admin.request('GET', `/api/v1/selections?album_id=${publicAlbum.id}`);
    assert.equal(listSel.status, 200);
    assert.equal(listSel.data.selections.length, 1);
    assert.equal(listSel.data.selections[0].client.telegram, '@kasia_n');
    assert.equal(listSel.data.selections[0].items[0].note, 'Usunąć znak w tle');

    // Full JSONL backup written
    const jsonlPath = path.join(tmpStorage, 'logs', 'selections.jsonl');
    const jsonlLines = fs.readFileSync(jsonlPath, 'utf8').trim().split('\n');
    assert.equal(jsonlLines.length, 1);
    const backupRecord = JSON.parse(jsonlLines[0]);
    assert.equal(backupRecord.selectionId, selId);
    assert.equal(backupRecord.items[1].note, 'Wersja B&W');

    // Update status & delete selection
    const updStatus = await admin.request('PATCH', `/api/v1/selections/${selId}`, {
      json: { status: 'completed' },
    });
    assert.equal(updStatus.status, 200);
    assert.equal(updStatus.data.status, 'completed');

    const delSel = await admin.request('DELETE', `/api/v1/selections/${selId}`);
    assert.equal(delSel.status, 200);
  });

  await t.test('8. Diagnostics, self-test, SQLite backup download & token revocation', async () => {
    const diag = await admin.request('GET', '/api/v1/diagnostics');
    assert.equal(diag.status, 200);
    assert.equal(diag.data.sqlite.journalMode.toLowerCase(), 'wal');
    assert.equal(diag.data.sqlite.integrityCheck, 'ok');

    const selfTest = await admin.request('POST', '/api/v1/diagnostics/test', {});
    assert.equal(selfTest.status, 200);
    assert.equal(selfTest.data.dbWrite, true);
    assert.equal(selfTest.data.storageWrite, true);

    const backup = await admin.request('GET', '/api/v1/settings/backup-db');
    assert.equal(backup.status, 200);
    assert.equal(backup.buf.subarray(0, 15).toString('ascii'), 'SQLite format 3');

    // Revoke Bearer token and verify rejected
    const rev = await admin.request('DELETE', `/api/v1/tokens/${tokenId}`);
    assert.equal(rev.status, 200);
    const afterRevoke = await clientA.request('GET', '/api/v1/albums', { bearer: bearerWriteToken });
    assert.equal(afterRevoke.status, 401);
  });

  await t.test('9. Album directory deletion removes entire session directory', async () => {
    const protDir = path.join(tmpStorage, 'photos', protectedAlbum.slug);
    assert.equal(fs.existsSync(protDir), true);

    const delAlb = await admin.request('DELETE', `/api/v1/albums/${protectedAlbum.id}`);
    assert.equal(delAlb.status, 200);
    assert.equal(fs.existsSync(protDir), false);
  });

  await t.test('10. LiteSpeed X-LiteSpeed-Location offload header and empty body', async (tSub) => {
    const lsPort = await getFreePort();
    const lsBaseUrl = `http://127.0.0.1:${lsPort}`;
    const lsProc = spawn('php', ['-S', `127.0.0.1:${lsPort}`, '-t', publicRoot, routerScript], {
      env: {
        ...process.env,
        PROOFING_STORAGE_DIR: tmpStorage,
        PROOFING_LITESPEED_INTERNAL_PREFIX: '/_internal_photos',
        PROOFING_LITESPEED_FORCE_HEADER: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    tSub.after(() => lsProc.kill());

    await waitForServer(lsBaseUrl);

    const listRes = await fetch(`${lsBaseUrl}/api/v1/public/albums/${publicAlbum.slug}/photos`);
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    const firstPhoto = listData.photos[0];
    const bundleHash = listData.thumbBundles[0].hash;

    const fileRes = await fetch(`${lsBaseUrl}/api/v1/public/albums/${publicAlbum.slug}/photos/${firstPhoto.id}/file?variant=full`);
    assert.equal(fileRes.status, 200);
    assert.equal(
      fileRes.headers.get('x-litespeed-location'),
      `/_internal_photos/${publicAlbum.slug}/full/${firstPhoto.storageName}`
    );
    assert.equal((await fileRes.arrayBuffer()).byteLength, 0);

    const bundleRes = await fetch(`${lsBaseUrl}/api/v1/public/albums/${publicAlbum.slug}/thumb-bundles/${bundleHash}`);
    assert.equal(bundleRes.status, 200);
    assert.equal(
      bundleRes.headers.get('x-litespeed-location'),
      `/_internal_photos/${publicAlbum.slug}/bundles/bundle_${bundleHash}.bin`
    );
    assert.equal((await bundleRes.arrayBuffer()).byteLength, 0);
  });

  await t.test('11. AI Worker settings, wrapped key, AI queue, claim, webhook & meta update', async () => {
    const fakePem = '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA0Z3VS5JJcds3xfn/ygWe\n-----END PUBLIC KEY-----';
    const updAiSettings = await admin.request('PUT', '/api/v1/settings', {
      json: {
        galleryTitle: 'Studio AI Test',
        aiWorkerPublicKey: fakePem,
        aiWebhookUrl: 'http://127.0.0.1:1/nonexistent-webhook',
        aiWebhookSecret: 'secret-hmac-key',
        aiDefaultQualityThreshold: 0.52,
      },
    });
    assert.equal(updAiSettings.status, 200);
    assert.equal(updAiSettings.data.settings.aiWorkerPublicKey, fakePem);
    assert.equal(updAiSettings.data.settings.aiDefaultQualityThreshold, 0.52);

    const apiBridgeKey = makeKeyPair();
    const apiTokRes = await admin.request('POST', '/api/v1/tokens', {
      json: { name: 'bridge-test', scopes: ['*'] },
    });
    assert.equal(apiTokRes.status, 201);
    const bridgeToken = apiTokRes.data.token;

    const apiBridgeAlbum = await clientA.request('POST', '/api/v1/albums', {
      bearer: bridgeToken,
      json: {
        publicTitle: 'API Auto Vault Album',
        albumKey: apiBridgeKey.base64,
      },
    });
    assert.equal(apiBridgeAlbum.status, 201);
    assert.equal(apiBridgeAlbum.data.album.encryptionKeyHash, apiBridgeKey.hash);

    const vaultWithBridge = await admin.request('GET', '/api/v1/vault');
    assert.equal(vaultWithBridge.status, 200);
    assert.equal(vaultWithBridge.data.keys[apiBridgeKey.hash], apiBridgeKey.base64);

    await admin.request('DELETE', `/api/v1/tokens/${apiTokRes.data.id}`);

    const wrappedKeyB64 = Buffer.from('wrapped-key-payload-for-worker').toString('base64');
    const aiAlbumRes = await admin.request('POST', '/api/v1/albums', {
      json: {
        publicTitle: 'AI Queue Album',
        encryptionKeyHash: keyA.hash,
        workerWrappedKey: wrappedKeyB64,
      },
    });
    assert.equal(aiAlbumRes.status, 201);
    const aiAlbum = aiAlbumRes.data.album;
    assert.equal(aiAlbum.workerWrappedKey, wrappedKeyB64);

    const { form: upForm } = buildUploadForm(keyA, {
      originalName: 'AI_001.JPG',
      takenAt: null,
      tags: [],
      caption: '',
      quality: null,
      group: null,
    });
    const upRes = await admin.request('POST', `/api/v1/albums/${aiAlbum.id}/photos`, { formData: upForm });
    assert.equal(upRes.status, 201);
    assert.equal(upRes.data.photo.aiStatus, 'pending');
    const aiPhotoId = upRes.data.photo.id;

    const queueRes = await admin.request('GET', `/api/v1/ai/queue?album_id=${aiAlbum.id}`);
    assert.equal(queueRes.status, 200);
    assert.equal(queueRes.data.items.length, 1);
    assert.equal(queueRes.data.items[0].photoId, aiPhotoId);
    assert.equal(queueRes.data.items[0].workerWrappedKey, wrappedKeyB64);

    const claimRes = await admin.request('POST', '/api/v1/ai/queue/claim', {
      json: { albumId: aiAlbum.id, limit: 5 },
    });
    assert.equal(claimRes.status, 200);
    assert.equal(claimRes.data.items.length, 1);
    assert.equal(claimRes.data.items[0].aiStatus, 'processing');

    const queueAfterClaim = await admin.request('GET', `/api/v1/ai/queue?album_id=${aiAlbum.id}`);
    assert.equal(queueAfterClaim.status, 200);
    assert.equal(queueAfterClaim.data.items.length, 0);

    const doneMeta = makeEncryptedBlob(keyA.raw, Buffer.from(JSON.stringify({
      originalName: 'AI_001.JPG',
      takenAt: null,
      tags: ['portret'],
      caption: '',
      quality: 0.35,
      hidden: true,
      aiReasons: ['low_sharpness'],
      group: null,
    }), 'utf8')).toString('base64');

    const doneRes = await admin.request('PATCH', `/api/v1/photos/${aiPhotoId}/meta`, {
      json: { encryptedMeta: doneMeta, aiStatus: 'done' },
    });
    assert.equal(doneRes.status, 200);
    assert.equal(doneRes.data.photo.aiStatus, 'done');
    assert.equal(doneRes.data.photo.aiClaimedAt, null);

    const notifyRes = await admin.request('POST', `/api/v1/albums/${aiAlbum.id}/notify-worker`, {});
    assert.equal(notifyRes.status, 200);
    assert.equal(notifyRes.data.albumId, aiAlbum.id);
    assert.equal(notifyRes.data.pendingCount, 0);
    assert.equal(notifyRes.data.webhook.sent, false);

    // Clear AI webhook URL so subsequent tests are unaffected
    await admin.request('PUT', '/api/v1/settings', {
      json: {
        galleryTitle: 'Studio AI Test',
        aiWorkerPublicKey: '',
        aiWebhookUrl: '',
        aiWebhookSecret: '',
        aiDefaultQualityThreshold: 0.45,
      },
    });
  });

  await t.test('12. Admin login rate limiting lockout & PHP unit checks (Telegram HTML chunking + Contact links)', async () => {
    await admin.request('POST', '/api/v1/auth/logout', {});
    for (let i = 0; i < 5; i++) {
      const bad = await admin.request('POST', '/api/v1/auth/login', {
        json: { password: 'wrong-password' },
      });
      assert.equal(bad.status, 401);
    }
    const locked = await admin.request('POST', '/api/v1/auth/login', {
      json: { password: 'NewAdminPassword456!' },
    });
    assert.equal(locked.status, 429);
    assert.ok(Number(locked.headers.get('retry-after')) >= 1);

    // Run pure PHP unit assertions for TelegramService & SettingsService::normalizeLink
    const phpCheck = `
      require '${path.join(v2Root, 'src', 'autoload.php').replace(/\\/g, '\\\\')}';
      use PhotoProofing\\Services\\TelegramService;
      use PhotoProofing\\Services\\SettingsService;

      $esc = TelegramService::escapeHtml("O'Brien & <script>");
      if ($esc !== "O'Brien &amp; &lt;script&gt;") { fwrite(STDERR, "escapeHtml failed: $esc\\n"); exit(1); }
      if (str_contains($esc, '&apos;')) { fwrite(STDERR, "Forbidden &apos; entity\\n"); exit(1); }

      $items = [];
      for ($i = 1; $i <= 300; $i++) {
        $items[] = ['originalName' => "DSC_LONG_FILENAME_PHOTO_{$i}.ARW", 'note' => 'Retusz twarzy'];
      }
      $chunks = TelegramService::formatSelectionMessages(
        'Album Test',
        ['name' => "Anna O'Connor", 'telegram' => 'https://t.me/anna_ok', 'notes' => str_repeat('N', 4500)],
        $items,
        3800
      );
      if (count($chunks) < 3) { fwrite(STDERR, "Expected multi-chunk split\\n"); exit(1); }
      $joined = implode("\\n", $chunks);
      foreach ($chunks as $c) {
        if (mb_strlen($c, 'UTF-8') > 3800) { fwrite(STDERR, "Chunk exceeded max length\\n"); exit(1); }
      }
      if (!str_contains($joined, 'DSC_LONG_FILENAME_PHOTO_1.ARW') || !str_contains($joined, 'DSC_LONG_FILENAME_PHOTO_300.ARW')) {
        fwrite(STDERR, "Missing filenames after chunking\\n"); exit(1);
      }
      if (str_contains($joined, '@https://')) { fwrite(STDERR, "Invalid @https:// prefix\\n"); exit(1); }

      if (SettingsService::normalizeLink('telegram', '@studio') !== 'https://t.me/studio') exit(2);
      if (SettingsService::normalizeLink('whatsapp', '+48 111-222-333') !== 'https://wa.me/48111222333') exit(3);
      if (SettingsService::normalizeLink('facebook', 'javascript:alert(1)') !== null) exit(4);
      if (SettingsService::normalizeLink('instagram', '') !== null) exit(5);
      echo "PHP_UNIT_OK";
    `;
    const out = execFileSync('php', ['-r', phpCheck], { encoding: 'utf8' });
    assert.equal(out.trim(), 'PHP_UNIT_OK');
  });

  await t.test('13. Zero PHP warnings/notices/errors in server stderr', () => {
    const phpAlerts = stderrOutput
      .split('\n')
      .filter((line) => /(PHP (Fatal|Warning|Notice|Deprecated|Parse error)|Uncaught)/i.test(line));
    assert.deepEqual(phpAlerts, []);
  });
});
