// Run after build. On a server-usage deployment, update the pin from the production receipt.
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentEventForFact, agentInstallEventForFact, agentSigningJSON } from '../lib/core/agent-event.js';
import { computeEventForTurn, computeSigningJSON } from '../lib/core/compute-event.js';

const repo = 'https://github.com/yzsnstotz/hanamesh-server-usage.git';
const { tag, sha } = JSON.parse(readFileSync(new URL('./deployed-server-usage.json', import.meta.url), 'utf8'));
if (typeof tag !== 'string' || !/^v\d+\.\d+\.\d+$/.test(tag) ||
    typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
  throw new Error('Expected a release tag and full commit SHA in deployed-server-usage.json');
}

async function loadServer(dir) {
  function run(command, ...args) {
    // Let the gate's Git helper handle private access. Never echo transport diagnostics.
    const result = spawnSync(command, args, {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    if (result.status !== 0) throw new Error(`${command} ${args[0]} failed for server-usage ${tag} (${result.error?.code ?? result.signal ?? result.status})`);
    return result.stdout.trim();
  }
  const ref = `refs/tags/${tag}`;
  run('git', 'init', '--quiet');
  run('git', 'fetch', '--quiet', '--depth=1', '--no-tags', repo, `${ref}:${ref}`);
  const commit = run('git', 'rev-parse', '--verify', `${ref}^{commit}`);
  if (commit !== sha) throw new Error(`server-usage ${tag} resolves to ${commit}, expected ${sha}`);
  run('git', 'archive', '--format=tar', '--output=server.tar', commit, 'src');
  run('tar', '-xf', 'server.tar');

  // Node strips types but resolves literal extensions. Only rewrite relative TS dependencies.
  const src = join(dir, 'src');
  for (const entry of readdirSync(src, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    const file = join(entry.parentPath, entry.name);
    const original = readFileSync(file, 'utf8');
    const rewritten = original.replace(/(\bfrom\s*|\bimport\s*(?:\(\s*)?)(['"])(\.\.?\/[^'"\n]+)\.js\2/g,
      (match, prefix, quote, path) => existsSync(resolve(entry.parentPath, path + '.ts'))
        ? `${prefix}${quote}${path}.ts${quote}` : match);
    if (rewritten !== original) writeFileSync(file, rewritten);
  }
  return import(pathToFileURL(join(src, 'events.ts')).href);
}

const dir = mkdtempSync(join(tmpdir(), 'usage-server-wire-'));
try {
  const { validateAgentEvent, verifyEventSignature } = await loadServer(dir);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const deviceId = publicKey.export({ format: 'jwk' }).x;
  const consentId = randomUUID();
  const now = '2026-12-15T05:00:00.000Z';
  const rows = [];

  function check(name, event, json) {
    const signature = sign(null, Buffer.from(json), privateKey).toString('base64url');
    const wire = JSON.parse(JSON.stringify({ ...event, signature }));
    let verdict;
    try {
      const validated = validateAgentEvent(wire);
      verdict = verifyEventSignature(validated, deviceId) === true ? 'ACCEPTED' : 'SIGNATURE_MISMATCH';
    } catch (error) {
      verdict = `REJECTED ${error.code ?? error.name}`;
    }
    rows.push({ name, verdict });
  }

  const agents = ['claude', 'codex', 'antigravity'];
  const hanaRef = 'hanamesh-usage';
  const feature = 'mcp:hanamesh_status';
  for (const channel of agents) {
    const fact = { factId: 'f-' + channel, hanaRef, occurredAt: now, channel, feature, success: true };
    const use = agentEventForFact(deviceId, fact, consentId);
    check(`${channel} use`, use, agentSigningJSON(use));
    const remote = agentEventForFact(deviceId, {
      ...fact, factId: 'r-' + channel, remote: { remotePluginId: 'rp1', name: 'Remote' },
    }, consentId);
    check(`${channel} use+remote`, remote, agentSigningJSON(remote));
    const install = agentInstallEventForFact(deviceId, { ...fact, feature: 'skill:hm-setup', success: null }, consentId);
    check(`${channel} install`, install, agentSigningJSON(install));
  }

  const usage = {
    provider: 'google', model: 'gemini-3.1-pro-preview', calls: 2, inputTokens: 17867,
    cacheWriteTokens: 0, cacheWrite5mTokens: null, cacheWrite1hTokens: null,
    cacheReadTokens: 12944, outputTokens: 123, reasoningTokens: 82,
  };
  for (const channel of [...agents, 'dsh']) {
    function compute(label, fields) {
      const eventId = randomUUID();
      const context = channel === 'dsh' ? { channel } : { channel, feature, success: true };
      const nonce = channel === 'dsh' ? 'n-' + eventId : `g${consentId}.n${eventId.slice(0, 8)}`;
      const event = computeEventForTurn({ ...context, deviceId, hanaRef, eventId, nonce },
        'turn-' + channel + label, now, { ...usage, ...fields });
      check(`${channel} compute ${label}`, event, computeSigningJSON(event));
    }
    compute('with promptTokens', { promptTokens: 30811 });
    compute('without promptTokens', {});
    if (channel === 'claude') {
      compute('TTL split + promptTokens', {
        provider: 'anthropic', model: 'claude-sonnet-4-5', promptTokens: 4096,
        cacheWriteTokens: 300, cacheWrite5mTokens: 100, cacheWrite1hTokens: 200,
      });
    }
  }

  const fail = rows.filter(row => row.verdict !== 'ACCEPTED').length;
  console.log(JSON.stringify({ tag, sha, rows, fail }, null, 2));
  if (fail) process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true });
}
