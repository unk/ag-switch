import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  openStore, loadRegistry, profileDir, validateName, lock, unlock, writeJSON, atomicWrite, validateProfile, withLock,
} from '../src/storage.mjs';
import { createProfile, setupProfile, removeProfile, runProfile, doctor, shellQuote } from '../src/profiles.mjs';
import { childEnv, launchArgs, checkBinary, inspectBinary, sha256, runChild, tokenStorageChoice, SUPPORTED_PLATFORMS, isSupportedPlatform } from '../src/runtime.mjs';
import { parse } from '../src/cli.mjs';

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));
async function fixture(t) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-switch-product-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const store = await openStore(path.join(temp, "store's space #"), true);
  const binary = path.join(temp, 'fake-agy');
  await fs.writeFile(binary, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const inspect = async file => ({ binary: file, sha256: await sha256(file), version: 'fixture' });
  return { temp, store, binary, inspect };
}
async function capture(binary, args, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', bytes => { output += bytes; });
    child.stderr.on('data', bytes => { output += bytes; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, output }));
  });
}

test('names and command parsing reject traversal, reserved names, duplicates and accidental forwarded flags', () => {
  for (const value of ['../a', 'A', '', 'a/b', 'agy', 'store', 'a'.repeat(49), undefined]) assert.throws(() => validateName(value));
  assert.equal(validateName('ag-work'), 'ag-work');
  for (const args of [['list', '--purge'], ['run', 'a', '-p', 'hi'], ['create', 'a', '--binary'], ['list', '--json', '--json'], ['remove', 'a', 'b']]) assert.throws(() => parse(args));
  assert.deepEqual(parse(['run', 'ag-work', '--root', '/tmp/root', '--', '-p', 'hello world']).forwarded, ['-p', 'hello world']);
});
test('product environment isolates credentials and caches without changing HOME, cwd or parent env', () => {
  const source = { HOME: '/real/home', PATH: '/bin', SSH_AUTH_SOCK: 'secret', SSH_CONNECTION: 'secret', GOOGLE_API_KEY: 'secret', GEMINI_API_KEY: 'secret', AGY_LLM_GATEWAY_URL: 'secret', API_KEY: 'secret', TERM: 'xterm', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: 'false' };
  const before = { ...source };
  const env = childEnv(source, '/profile');
  assert.deepEqual(source, before);
  assert.equal(env.HOME, '/real/home');
  assert.equal(env.TERM, 'xterm');
  for (const key of ['SSH_AUTH_SOCK', 'SSH_CONNECTION', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'AGY_LLM_GATEWAY_URL', 'API_KEY']) assert.equal(env[key], undefined);
  assert.equal(env.SSH_TTY, '/dev/ag-switch');
  // agy 1.5.16+ ignores SSH detection while the login Keychain is unlocked.
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, 'true');
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(env.TMPDIR, '/profile/tmp');
  assert.equal(env.XDG_CONFIG_HOME, '/profile/xdg-config');
});
test('runs and doctor report a session that did not choose the profile credential store', async t => {
  const { store, binary, inspect } = await fixture(t);
  await createProfile(store, 'ag-work', binary, { inspect });
  const dir = profileDir(store, 'ag-work');
  const logs = path.join(dir, 'data/antigravity-cli/log');
  await fs.mkdir(logs, { recursive: true });
  const session = (pid, chosen) => `I1126 server.go:1] Starting language server process with pid ${pid}\nI1126 server.go:2] Language server version: 9.9.9\n${chosen ? 'I1126 composite_token_storage.go:207] Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set\n' : 'I1126 keyring.go:64] keyringAuth: loaded token\n'}`;
  assert.equal(await tokenStorageChoice(dir), 'unknown');
  const warnings = [];
  const run = (pid, chosen, name) => runProfile(store, 'ag-work', [], { inspect, warn: message => warnings.push(message), execute: async (_binary, _args, _env, onSpawn) => {
    await onSpawn(pid);
    if (name) await fs.writeFile(path.join(logs, name), session(pid, chosen));
    return 7;
  } });
  // No session log (for example --version) and a file-backed session stay silent.
  assert.equal(await run(4101), 7);
  assert.equal(await run(4102, true, 'cli-20260101_000002.log'), 7);
  assert.deepEqual(warnings, []);
  assert.deepEqual(await doctor(store, { inspect }), [{ name: 'ag-work', ok: true, credentialFile: false, tokenStorage: 'file' }]);
  // A concurrent session's newer log must not be mistaken for this run's log.
  await fs.writeFile(path.join(logs, 'cli-20260101_000004.log'), session(4999, true));
  assert.equal(await run(4103, false, 'cli-20260101_000003.log'), 7);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /ag-work: 이번 실행에서 agy가 프로필 전용 인증 저장소를 선택한 기록이 없습니다/);
  assert.equal(await tokenStorageChoice(dir, { pid: 4103 }), 'shared');
  assert.equal(await tokenStorageChoice(dir, { pid: 4103, since: Date.now() + 60000 }), 'unknown');
  // doctor judges the most recent session and fails closed.
  await fs.rm(path.join(logs, 'cli-20260101_000004.log'));
  const [report] = await doctor(store, { inspect });
  assert.equal(report.ok, false);
  assert.match(report.error, /최근 실행에서 agy가 프로필 전용 인증 저장소를 선택한 기록이 없습니다/);
  assert.deepEqual(await fs.readdir(path.join(store.root, 'locks')), []);
});
test('path override arguments cannot bypass profile isolation', () => {
  for (const value of ['--gemini_dir=/other', '--gemini-dir', '-gemini_dir', '--app_data_dir=x', '--app-data-dir=x', '--GEMINI_DIR=x']) assert.throws(() => launchArgs('/root', [value]));
  assert.deepEqual(launchArgs('/root', ['-p', 'a b', '--', 'file']), ['--gemini_dir=/root/data', '--app_data_dir=antigravity-cli', '-p', 'a b', '--', 'file']);
});
test('registry and launchers survive reload with private permissions and safely quoted paths', async t => {
  const { store, binary, inspect } = await fixture(t);
  await createProfile(store, 'ag-personal', binary, { inspect });
  const reloaded = await openStore(store.root);
  assert.equal((await loadRegistry(reloaded)).profiles[0].name, 'ag-personal');
  assert.equal((await createProfile(store, 'ag-personal', binary, { inspect })).updated, true);
  assert.equal((await loadRegistry(store)).profiles.length, 1);
  for (const [relative, mode] of [['profiles.json', 0o600], ['bin/ag-personal', 0o700], ['profiles/ag-personal/profile.json', 0o600], ['profiles/ag-personal/data', 0o700]]) assert.equal((await fs.stat(path.join(store.root, relative))).mode & 0o777, mode);
  const result = await capture('/bin/sh', ['-c', `printf '%s' ${shellQuote(store.root)}`]);
  assert.equal(result.output, store.root);
  const wrapper = await fs.readFile(path.join(store.root, 'bin/ag-personal'), 'utf8');
  assert.equal(wrapper.includes('fake-agy'), false);
  assert.equal(wrapper.includes(' -- "$@"'), true);
});
test('missing binaries fail before persistent profile state is written', async t => {
  const { store, binary } = await fixture(t);
  await fs.unlink(binary);
  await assert.rejects(inspectBinary(binary));
  await assert.rejects(createProfile(store, 'ag-work', binary));
  assert.equal((await loadRegistry(store)).profiles.length, 0);
  const result = await capture(process.execPath, [cli, 'create', 'ag-work', '--root', path.join(store.root, 'untouched'), '--binary', binary]);
  assert.equal(result.code, 1);
  await assert.rejects(fs.stat(path.join(store.root, 'untouched')), { code: 'ENOENT' });
});
test('same-profile runs overlap and mutations remain blocked until the last run exits', async t => {
  const { store, binary, inspect } = await fixture(t);
  await createProfile(store, 'ag-a', binary, { inspect });
  await createProfile(store, 'ag-b', binary, { inspect });
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  let finishSecond;
  const pendingSecond = new Promise(resolve => { finishSecond = resolve; });
  t.after(() => { finish(); finishSecond(); });
  const a = runProfile(store, 'ag-a', ['-p', 'a b'], { inspect, execute: async (_binary, args, env) => {
    assert.equal(args[2], '-p'); assert.equal(args[3], 'a b');
    assert.equal(env.HOME, process.env.HOME);
    ready(); await pending; return 17;
  } });
  await started;
  let readySecond;
  const startedSecond = new Promise(resolve => { readySecond = resolve; });
  const second = runProfile(store, 'ag-a', [], { inspect, execute: async (_binary, args, env) => {
    assert.equal(args[0], `--gemini_dir=${profileDir(store, 'ag-a')}/data`);
    assert.equal(env.TMPDIR, `${profileDir(store, 'ag-a')}/tmp`);
    readySecond(); await pendingSecond; return 23;
  } });
  await startedSecond;
  assert.equal((await fs.readdir(path.join(store.root, 'locks'))).length, 2);
  await assert.rejects(removeProfile(store, 'ag-a', { purge: true }), /잠금/);
  await assert.rejects(setupProfile(store, 'ag-a', { mode: 'internal' }, { inspect }), /잠금/);
  await assert.rejects(createProfile(store, 'ag-a', binary, { inspect }), /잠금/);
  await assert.rejects(createProfile(store, 'ag-a', binary, { inspect, recreate: true }), /잠금/);
  await assert.rejects(unlock(store, 'ag-a'), /실행 중/);
  assert.equal(await runProfile(store, 'ag-b', [], { inspect, execute: async () => 0 }), 0);
  finish(); assert.equal(await a, 17);
  assert.equal((await fs.readdir(path.join(store.root, 'locks'))).length, 1);
  await assert.rejects(removeProfile(store, 'ag-a', { purge: true }), /잠금/);
  finishSecond(); assert.equal(await second, 23);
  assert.deepEqual(await fs.readdir(path.join(store.root, 'locks')), []);
  await removeProfile(store, 'ag-a', { purge: true });
});
test('simultaneous launches in separate processes wait for the store lock and retain independent leases', async t => {
  const { store } = await fixture(t);
  const source = `
    import { withLock, lock } from ${JSON.stringify(new URL('../src/storage.mjs', import.meta.url).href)};
    const store = { root: process.argv[1] };
    const release = await withLock(store, () => lock(store, 'ag-work', { shared: true }));
    process.send('ready');
    process.once('message', async () => { await release(); process.disconnect(); });
  `;
  const children = Array.from({ length: 4 }, () => spawn(process.execPath, ['--input-type=module', '-e', source, store.root], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }));
  t.after(() => { for (const child of children) child.kill(); });
  const closed = children.map(child => new Promise(resolve => child.once('close', code => resolve(code))));
  const ready = children.map(child => new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.on('data', bytes => { stderr += bytes; });
    child.once('error', reject);
    child.once('message', message => { assert.equal(message, 'ready'); resolve(); });
    child.once('close', code => reject(new Error(`lease worker exited (${code}): ${stderr}`)));
  }));
  await Promise.all(ready);
  const files = await fs.readdir(path.join(store.root, 'locks'));
  assert.equal(files.length, children.length);
  const owners = await Promise.all(files.map(async file => JSON.parse(await fs.readFile(path.join(store.root, 'locks', file), 'utf8'))));
  assert.deepEqual(new Set(owners.map(owner => owner.pid)), new Set(children.map(child => child.pid)));
  await assert.rejects(lock(store, 'ag-work'), /잠금/);
  children[0].send('stop');
  assert.equal(await closed[0], 0);
  assert.equal((await fs.readdir(path.join(store.root, 'locks'))).length, children.length - 1);
  await assert.rejects(unlock(store, 'ag-work'), /실행 중/);
  for (const child of children.slice(1)) child.send('stop');
  assert.deepEqual(await Promise.all(closed), [0, 0, 0, 0]);
  assert.deepEqual(await fs.readdir(path.join(store.root, 'locks')), []);
});
test('brief store contention is queued instead of rejecting a launch', async t => {
  const { store } = await fixture(t);
  const release = await lock(store, 'store');
  let entered = false;
  const waiting = withLock(store, async () => { entered = true; return 42; });
  assert.equal(entered, false);
  await release();
  assert.equal(await waiting, 42);
  assert.equal(entered, true);
});
test('legacy exclusive profile locks block new runs and similarly named profiles stay independent', async t => {
  const { store, binary, inspect } = await fixture(t);
  await createProfile(store, 'ag-work', binary, { inspect });
  const release = await lock(store, 'ag-work');
  try {
    await assert.rejects(runProfile(store, 'ag-work', [], { inspect }), /잠금/);
    await assert.rejects(lock(store, 'ag-work', { shared: true }), /잠금/);
  } finally { await release(); }
  const shared = await lock(store, 'ag-work-extra', { shared: true });
  try { await removeProfile(store, 'ag-work', { purge: true }); }
  finally { await shared(); }
});
test('changed binaries run silently without compatibility warnings, keep the child exit code and release leases on failure', async t => {
  const { store, binary, inspect } = await fixture(t);
  await createProfile(store, 'ag-work', binary, { inspect });
  await assert.rejects(runProfile(store, 'ag-work', [], { inspect, execute: async () => { throw new Error('spawn fixture'); } }), /spawn fixture/);
  await fs.appendFile(binary, '# replaced\n');
  let executed = false;
  const code = await runProfile(store, 'ag-work', [], { inspect, execute: async () => {
    executed = true;
    await fs.appendFile(binary, '# updated during run\n');
    return 23;
  } });
  assert.equal(code, 23);
  assert.equal(executed, true);
  assert.deepEqual(await doctor(store, { inspect }), [{ name: 'ag-work', ok: true, credentialFile: false }]);
  await setupProfile(store, 'ag-work', { mode: 'internal' }, { inspect });
  assert.equal((await loadRegistry(store)).profiles[0].sha256, await sha256(binary));
  assert.deepEqual(await fs.readdir(path.join(store.root, 'locks')), []);
  await removeProfile(store, 'ag-work');
});
test('platform support allows macOS and Linux 64-bit targets while rejecting unsupported targets', async t => {
  const { binary } = await fixture(t);
  assert.equal(SUPPORTED_PLATFORMS.length, 4);
  for (const [platform, arch] of [['darwin', 'arm64'], ['darwin', 'x64'], ['linux', 'x64'], ['linux', 'arm64']]) {
    assert.equal(isSupportedPlatform(platform, arch), true);
    assert.equal(await checkBinary(binary, { platform, arch }), binary);
  }
  for (const [platform, arch] of [['win32', 'x64'], ['freebsd', 'x64'], ['linux', 'ia32']]) {
    assert.equal(isSupportedPlatform(platform, arch), false);
    await assert.rejects(checkBinary(binary, { platform, arch }), /Linux\(x86_64·arm64\)/);
  }
});
test('binary inspection reports detected or unknown versions without warnings and rejects non-executable files', {
  skip: !isSupportedPlatform(),
}, async t => {
  const { binary } = await fixture(t);
  await fs.writeFile(binary, '#!/bin/sh\necho 1.5.13\n', { mode: 0o700 });
  const detected = await inspectBinary(binary);
  assert.equal(detected.version, '1.5.13');
  assert.equal(detected.warnings, undefined);
  await fs.writeFile(binary, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const info = await inspectBinary(binary);
  assert.equal(info.version, 'unknown');
  assert.equal(info.warnings, undefined);
  await fs.chmod(binary, 0o600);
  await assert.rejects(checkBinary(binary), { code: 'EACCES' });
  await assert.rejects(inspectBinary(binary), { code: 'EACCES' });
});
test('remove preserves credentials, reuse restores them, purge stays within its profile', async t => {
  const { temp, store, binary, inspect } = await fixture(t);
  await createProfile(store, 'ag-a', binary, { inspect });
  await createProfile(store, 'ag-b', binary, { inspect });
  const token = path.join(profileDir(store, 'ag-a'), 'data/antigravity-cli/antigravity-oauth-token');
  await fs.writeFile(token, 'fixture-credential', { mode: 0o600 });
  await removeProfile(store, 'ag-a');
  assert.equal(await fs.readFile(token, 'utf8'), 'fixture-credential');
  await assert.rejects(createProfile(store, 'ag-a', binary, { inspect }), /reuse/);
  await createProfile(store, 'ag-a', binary, { inspect, reuse: true });
  assert.equal(await fs.readFile(token, 'utf8'), 'fixture-credential');
  const outside = path.join(temp, 'keep');
  await fs.writeFile(outside, 'preserve');
  await fs.symlink(outside, path.join(profileDir(store, 'ag-a'), 'nested-link'));
  await removeProfile(store, 'ag-a', { purge: true });
  assert.equal(await fs.readFile(outside, 'utf8'), 'preserve');
  await validateProfile(store, 'ag-b');
  await assert.rejects(fs.stat(profileDir(store, 'ag-a')), { code: 'ENOENT' });
});
test('symlinked roots, profile data, wrappers and loose token permissions are refused', async t => {
  const { temp, store, binary, inspect } = await fixture(t);
  const linked = path.join(temp, 'linked');
  await fs.symlink(store.root, linked);
  await assert.rejects(openStore(linked), /종류/);
  await createProfile(store, 'ag-work', binary, { inspect });
  const dir = profileDir(store, 'ag-work');
  const token = path.join(dir, 'data/antigravity-cli/antigravity-oauth-token');
  await fs.writeFile(token, 'fixture', { mode: 0o644 });
  await fs.chmod(token, 0o644);
  await assert.rejects(runProfile(store, 'ag-work', [], { inspect }), /권한/);
  await fs.unlink(token);
  await fs.rmdir(path.join(dir, 'data/config'));
  await fs.symlink(temp, path.join(dir, 'data/config'));
  await assert.rejects(removeProfile(store, 'ag-work', { purge: true }), /종류/);
  await fs.unlink(path.join(dir, 'data/config'));
  await fs.mkdir(path.join(dir, 'data/config'), { mode: 0o700 });
  const wrapper = path.join(store.root, 'bin/ag-work');
  await fs.unlink(wrapper); await fs.symlink(binary, wrapper);
  await assert.rejects(removeProfile(store, 'ag-work'), /종류/);
});
test('doctor reports credential file presence without reading or printing secret contents', async t => {
  const { store, binary, inspect } = await fixture(t);
  await createProfile(store, 'ag-work', binary, { inspect });
  const file = path.join(profileDir(store, 'ag-work'), 'data/antigravity-cli/antigravity-oauth-token');
  await fs.writeFile(file, 'SECRET user@example.invalid', { mode: 0o600 });
  const report = await doctor(store, { inspect });
  assert.deepEqual(report, [{ name: 'ag-work', ok: true, credentialFile: true }]);
  assert.equal(JSON.stringify(report).includes('SECRET'), false);
  await fs.appendFile(path.join(store.root, 'bin/ag-work'), '# edited');
  assert.equal((await doctor(store, { inspect }))[0].ok, false);
});
test('mutation locks are exclusive and live owners cannot be unlocked', async t => {
  const { store } = await fixture(t);
  const release = await lock(store, 'store');
  await assert.rejects(lock(store, 'store'), /잠금/);
  await assert.rejects(unlock(store, 'store'), /실행 중/);
  await release();
  const again = await lock(store, 'store'); await again();
});
for (const suffix of ['', '.session-one']) test(`unlock preserves a live orphaned child and recovers abandoned leases (${suffix || 'legacy'})`, async t => {
  const { store } = await fixture(t);
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)']);
  t.after(() => child.kill());
  // Obtain an actually exited PID, rather than guessing an unused one.
  const exited = spawn(process.execPath, ['-e', '']);
  const deadPid = exited.pid;
  await new Promise(resolve => exited.once('close', resolve));
  const file = path.join(store.root, `locks/ag-work${suffix}.json`);
  await writeJSON(file, { pid: deadPid, childPid: child.pid, id: 'fixture' });
  await assert.rejects(unlock(store, 'ag-work'), /실행 중/);
  child.kill(); await new Promise(resolve => child.once('close', resolve));
  await unlock(store, 'ag-work');
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});
test('unlock recovers every abandoned session while preserving live and corrupt records', async t => {
  const { store } = await fixture(t);
  const exited = spawn(process.execPath, ['-e', '']);
  const deadPid = exited.pid;
  await new Promise(resolve => exited.once('close', resolve));
  const files = ['ag-work.session-a.json', 'ag-work.session-b.json'].map(file => path.join(store.root, 'locks', file));
  for (const file of files) await writeJSON(file, { pid: deadPid, id: file });
  const release = await lock(store, 'ag-work', { shared: true });
  await assert.rejects(unlock(store, 'ag-work'), /실행 중/);
  for (const file of files) await fs.access(file);
  await release();
  await writeJSON(files[1], { pid: 0, id: 'bad' });
  await assert.rejects(unlock(store, 'ag-work'), /손상/);
  await fs.access(files[0]);
  await writeJSON(files[1], { pid: deadPid, id: 'fixed' });
  await unlock(store, 'ag-work');
  assert.deepEqual(await fs.readdir(path.join(store.root, 'locks')), []);
});
test('registry corruption fails closed without resetting saved state', async t => {
  const { store } = await fixture(t);
  const file = path.join(store.root, 'profiles.json');
  await fs.writeFile(file, '{bad', { mode: 0o600 });
  await assert.rejects(loadRegistry(store), /JSON/);
  assert.equal(await fs.readFile(file, 'utf8'), '{bad');
});
test('runProfile does not invoke --version preflight and ignores leftover legacy notices.json files', {
  skip: !isSupportedPlatform(),
}, async t => {
  const { store, temp } = await fixture(t);
  const invocations = path.join(temp, 'invocations.log');
  const binary = path.join(temp, 'tracked-agy');
  await fs.writeFile(binary, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${shellQuote(invocations)}\nif [ "$1" = --version ]; then echo 1.5.13; exit 0; fi\nexit 0\n`, { mode: 0o700 });
  await createProfile(store, 'ag-work', binary);
  await fs.writeFile(invocations, '');
  // Even a leftover or malformed notices.json from an earlier draft must never block runs or doctor.
  await fs.writeFile(path.join(store.root, 'notices.json'), '{legacy-unused', { mode: 0o644 });
  assert.equal(await runProfile(store, 'ag-work', ['-p', 'ping']), 0);
  const lines = (await fs.readFile(invocations, 'utf8')).trim().split('\n');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /--gemini_dir=.* -p ping/);
  assert.deepEqual(await doctor(store), [{ name: 'ag-work', ok: true, credentialFile: false }]);
});
test('CLI entry works through npm-style symlinks and does not create a store for list', async t => {
  const { temp } = await fixture(t);
  const link = path.join(temp, 'ag-switch'); await fs.symlink(cli, link);
  const version = await capture(process.execPath, [link, '--version']);
  assert.equal(version.output.trim(), JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')).version);
  const missing = path.join(temp, 'missing');
  const list = await capture(process.execPath, [cli, 'list', '--root', missing, '--json']);
  assert.equal(list.code, 0); assert.deepEqual(JSON.parse(list.output), []);
  await assert.rejects(fs.stat(missing), { code: 'ENOENT' });
});
test('spawn runner preserves exit status and reports its child PID', async () => {
  let registered;
  assert.equal(await runChild(process.execPath, ['-e', 'process.exit(23)'], process.env, async pid => { registered = pid; }), 23);
  assert.equal(Number.isSafeInteger(registered), true);
});
