import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile, mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import test from 'node:test';
import {agentHome, copyAgentBootstrap} from '../fixtures/agent.mjs';

// Archive markers written by the previous macOS launcher for Node 24.13.1.
const legacyDigests = {
  arm64: '8c039d59f2fec6195e4281ad5b0d02b9a940897b4df7b849c6fb48be6787bba6',
  x64: '527f0578d9812e7dfa225121bda0b1546a6a0e4b5f556295fc8299c272de5fbf',
};
const supported = ['darwin', 'linux'].includes(process.platform) && Object.hasOwn(legacyDigests, process.arch);

async function publishedRuntime(t) {
  const root = await agentHome(t, 'hm-published-gzip-');
  const plugin = join(root, 'plugin');
  const shared = join(root, 'shared');
  const platform = `${process.platform}-${process.arch}`;
  const cache = join(shared, 'runtime', `node-v24.13.1-${platform}`);
  const node = join(cache, 'bin/node');
  const archiveMarker = join(cache, 'archive.sha256');
  const nodeMarker = join(cache, 'node.sha256');
  await copyAgentBootstrap(plugin);
  await mkdir(join(cache, 'bin'), {recursive: true});
  await copyFile(process.execPath, node);
  const sha = createHash('sha256').update(await readFile(node)).digest('hex');
  await writeFile(nodeMarker, sha + '  bin/node\n');
  const env = {HOME: root, PATH: '/usr/bin:/bin', HANAMESH_SHARED_HOME: shared};
  const launch = () => spawnSync('/bin/sh', [join(plugin, 'bin/hm-agent'), 'install-runtime'], {env, encoding: 'utf8'});
  return {archiveMarker, nodeMarker, launch};
}

test('a verified gzip-based Node cache survives a macOS Agent upgrade', {skip: !supported || process.platform !== 'darwin'}, async t => {
  const f = await publishedRuntime(t);
  const legacyMarker = legacyDigests[process.arch] + '\n';
  await writeFile(f.archiveMarker, legacyMarker);
  const result = f.launch();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).runtime.code, 'RUNTIME_READY');
  assert.equal(await readFile(f.archiveMarker, 'utf8'), legacyMarker);

  await writeFile(f.nodeMarker, '0'.repeat(64) + '  bin/node\n');
  const corruptNode = f.launch();
  assert.notEqual(corruptNode.status, 0);
  assert.match(corruptNode.stderr, /HANAMESH_NODE_RUNTIME_CHECKSUM_MISMATCH/);
});

test('an unrelated archive marker is rejected by the POSIX launcher', {skip: !supported}, async t => {
  const f = await publishedRuntime(t);
  const unrelated = process.platform === 'linux'
    ? legacyDigests[process.arch]
    : legacyDigests[process.arch === 'arm64' ? 'x64' : 'arm64'];
  await writeFile(f.archiveMarker, unrelated + '\n');
  const result = f.launch();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /HANAMESH_NODE_RUNTIME_CHECKSUM_MISMATCH/);
});
