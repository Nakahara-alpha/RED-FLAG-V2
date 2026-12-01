import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as url from 'node:url';
import vm from 'node:vm';
import { loadModule, root } from './support.mjs';

// Current Mellow connection/config anchors, reduced to a runnable fixture.
const upstream = `const options = {
    markOnlineOnConnect: process.env.ALWAYS_ONLINE === "true" || false,
};
export async function connectionUpdate(sock, { connection }) {
  if (connection === "open") {
    await sock.sendMessage('fixture', { text: 'connection greeting' });
    print("connection", "Connected to whatsapp");
  }
}
`;

async function patcher(source = upstream) {
  const files = new Map([
    [path.join(root, 'index.js'), source],
    [path.join(root, 'lib/handlers.js'), fs.readFileSync(path.join(root, 'lib/handlers.js'), 'utf8')],
  ]);
  const restores = [];
  const patch = await loadModule('rf/patch.mjs', { stubs: {
    fs: { default: { readFileSync: file => files.get(file), writeFileSync: (file, text) => files.set(file, text) } },
    path: { default: path }, url: { fileURLToPath: url.fileURLToPath },
    child_process: { execSync: command => { restores.push(command); throw new Error('fixture has no Git'); } },
  } });
  return { patch, files, restores };
}

test('patching is idempotent without Git and preserves the custom handler', async () => {
  const h = await patcher();
  assert.ok(h.patch.apply().every(r => r.status === 'applied'));
  const first = [...h.files];
  assert.ok(h.patch.apply().every(r => r.status === 'applied'));
  assert.deepEqual([...h.files], first);
  assert.ok(h.restores.every(c => c === 'git checkout -- index.js'));
  assert.ok(h.files.get(path.join(root, 'lib/handlers.js')).includes('handler reliability fix 11.05'));
  for (const [, source] of h.files) new vm.SourceTextModule(source);
});

test('hooks attach before a greeting can fail on an otherwise connected socket', async () => {
  const h = await patcher();
  h.patch.apply();
  const source = h.files.get(path.join(root, 'index.js'));
  let attached = 0;
  const context = vm.createContext({ process: { env: {} }, console, print() {} });
  const hook = new vm.SyntheticModule(['attachRf'], function () {
    this.setExport('attachRf', async () => { attached++; });
  }, { context });
  await hook.link(() => {});
  await hook.evaluate();
  const mod = new vm.SourceTextModule(source, { context, importModuleDynamically: () => hook });
  await mod.link(() => {});
  await mod.evaluate();
  await assert.rejects(mod.namespace.connectionUpdate({ sendMessage: async () => { throw new Error('greeting failed'); } }, { connection: 'open' }), /greeting failed/);
  assert.equal(attached, 1);
});

test('an incompatible upstream anchor is reported', async () => {
  const h = await patcher('export const changed = true;');
  const results = h.patch.apply();
  assert.equal(results.find(r => r.marker === 'RF-PATCH:hooks').status, 'anchor-missing');
});

// Optional compatibility check against a downloaded public upstream snapshot.
if (process.env.RF_UPSTREAM_FIXTURE) {
  test('all index patches apply to the supplied actual Mellow upstream source', async () => {
    const h = await patcher(fs.readFileSync(process.env.RF_UPSTREAM_FIXTURE, 'utf8'));
    assert.ok(h.patch.apply().every(r => r.status === 'applied'));
    new vm.SourceTextModule(h.files.get(path.join(root, 'index.js')));
  });
}
