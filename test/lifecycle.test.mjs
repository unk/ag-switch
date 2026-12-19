import test from 'node:test';
import assert from 'node:assert/strict';
import { accessSync, constants as fsConstants } from 'node:fs';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createProfile, setupProfile, removeProfile, launcherText, doctor } from '../src/profiles.mjs';
import { openStore, loadRegistry, saveRegistry, profileDir, atomicWrite } from '../src/storage.mjs';
import { sha256, isSupportedPlatform } from '../src/runtime.mjs';
import { configure } from '../src/prompts.mjs';
import { parse } from '../src/cli.mjs';

const exec = promisify(execFile);
const isolatedEnv = { ...process.env, PATH: '/usr/bin:/bin' };
function findShell(name) {
  for (const dir of [...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean), '/bin', '/usr/bin']) {
    const candidate = path.join(dir, name);
    try { accessSync(candidate, fsConstants.X_OK); return candidate; } catch {}
  }
  return null;
}
async function fixture(t) {
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'ag-switch-lifecycle-'));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const source = path.join(temp, "npx's cache");
  await fs.mkdir(source);
  await fs.cp(fileURLToPath(new URL('../src', import.meta.url)), path.join(source, 'src'), { recursive: true });
  await fs.copyFile(fileURLToPath(new URL('../package.json', import.meta.url)), path.join(source, 'package.json'));
  const binary = path.join(temp, 'fake-agy');
  await fs.writeFile(binary, '#!/bin/sh\nprintf \'<%s>\\n\' "$@"\n', { mode: 0o700 });
  if (!isSupportedPlatform()) {
    const runtime = path.join(source, 'src/runtime.mjs');
    await fs.writeFile(runtime, (await fs.readFile(runtime, 'utf8')).replace("platform: 'darwin', arch: 'arm64'", `platform: '${process.platform}', arch: '${process.arch}'`));
  }
  const store = await openStore(path.join(temp, "store's space"), true);
  const cli = path.join(source, 'src/cli.mjs');
  const binDir = path.join(temp, 'bin');
  const rcPath = path.join(temp, '.zshrc');
  const inspect = async binary => ({ binary, sha256: await sha256(binary), version: 'fixture' });
  const command = (...args) => exec(process.execPath, [cli, ...args, '--root', store.root], { env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin` } });
  return { temp, source, store, binary, inspect, cli, binDir, rcPath, command };
}
const tokenPath = (store, name = 'ag-c') => path.join(profileDir(store, name), 'data/antigravity-cli/antigravity-oauth-token');

test('CLI and installed launcher keep running silently across agy updates with clean doctor output', async t => {
  const { store, binary, binDir, command } = await fixture(t);
  const versionScript = version => `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = --version ]; then echo ${version}; exit 0; fi\ndone\nprintf '<%s>\\n' "$@"\nexit 17\n`;
  await fs.writeFile(binary, versionScript('1.5.9'));
  const created = await command('create', 'ag-c', '--binary', binary, '--launcher', 'script', '--bin-dir', binDir);
  assert.equal(created.stderr, '');
  assert.equal((await loadRegistry(store)).profiles[0].version, '1.5.9');
  await fs.writeFile(tokenPath(store), 'synthetic credential', { mode: 0o600 });
  await fs.writeFile(binary, versionScript('1.5.13'));
  const launched = await exec(path.join(binDir, 'ag-c'), ['--version']);
  assert.equal(launched.stdout.trim(), '1.5.13');
  assert.equal(launched.stderr, '');
  await assert.rejects(exec(path.join(binDir, 'ag-c'), ['-p', 'hello world']), error => {
    assert.equal(error.code, 17);
    assert.equal(error.stderr, '');
    assert.match(error.stdout, /<hello world>/);
    assert.match(error.stdout, /--gemini_dir=/);
    return true;
  });
  const report = JSON.parse((await command('doctor', '--json', '--binary', binary)).stdout);
  assert.equal(report[0].version, '1.5.13');
  assert.ok(report.every(item => item.ok && item.warnings === undefined));
  const textReport = (await command('doctor', '--binary', binary)).stdout;
  assert.doesNotMatch(textReport, /WARN|안내:/);
  assert.match(textReport, /OK agy: 1\.5\.13/);
  assert.match(textReport, /OK ag-c:/);
  const updated = await command('setup', 'ag-c', '--launcher', 'script');
  assert.equal(updated.stderr, '');
  assert.equal((await loadRegistry(store)).profiles[0].version, '1.5.13');
  assert.equal(await fs.readFile(tokenPath(store), 'utf8'), 'synthetic credential');
  assert.deepEqual(await fs.readdir(path.join(store.root, 'locks')), []);
});

test('legacy registrations with prior verified/warnings metadata run arbitrary agy updates without notices', async t => {
  const { store, binary, cli, command } = await fixture(t);
  await fs.writeFile(binary, '#!/bin/sh\necho 1.5.13\n');
  assert.equal((await command('create', 'ag-c', '--binary', binary, '--launcher', 'internal')).stderr, '');
  assert.equal((await command('create', 'ag-w', '--binary', binary, '--launcher', 'internal')).stderr, '');
  const registry = await loadRegistry(store);
  registry.profiles[0].sha256 = 'b7a13e53c9f49921692676ef8edc2e60ceb67064c00bc732d9a364ec3ad75b32';
  registry.profiles[0].version = '1.4.7';
  registry.profiles[0].verified = true;
  registry.profiles[1].sha256 = '1'.repeat(64);
  registry.profiles[1].version = '1.5.9';
  registry.profiles[1].warnings = ['legacy warning'];
  await saveRegistry(store, registry);

  for (const nextVersion of ['1.5.13', '1.6.0']) {
    await fs.writeFile(binary, `#!/bin/sh\necho ${nextVersion}\n`);
    const fromWrapper = await exec(path.join(store.root, 'bin/ag-c'), ['--version']);
    assert.equal(fromWrapper.stdout.trim(), nextVersion);
    assert.equal(fromWrapper.stderr, '');
    const fromCli = await exec(process.execPath, [cli, 'run', 'ag-w', '--root', store.root, '--', '--version']);
    assert.equal(fromCli.stdout.trim(), nextVersion);
    assert.equal(fromCli.stderr, '');
    const report = JSON.parse((await command('doctor', '--json', '--binary', binary)).stdout);
    assert.equal(report.length, 3);
    assert.equal(report[0].version, nextVersion);
    assert.ok(report.every(item => item.ok && item.warnings === undefined));
  }
  assert.equal(await fs.stat(path.join(store.root, 'notices.json')).catch(e => e.code), 'ENOENT');
});

