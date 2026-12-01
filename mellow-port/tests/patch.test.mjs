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
export const startBot = async () => {
  try {
    await initSession(process.env.SESSION_ID);
    await validateCreds();
  } catch (error) {
    process.exit(0);
  }
  const { state, saveCreds } = await useMultiFileAuthState("session");
  sock.ev.on("creds.update", saveCreds);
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

test('after an automatic restart the "connected" DM is skipped; a normal start still sends it', async () => {
  const fixture = `let hasSent = false;
export async function connectionUpdate(sock, { connection }) {
  if (connection === "open") {
    if (!hasSent) { await sock.sendMessage('owner', { text: 'connected' }); hasSent = true; }
  }
}
`;
  for (const quietBoot of [true, false]) {
    const h = await patcher(fixture);
    h.patch.apply();
    const source = h.files.get(path.join(root, 'index.js'));
    const context = vm.createContext({ process: { env: {} }, console, print() {} });
    const hook = new vm.SyntheticModule(['attachRf', 'consumeQuietBoot'], function () {
      this.setExport('attachRf', async () => {});
      this.setExport('consumeQuietBoot', () => quietBoot);
    }, { context });
    await hook.link(() => {});
    await hook.evaluate();
    const mod = new vm.SourceTextModule(source, { context, importModuleDynamically: () => hook });
    await mod.link(() => {});
    await mod.evaluate();
    const sent = [];
    await mod.namespace.connectionUpdate({ sendMessage: async (_j, c) => sent.push(c.text) }, { connection: 'open' });
    assert.deepEqual(sent, quietBoot ? [] : ['connected']);
  }
});

test('session stamps replace Mellow\'s loader and strip back to the original lines', async () => {
  const h = await patcher();
  const results = h.patch.apply();
  for (const m of ['RF-PATCH:session', 'RF-PATCH:session-validate', 'RF-PATCH:auth-state', 'RF-PATCH:session-guard']) {
    assert.equal(results.find(r => r.marker === m).status, 'applied');
  }
  const src = h.files.get(path.join(root, 'index.js'));
  const code = src.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(code, /await initSession\(|await validateCreds\(\)/); // Mellow's loader no longer runs
  assert.match(code, /rfSession\.prepareSession\(process\.env\.SESSION_ID\)/);
  assert.match(code, /markOnlineOnConnect[^\n]*\n[\s\S]*?\.\.\.\(globalThis\.__rfPairing \|\| \{\}\),/); // pairing overrides come after Mellow's browser
  assert.match(code, /sock\.ev\.on\("creds\.update", saveCreds\);\n  try \{ \(await import\("\.\/rf\/lib\/session-guard\.js"\)\)\.attachSessionGuard\(sock, state\)/);
  // Session keys go through the crash-safe store, with Baileys' own as the fallback.
  assert.doesNotMatch(code, /^  const \{ state, saveCreds \} = await useMultiFileAuthState\("session"\);/m);
  assert.match(code, /const \{ state, saveCreds \} = await import\("\.\/rf\/lib\/auth-state\.js"\)\n\s+\.then\(\(m\) => m\.useSafeMultiFileAuthState\("session"\)\)\n\s+\.catch\([^\n]*return useMultiFileAuthState\("session"\); \}\);/);
  // Re-applying without git strips each stamp back to the original line first.
  h.patch.apply();
  assert.equal(h.files.get(path.join(root, 'index.js')), src);
  assert.equal((src.match(/RF-PATCH:session START/g) || []).length, 1);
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
