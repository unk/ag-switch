import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const capture = promisify(execFile);

export const SUPPORTED_PLATFORMS = Object.freeze([
  Object.freeze({ platform: 'darwin', arch: 'arm64' }),
  Object.freeze({ platform: 'darwin', arch: 'x64' }),
  Object.freeze({ platform: 'linux', arch: 'x64' }),
  Object.freeze({ platform: 'linux', arch: 'arm64' }),
]);
export function isSupportedPlatform(platform = process.platform, arch = process.arch) {
  return SUPPORTED_PLATFORMS.some(target => target.platform === platform && target.arch === arch);
}
export async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
export async function resolveBinary(input, env = process.env) {
  const candidates = input ? [path.resolve(input)] : (env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.resolve(dir, 'agy'));
  for (const file of candidates) {
    try {
      const real = await fs.realpath(file);
      if (!(await fs.stat(real)).isFile()) continue;
      await fs.access(real, fs.constants.X_OK);
      return real;
    } catch (e) { if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(e.code)) throw e; }
  }
  throw new Error('agy 실행 파일을 찾을 수 없습니다. PATH 또는 --binary 경로를 확인하세요.');
}
export async function checkBinary(binary, { platform = process.platform, arch = process.arch } = {}) {
  if (!isSupportedPlatform(platform, arch)) throw new Error('현재 지원 환경은 macOS(arm64·x86_64) 및 Linux(x86_64·arm64)입니다.');
  if (!(await fs.stat(binary)).isFile()) throw new Error('agy 실행 파일을 찾을 수 없습니다. PATH 또는 --binary 경로를 확인하세요.');
  await fs.access(binary, fs.constants.X_OK);
  return binary;
}
export async function inspectBinary(binary) {
  await checkBinary(binary);
  const digest = await sha256(binary);
  let version = 'unknown';
  try {
    const { stdout } = await capture(binary, ['--version'], {
      env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, timeout: 3000, maxBuffer: 4096,
    });
    version = stdout.match(/\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/)?.[0] ?? version;
  } catch { /* Version detection is informational and must not block execution. */ }
  return { binary, sha256: digest, version };
}
export function childEnv(source, dir) {
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (/^(AGY_|ANTIGRAVITY_|GEMINI_|GOOGLE_|GCLOUD_|CLOUDSDK_|JETSKI_|CLOUD_CODE_|SSH_)/.test(key) || /^(API_KEY|ACCESS_TOKEN|OAUTH_TOKEN)$/.test(key)) delete env[key];
  }
  // agy 1.5.16+ prefers an unlocked macOS login Keychain even when an SSH session
  // is detected, which makes every profile share one sign-in. The explicit
  // override keeps credentials in the profile; SSH_TTY remains for older builds.
  return Object.assign(env, {
    SSH_TTY: '/dev/ag-switch', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'true', AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    TMPDIR: path.join(dir, 'tmp'), XDG_CACHE_HOME: path.join(dir, 'cache'),
    XDG_CONFIG_HOME: path.join(dir, 'xdg-config'), XDG_DATA_HOME: path.join(dir, 'xdg-data'),
  });
}
// agy records its credential store choice near the top of every session log.
// 'file' is the profile's own file; 'shared' means the session started without
// choosing it, so it may use the OS keychain that all profiles share; 'unknown'
// means there is no session log to judge (for example --version writes none).
export async function tokenStorageChoice(dir, { pid, since = 0, limit = 50 } = {}) {
  const logs = path.join(dir, 'data/antigravity-cli/log');
  let names;
  try { names = (await fs.readdir(logs)).filter(name => /^cli-.*\.log$/.test(name)).sort().reverse().slice(0, limit); }
  catch (e) { if (e.code === 'ENOENT') return 'unknown'; throw e; }
  for (const name of names) {
    let handle;
    try {
      const file = path.join(logs, name);
      if ((await fs.stat(file)).mtimeMs < since) continue;
      handle = await fs.open(file, 'r');
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(65536), 0, 65536, 0);
      const head = buffer.toString('utf8', 0, bytesRead);
      const started = head.match(/Starting language server process with pid (\d+)/);
      if (!started || (pid !== undefined && Number(started[1]) !== pid)) continue;
      return head.includes('Using file-based token storage') ? 'file' : 'shared';
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
    finally { await handle?.close(); }
  }
  return 'unknown';
}
export function launchArgs(dir, args) {
  // Flag normalization in agy may treat hyphens and underscores alike.
  for (const arg of args) {
    const flag = arg.split('=')[0].replaceAll('-', '').replaceAll('_', '').toLowerCase();
    if (/^\-/.test(arg) && ['geminidir', 'appdatadir'].includes(flag)) throw new Error('프로필 경로 옵션은 전달할 수 없습니다.');
  }
  return [`--gemini_dir=${path.join(dir, 'data')}`, '--app_data_dir=antigravity-cli', ...args];
}
export async function runChild(binary, args, env, onSpawn = async () => {}) {
  return await new Promise((resolve, reject) => {
    const child = spawn(binary, args, { env, stdio: 'inherit' });
    let registration = Promise.resolve();
    child.once('spawn', () => {
      registration = Promise.resolve().then(() => onSpawn(child.pid));
      registration.catch(() => child.kill('SIGTERM'));
    });
    // SIGINT already reaches both processes through the terminal's process group.
    // Keep the parent alive so its lease remains held until agy has exited.
    const interrupt = () => {};
    const terminate = () => child.kill('SIGTERM');
    const hangup = () => child.kill('SIGHUP');
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    process.on('SIGHUP', hangup);
    const dispose = () => {
      process.off('SIGINT', interrupt); process.off('SIGTERM', terminate); process.off('SIGHUP', hangup);
    };
    child.once('error', error => { dispose(); reject(error); });
    child.once('exit', async (code, signal) => {
      dispose();
      try { await registration; resolve(code ?? ({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal] ?? 1)); }
      catch (e) { reject(e); }
    });
  });
}