test('CLI same-name create edits in place, remove/reuse restores shell and named execution', async t => {
  const { store, binary, binDir, rcPath, command } = await fixture(t);
  const zsh = findShell('zsh');
  const bash = findShell('bash');
  const shellName = zsh ? 'zsh' : 'bash';
  const shellBin = zsh ?? bash;
  assert.ok(shellBin, 'neither zsh nor bash found');
  await command('create', 'ag-c', '--binary', binary, '--launcher', 'both', '--shell', shellName, '--rc', rcPath, '--bin-dir', binDir);
  await fs.writeFile(tokenPath(store), 'synthetic credential', { mode: 0o600 });
  const before = await loadRegistry(store);
  const rc = await fs.readFile(rcPath, 'utf8');
  assert.match((await command('create', 'ag-c')).stdout, /실행 설정 변경/);
  assert.equal((await loadRegistry(store)).profiles.length, 1);
  assert.equal((await loadRegistry(store)).profiles[0].createdAt, before.profiles[0].createdAt);
  assert.equal(await fs.readFile(rcPath, 'utf8'), rc);
  await command('remove', 'ag-c', '--yes');
  assert.equal(await fs.readFile(rcPath, 'utf8'), '');
  await assert.rejects(command('create', 'ag-c'), error => /--reuse \/ --recreate/.test(error.stderr));
  await command('create', 'ag-c', '--reuse');
  assert.equal(await fs.readFile(rcPath, 'utf8'), rc);
  assert.equal(await fs.readFile(tokenPath(store), 'utf8'), 'synthetic credential');
  const { stdout } = await exec('/bin/sh', ['-c', 'ag-c -p "one two"'], { env: { ...process.env, PATH: `${binDir}:/usr/bin:/bin` } });
  assert.match(stdout, /<one two>/);
  assert.match(stdout, /--gemini_dir=/);
  const alias = shellName === 'zsh'
    ? await exec(shellBin, ['-f', '-c', 'source "$1"; eval \'ag-c --version\'', '_', rcPath])
    : await exec(shellBin, ['-c', 'shopt -s expand_aliases; source "$1"; eval \'ag-c --version\'', '_', rcPath]);
  assert.match(alias.stdout, /<--version>/);
});

