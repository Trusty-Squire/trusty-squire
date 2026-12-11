#!/usr/bin/env node
// Linux real-Chrome regression: a timed-out tab closes while its sibling stays
// usable, and the next session uses the same Chrome. Run after MCP build.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BrokerClient } from '../dist/bot/broker/transport.js';
import { defaultBrokerSocket } from '../dist/bot/broker/discovery.js';
import { browserScopeIsEmpty } from '../dist/bot/browser-scope.js';

if (process.platform !== 'linux') throw new Error('Linux real-Chrome regression');
const root = await mkdtemp(join(process.cwd(), '.kernel-timer-'));
const profile = join(root, 'profile');
const server = createServer((_req, res) => res.end('<html><body>session-ready</body></html>'));
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const broker = spawn(process.execPath, ['dist/bin.js', 'broker'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, TRUSTY_SQUIRE_PROFILE_DIR: profile },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let stderr = '';
broker.stderr.on('data', chunk => { stderr += String(chunk); });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function chromePid() {
  const lines = execFileSync('ps', ['-ww', '-eo', 'pid,args'], { encoding: 'utf8' }).split('\n');
  const rootLine = lines.find(line => line.includes(`--user-data-dir=${profile}`) &&
    !line.includes('--type='));
  assert(rootLine, 'shared Chrome root missing');
  return Number(rootLine.trim().split(/\s+/)[0]);
}
async function observe(client, sessionId) {
  return await client.call('rpc', {
    rpcVersion: 1,
    sessionId,
    method: 'page.observe',
    params: { mode: 'ax' },
  });
}
let client;
try {
  const until = Date.now() + 8000;
  while (Date.now() < until) {
    try { client = await BrokerClient.connect(defaultBrokerSocket(profile)); break; }
    catch { await sleep(50); }
  }
  assert(client, `broker did not attach: ${stderr}`);
  const shared = await client.call('open', { serviceUrl: url, repl: true });
  const sharedLiveBefore = await observe(client, shared.sessionId);
  assert.equal(sharedLiveBefore.ok, true, 'shared session failed initial observe');
  const originalPid = chromePid();
  const ephemeral = await client.call('open', {
    serviceUrl: url,
    repl: true,
    ephemeral: true,
    ephemeralIdleTtlMs: 3000,
  });
  const ephemeralLive = await observe(client, ephemeral.sessionId);
  assert.equal(ephemeralLive.ok, true, 'ephemeral session failed initial observe');
  assert.equal(chromePid(), originalPid, 'ephemeral session disturbed shared Chrome');
  await sleep(3600);
  await assert.rejects(
    observe(client, ephemeral.sessionId),
    err => err?.code === 'stale_lease' && /live REPL session/i.test(err?.message ?? ''),
    'timed-out ephemeral session did not reject with stale_lease after idle expiry',
  );
  const sharedLiveAfter = await observe(client, shared.sessionId);
  assert.equal(sharedLiveAfter.ok, true, 'sibling shared session stopped working');
  const next = await client.call('open', { serviceUrl: url, repl: true });
  assert(typeof next.sessionId === 'string');
  const nextLive = await observe(client, next.sessionId);
  assert.equal(nextLive.ok, true, 'next shared session failed observe');
  assert.equal(chromePid(), originalPid, 'timer restarted shared Chrome');
  console.log('timed-out ephemeral session closed; sibling and next session worked on the original Chrome');
} finally {
  if (client) await client.close().catch(() => undefined);
  broker.kill('SIGINT');
  if (broker.exitCode === null && broker.signalCode === null) {
    await Promise.race([
      new Promise(resolve => broker.once('exit', resolve)),
      sleep(3000).then(() => {
        if (broker.exitCode === null && broker.signalCode === null) broker.kill('SIGKILL');
      }),
    ]);
  }
  const until = Date.now() + 4500;
  while (!(await browserScopeIsEmpty(profile)) && Date.now() < until) await sleep(50);
  await new Promise(resolve => server.close(resolve));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
