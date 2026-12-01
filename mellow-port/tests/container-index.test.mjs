import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

// Run the actual launcher with real temporary files, fake Git/install/PM2,
// and a fixture session. Never connect to WhatsApp or access the live DB.
const source = fs.readFileSync(new URL('../container-index.js', import.meta.url), 'utf8')
  .replace(/^const SESSION_ID\s*=.*$/m, 'const SESSION_ID = "fixture-session";');

function put(root, relative, text = 'fixture') {
  const target = path.join(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
}

async function boot(t, initial = {}, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-launcher-test-'));
  t.after(() => {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.ok(path.basename(root).startsWith('rf-launcher-test-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const [file, text] of Object.entries(initial)) put(root, file, text);
  const calls = [], logs = [];
  const resolve = (...parts) => path.resolve(root, ...parts);
  const mockedFs = {};
  for (const name of ['existsSync', 'lstatSync', 'mkdirSync', 'mkdtempSync', 'readdirSync', 'rmSync', 'writeFileSync']) {
    mockedFs[name] = (file, ...args) => fs[name](resolve(file), ...args);
  }
  mockedFs.cpSync = (from, to, opts) => fs.cpSync(resolve(from), resolve(to), opts);
  const mockedProcess = { cwd: () => root, execPath: 'fixture-node', env: {} };
  const childProcess = {
    execFileSync(command, args) {
      calls.push([command, ...args]);
      if (options.badGit) throw new Error('missing HEAD');
      return Buffer.from('fixture-revision');
    },
    execSync(command) {
      calls.push(command);
      if (options.installFailure && command.startsWith('yarn install')) throw new Error('fixture disk full');
      return Buffer.from('');
    },
    spawn(command, args) {
      calls.push([command, ...args]);
      const child = new EventEmitter();
      if (command === 'git') {
        queueMicrotask(() => {
          const staging = args.at(-1);
          if (!options.cloneFailure) {
            put(staging, 'package.json', '{"name":"mellow","type":"module"}');
            if (!options.incompleteClone) put(staging, 'index.js', '// base entry');
            put(staging, 'lib/handlers.js', '// upstream handler');
            put(staging, 'lib/command.js', '// upstream registry');
            put(staging, '.git/HEAD', 'new upstream HEAD');
          }
          child.emit('close', options.cloneFailure ? 128 : 0);
        });
      }
      return child;
    },
  };
  const context = vm.createContext({
    process: mockedProcess,
    console: Object.fromEntries(['log', 'error', 'warn'].map(name => [name, (...args) => logs.push(args.join(' '))])),
  });
  const imports = {
    child_process: childProcess, fs: mockedFs,
    os: { default: { homedir: () => root } },
    path: { default: { ...path, resolve } },
  };
  const module = new vm.SourceTextModule(source, { context });
  await module.link(name => {
    const values = imports[name];
    assert.ok(values, `Unexpected import: ${name}`);
    return new vm.SyntheticModule(Object.keys(values), function () {
      for (const [key, value] of Object.entries(values)) this.setExport(key, value);
    }, { context });
  });
  await module.evaluate();
  return { root, calls, logs, exitCode: mockedProcess.exitCode || 0 };
}

const clones = run => run.calls.filter(call => Array.isArray(call) && call[0] === 'git' && call[1] === 'clone');
const starts = run => run.calls.filter(call => Array.isArray(call) && call[0] === 'yarn' && call[1] === 'start');
const read = (run, file) => fs.readFileSync(path.join(run.root, 'mellow-md', file), 'utf8');
const assertNoStaging = run => assert.equal(fs.readdirSync(run.root).some(name => name.startsWith('.mellow-bootstrap-')), false);

test('overlay-only installation recovers missing base files and preserves user files', async t => {
  const initial = {
    'mellow-md/config.env': 'existing config',
    'mellow-md/session/creds.json': 'existing auth',
    'mellow-md/rf/db/redflag.db': 'fixture database',
    'mellow-md/lib/handlers.js': '// custom handler',
    'mellow-md/plugins/custom.js': '// custom plugin',
  };
  const run = await boot(t, initial);
  assert.equal(run.exitCode, 0);
  assert.equal(clones(run).length, 1);
  assert.notEqual(clones(run)[0].at(-1), path.join(run.root, 'mellow-md'));
  for (const [file, text] of Object.entries(initial)) assert.equal(fs.readFileSync(path.join(run.root, file), 'utf8'), text);
  assert.match(read(run, 'package.json'), /mellow/);
  assert.equal(read(run, 'lib/command.js'), '// upstream registry');
  assert.equal(starts(run).length, 1);
  assert.ok(run.calls.some(call => typeof call === 'string' && call.includes('rf/patch.mjs apply')));
  assertNoStaging(run);
});

test('fresh installation reaches PM2 startup on its first run', async t => {
  const run = await boot(t);
  assert.equal(run.exitCode, 0);
  assert.equal(starts(run).length, 1);
  assert.match(read(run, 'config.env'), /SESSION_ID=fixture-session/);
  assert.equal(run.calls.filter(call => typeof call === 'string' && call.startsWith('yarn install')).length, 1);
  assertNoStaging(run);
});

test('valid installation starts without cloning or reinstalling dependencies', async t => {
  const run = await boot(t, {
    'mellow-md/package.json': '{}', 'mellow-md/index.js': '// entry',
    'mellow-md/node_modules/.yarn-integrity': '',
    'mellow-md/node_modules/@whiskeysockets/baileys/package.json': '{}',
    'mellow-md/node_modules/.bin/pm2': '',
  });
  assert.equal(clones(run).length, 0);
  assert.equal(starts(run).length, 1);
  assert.equal(run.calls.some(call => typeof call === 'string' && call.startsWith('yarn install')), false);
});

test('damaged checkout recovers its installed revision and retains Git metadata', async t => {
  const run = await boot(t, { 'mellow-md/.git/HEAD': 'existing HEAD' });
  assert.equal(clones(run)[0].at(-2), path.join(run.root, 'mellow-md'));
  assert.equal(read(run, '.git/HEAD'), 'existing HEAD');
  assert.equal(starts(run).length, 1);
});

test('clone failure preserves the folder, reports failure and never starts PM2', async t => {
  const run = await boot(t, { 'mellow-md/config.env': 'existing config' }, { cloneFailure: true });
  assert.equal(run.exitCode, 1);
  assert.equal(read(run, 'config.env'), 'existing config');
  assert.equal(starts(run).length, 0);
  assert.ok(run.logs.some(line => line.includes('Git clone failed with code 128')));
  assertNoStaging(run);
});

test('incomplete recovered base is rejected before changing existing files', async t => {
  const run = await boot(t, { 'mellow-md/config.env': 'existing config' }, { incompleteClone: true });
  assert.equal(run.exitCode, 1);
  assert.equal(read(run, 'config.env'), 'existing config');
  assert.equal(fs.existsSync(path.join(run.root, 'mellow-md/package.json')), false);
  assert.equal(starts(run).length, 0);
  assertNoStaging(run);
});

test('dependency installation failure is reported instead of launching a broken bot', async t => {
  const run = await boot(t, { 'mellow-md/package.json': '{}', 'mellow-md/index.js': '// entry' }, { installFailure: true });
  assert.equal(run.exitCode, 1);
  assert.equal(starts(run).length, 0);
  assert.ok(run.logs.some(line => line.includes('Dependency installation failed')));
});