test('created launchers survive deletion of the npx/source package', async t => {
  const { store, binary, binDir, source, command } = await fixture(t);
  await command('create', 'ag-c', '--binary', binary, '--launcher', 'script', '--bin-dir', binDir);
  const wrapper = await fs.readFile(path.join(store.root, 'bin/ag-c'), 'utf8');
  assert.ok(!wrapper.includes(source));
  await fs.rm(source, { recursive: true });
  const result = await exec(path.join(binDir, 'ag-c'), ['--version']);
  assert.match(result.stdout, /<--version>/);
  assert.deepEqual(await fs.readdir(path.join(store.root, 'locks')), []);
});

test('recreate archives credentials and conversations and keeps the installed command usable', async t => {
  const { store, binary, binDir, command } = await fixture(t);
  await command('create', 'ag-c', '--binary', binary, '--launcher', 'script', '--bin-dir', binDir);
  await fs.writeFile(tokenPath(store), 'synthetic credential', { mode: 0o600 });
  await fs.writeFile(path.join(profileDir(store, 'ag-c'), 'data/history'), 'conversation');
  const result = await command('create', 'ag-c', '--recreate');
  assert.match(result.stdout, /프로필 재생성/);
  const archives = await fs.readdir(path.join(store.root, 'backups'));
  assert.equal(archives.length, 1);
  const archive = path.join(store.root, 'backups', archives[0]);
  assert.equal(await fs.readFile(path.join(archive, 'data/antigravity-cli/antigravity-oauth-token'), 'utf8'), 'synthetic credential');
  assert.equal(await fs.readFile(path.join(archive, 'data/history'), 'utf8'), 'conversation');
  assert.equal((await fs.stat(archive)).mode & 0o777, 0o700);
  await assert.rejects(fs.stat(tokenPath(store)), { code: 'ENOENT' });
  assert.match((await exec(path.join(binDir, 'ag-c'), ['--version'])).stdout, /<--version>/);
  await command('remove', 'ag-c', '--yes');
  assert.match((await command('create', 'ag-c', '--recreate')).stdout, /프로필 재생성/);
});

test('setup migrates legacy launchers from a removed installation and repairs missing launchers', async t => {
  const { store, binary, inspect, binDir, temp } = await fixture(t);
  await createProfile(store, 'ag-c', binary, { inspect, env: isolatedEnv });
  const registry = await loadRegistry(store);
  delete registry.profiles[0].launcher;
  await saveRegistry(store, registry);
  const wrapper = path.join(store.root, 'bin/ag-c');
  await atomicWrite(wrapper, launcherText(store, 'ag-c', { node: process.execPath, cli: path.join(temp, "missing's npx cache/src/cli.mjs") }), 0o700);
  await setupProfile(store, 'ag-c', { mode: 'script', binDir }, { inspect, env: isolatedEnv });
  assert.equal((await doctor(store, { inspect, env: isolatedEnv }))[0].ok, true);
  assert.ok(!(await fs.readFile(wrapper, 'utf8')).includes('missing'));
  await fs.unlink(wrapper);
  await setupProfile(store, 'ag-c', { mode: 'script', binDir }, { inspect, env: isolatedEnv });
  assert.equal((await doctor(store, { inspect, env: isolatedEnv }))[0].ok, true);
});

