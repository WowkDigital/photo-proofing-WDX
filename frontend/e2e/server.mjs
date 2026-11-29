import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(__dirname, '../../public');
const routerScript = path.join(publicDir, 'router.php');
const tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), 'pp-v2-pw-'));
const port = process.env.PW_PORT || '18082';

const phpProc = spawn('php', ['-S', `127.0.0.1:${port}`, '-t', publicDir, routerScript], {
  env: {
    ...process.env,
    PROOFING_STORAGE_DIR: tmpStorage,
  },
  stdio: 'inherit',
});

let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try {
    phpProc.kill();
  } catch {
    // ignore
  }
  try {
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

process.on('SIGINT', () => {
  cleanup();
  process.exit(0);
});
process.on('SIGTERM', () => {
  cleanup();
  process.exit(0);
});
process.on('exit', cleanup);

phpProc.on('exit', (code) => {
  cleanup();
  process.exit(code ?? 0);
});