test('failed recreation restores original data, registry, shell and launchers', async t => {
  const { temp, store, binary, inspect, binDir, rcPath } = await fixture(t);
  await createProfile(store, 'ag-c', binary, { inspect, env: isolatedEnv, integration: { mode: 'both', shell: 'zsh', rcPath, binDir } });
  await fs.writeFile(tokenPath(store), 'synthetic credential', { mode: 0o600 });
  const registry = await loadRegistry(store);
  const rc = await fs.readFile(rcPath, 'utf8');
  const wrapper = await fs.readFile(path.join(store.root, 'bin/ag-c'), 'utf8');
  const badParent = path.join(temp, 'blocked');
  await fs.mkdir(badParent, { mode: 0o777 });
  await fs.chmod(badParent, 0o777);
  await assert.rejects(createProfile(store, 'ag-c', binary, { inspect, env: isolatedEnv, recreate: true, integration: { mode: 'both', shell: 'zsh', rcPath, binDir: badParent } }), /권한/);
  assert.equal(await fs.readFile(tokenPath(store), 'utf8'), 'synthetic credential');
  assert.deepEqual(await loadRegistry(store), registry);
  assert.equal(await fs.readFile(rcPath, 'utf8'), rc);
  assert.equal(await fs.readFile(path.join(store.root, 'bin/ag-c'), 'utf8'), wrapper);
  assert.equal((await doctor(store, { inspect, env: isolatedEnv }))[0].ok, true);
});

test('legacy retained data without saved settings can be reused and mutually exclusive actions fail', async t => {
  const { store, binary, inspect } = await fixture(t);
  await createProfile(store, 'ag-c', binary, { inspect, env: isolatedEnv });
  await removeProfile(store, 'ag-c');
  const marker = path.join(profileDir(store, 'ag-c'), 'profile.json');
  const owner = JSON.parse(await fs.readFile(marker, 'utf8'));
  delete owner.settings;
  await atomicWrite(marker, JSON.stringify(owner));
  await createProfile(store, 'ag-c', binary, { inspect, env: isolatedEnv, reuse: true });
  assert.equal((await doctor(store, { inspect, env: isolatedEnv }))[0].ok, true);
  assert.throws(() => parse(['create', 'ag-c', '--reuse', '--recreate']), /함께/);
});

for (const retained of [false, true]) test(`wizard accepts an existing name and offers edit/restore, recreate and cancel (retained=${retained})`, async () => {
  const existing = { name: 'ag-c', binary: '/fake/agy', retained, integration: { mode: 'script', scriptPath: '/tmp/bin/ag-c' } };
  for (const action of ['reuse', 'recreate', 'cancel']) {
    let lookedUp = false, planned = false;
    const ui = {
      text: async (_label, { initial, validate }) => validate(initial || 'ag-c'),
      select: async (_label, choices, initial) => {
        if (choices.some(c => c.value === 'cancel')) { assert.equal(initial, 'reuse'); return action; }
        assert.equal(initial, 'script'); return initial;
      },
      print: () => {}, confirm: async () => true,
    };
    const result = await configure({}, { ui, lookup: async name => { assert.equal(name, 'ag-c'); lookedUp = true; return existing; }, preflight: async config => { planned = true; assert.equal(config.integration.binDir, '/tmp/bin'); } });
    assert.equal(lookedUp, true);
    assert.equal(planned, action !== 'cancel');
    if (action === 'cancel') assert.equal(result, null);
    else { assert.equal(result.reuse, action === 'reuse'); assert.equal(result.recreate, action === 'recreate'); }
  }
});
