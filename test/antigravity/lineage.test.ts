import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  classifyOwnership,
  findBrokenLinks,
  isDescendantOf,
  readLineageStore,
  recordSpawnLineage,
  removeStaleInstances,
  reparentTargets,
  repairBrokenLinks,
  scanStaleInstances,
  setParentRevocation,
  transferDirectChildren,
} from '../../src/adapters/antigravity/lineage.ts';
import { formatWindowManageResult, manageWindows } from '../../src/adapters/antigravity/windows.ts';
import { writeAtomicPrivateJson } from '../../src/adapters/antigravity/store.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const builtHookPath = join(repoRoot, 'plugins/antigravity/dist/hook.js');
const builtBrokerUrl = pathToFileURL(join(repoRoot, 'plugins/antigravity/dist/transport/broker/broker.js'));
const root = mkdtempSync(join(tmpdir(), 'pi-comms-lineage-'));

after(() => {
  rmSync(root, { recursive: true, force: true });
});

async function runHook(stdinObj: unknown): Promise<{ stdout: string; code: number | null }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [builtHookPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.on('error', rejectPromise);
    child.on('close', (code) => resolvePromise({ stdout, code }));
    child.stdin.end(JSON.stringify(stdinObj));
  });
}

test('lineage store tracks multi-level trees, orphans, cycles, revocations, takeover, and /clear transfer', async () => {
  const stateDir = join(root, `state-${randomUUID().slice(0, 8)}`);
  mkdirSync(stateDir, { recursive: true });

  const mainA = randomUUID();
  const mainB = randomUUID();
  const clearedMainA = randomUUID();
  const leadA = randomUUID();
  const helperA = randomUUID();
  const siblingA = randomUUID();
  const childB = randomUUID();

  await recordSpawnLineage(stateDir, {
    sessionId: leadA,
    parentId: mainA,
    parentName: 'main-a',
    parentRuntime: 'pi',
    runtime: 'pi',
    name: 'lead-a',
    cwd: '/tmp/ws',
  });
  await recordSpawnLineage(stateDir, {
    sessionId: helperA,
    parentId: leadA,
    parentName: 'lead-a',
    parentRuntime: 'pi',
    runtime: 'agy',
    name: 'helper-a',
    cwd: '/tmp/ws',
    permissionMode: 'ask',
  });
  await recordSpawnLineage(stateDir, {
    sessionId: siblingA,
    parentId: mainA,
    parentName: 'main-a',
    parentRuntime: 'pi',
    runtime: 'agy',
    name: 'sibling-a',
    cwd: '/tmp/ws',
  });
  await recordSpawnLineage(stateDir, {
    sessionId: childB,
    parentId: mainB,
    parentName: 'main-b',
    parentRuntime: 'agy',
    runtime: 'pi',
    name: 'child-b',
    cwd: '/tmp/ws',
  });

  const store = readLineageStore(stateDir);
  assert.equal(isDescendantOf(store, leadA, mainA), true);
  assert.equal(isDescendantOf(store, helperA, mainA), true);
  assert.equal(isDescendantOf(store, helperA, leadA), true);
  assert.equal(isDescendantOf(store, mainA, leadA), false);
  assert.equal(isDescendantOf(store, siblingA, leadA), false);
  assert.equal(isDescendantOf(store, childB, mainA), false);

  // When Lead dies (offline) while Main A is still online, Helper is STILL owned by Main A (NOT an orphan!)
  const onlineWithDeadLead = new Set([mainA, helperA, mainB, childB]);
  const helperInfoForMainA = classifyOwnership(store, helperA, {
    onlineIds: onlineWithDeadLead,
    callerId: mainA,
    managed: true,
  });
  assert.equal(helperInfoForMainA.ownership, 'mine');
  assert.equal(helperInfoForMainA.permissionMode, 'ask');

  const helperInfoForMainB = classifyOwnership(store, helperA, {
    onlineIds: onlineWithDeadLead,
    callerId: mainB,
    managed: true,
  });
  assert.equal(helperInfoForMainB.ownership, 'other');
  assert.equal(helperInfoForMainB.ownerId, mainA);

  // When BOTH Main A and Lead are offline, Helper becomes an orphan.
  const onlineAllAncestorsDead = new Set([helperA, mainB, childB]);
  const orphanInfo = classifyOwnership(store, helperA, {
    onlineIds: onlineAllAncestorsDead,
    callerId: mainB,
    managed: true,
  });
  assert.equal(orphanInfo.ownership, 'orphan');

  // Explicit revoke (whether initiated by parent OR child) stays recorded across /clear transfer;
  // non-revoked children stay auto-approve eligible.
  await setParentRevocation(stateDir, siblingA, mainA, true); // child-initiated revoke!
  const { transferred } = await transferDirectChildren(stateDir, mainA, clearedMainA, {
    newParentName: 'main-a-cleared',
    newParentRuntime: 'pi',
  });
  assert.equal(transferred.length, 2);
  assert.equal(transferred.find((t) => t.sessionId === leadA)?.revoked, false);
  assert.equal(transferred.find((t) => t.sessionId === siblingA)?.revoked, true);

  const afterTransfer = readLineageStore(stateDir);
  assert.equal(isDescendantOf(afterTransfer, helperA, clearedMainA), true);
  assert.equal(isDescendantOf(afterTransfer, helperA, mainA), false);

  // Takeover of leadA by mainB brings helperA along automatically, and mainB is not revoked.
  // Takeover of helperA preserves its saved permissionMode: 'ask' and any existing revokedParents.
  const rep = await reparentTargets(stateDir, [{ sessionId: leadA, runtime: 'pi', name: 'lead-a' }], mainB, {
    newParentName: 'main-b',
  });
  assert.equal(rep.length, 1);
  assert.equal(rep[0].previousParentId, clearedMainA);
  assert.equal(rep[0].revoked, false);
  const afterTakeover = readLineageStore(stateDir);
  assert.equal(isDescendantOf(afterTakeover, helperA, mainB), true);
  assert.equal(isDescendantOf(afterTakeover, helperA, clearedMainA), false);
  assert.equal(afterTakeover.nodes[helperA]?.permissionMode, 'ask');
  await reparentTargets(stateDir, [{ sessionId: helperA, runtime: 'agy', name: 'helper-a' }], mainB, {
    newParentName: 'main-b',
  });
  assert.equal(readLineageStore(stateDir).nodes[helperA]?.permissionMode, 'ask');

  // Broken cycle detection and repair
  const cyc1 = randomUUID();
  const cyc2 = randomUUID();
  writeAtomicPrivateJson(join(stateDir, 'lineage.json'), {
    formatVersion: 1,
    nodes: {
      [cyc1]: { sessionId: cyc1, parentId: cyc2, name: 'cyc1', updatedAt: new Date().toISOString() },
      [cyc2]: { sessionId: cyc2, parentId: cyc1, name: 'cyc2', updatedAt: new Date().toISOString() },
    },
  });
  const broken = findBrokenLinks(readLineageStore(stateDir));
  assert.equal(broken.length, 2);
  const repaired = await repairBrokenLinks(stateDir);
  assert.equal(repaired.length, 2);
  assert.equal(findBrokenLinks(readLineageStore(stateDir)).length, 0);

  // Stale dead instance scanning & removal
  const instDir = join(stateDir, 'pi-instances');
  mkdirSync(instDir, { recursive: true });
  const stalePath = join(instDir, 'dead-launch.json');
  writeFileSync(
    stalePath,
    JSON.stringify({
      launchId: 'dead-launch',
      sessionId: randomUUID(),
      name: 'crashed-worker',
      piPid: 99999999,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
    }),
  );
  const stale = scanStaleInstances(stateDir);
  assert.equal(stale.length, 1);
  assert.equal(stale[0].name, 'crashed-worker');
  assert.equal(removeStaleInstances(stale), 1);
  assert.equal(existsSync(stalePath), false);
});

test('manageWindows enforces multi-squad lineage isolation, takeover, and cleanup across Pi & AGY', async () => {
  const stateDir = join(root, `mw-${randomUUID().slice(0, 8)}`);
  const intercomDir = join(root, `broker-${randomUUID().slice(0, 8)}`);
  const ws = join(root, 'ws');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(intercomDir, { recursive: true });
  mkdirSync(ws, { recursive: true });

  const mainA = randomUUID();
  const mainB = randomUUID();
  const deadMain = randomUUID();
  const workerA = randomUUID();
  const workerB = randomUUID();
  const orphanAgy = randomUUID();

  // Record lineage for Squad A, Squad B, and an orphaned AGY window from deadMain
  await recordSpawnLineage(stateDir, {
    sessionId: workerA,
    parentId: mainA,
    parentName: 'main-a',
    runtime: 'agy',
    name: 'reviewer',
    cwd: ws,
    permissionMode: 'ask',
  });
  await recordSpawnLineage(stateDir, {
    sessionId: workerB,
    parentId: mainB,
    parentName: 'main-b',
    runtime: 'agy',
    name: 'reviewer',
    cwd: ws,
  });
  await recordSpawnLineage(stateDir, {
    sessionId: orphanAgy,
    parentId: deadMain,
    parentName: 'yesterday-main',
    runtime: 'agy',
    name: 'old-helper',
    cwd: ws,
  });

  // Create fake AGY CLI override that lists workerA, workerB, orphanAgy and tracks stop/wake/spawn calls
  const callsLog = join(stateDir, 'agy-calls.jsonl');
  const fakeAgyCli = join(stateDir, 'fake-agy-cli.mjs');
  const freshSpawnId = randomUUID();
  writeFileSync(
    fakeAgyCli,
    `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(args) + '\\n');
const sub = args[0];
if (sub === 'status') {
  console.log(JSON.stringify({
    ok: true,
    brokerOnline: true,
    peers: [
      { id: ${JSON.stringify(workerA)}, name: 'reviewer', cwd: ${JSON.stringify(ws)}, status: 'online', managed: true },
      { id: ${JSON.stringify(workerB)}, name: 'reviewer', cwd: ${JSON.stringify(ws)}, status: 'online', managed: true },
      { id: ${JSON.stringify(orphanAgy)}, name: 'old-helper', cwd: ${JSON.stringify(ws)}, status: 'online', managed: true },
    ],
  }));
  process.exit(0);
}
if (sub === 'stop') {
  const targetArg = args.find((a) => a.startsWith('--target='));
  const target = targetArg ? targetArg.slice('--target='.length) : 'all';
  console.log(JSON.stringify({ ok: true, action: 'stopped', stopped: [{ id: target, name: target }] }));
  process.exit(0);
}
if (sub === 'wake') {
  const target = args.find((a) => a.startsWith('--target='))?.slice('--target='.length);
  const ask = args.includes('--ask-permissions');
  console.log(JSON.stringify({ ok: true, action: 'woken', permissionMode: ask ? 'ask' : 'autonomous', peer: { id: target, name: 'reviewer', status: 'online' } }));
  process.exit(0);
}
if (sub === 'spawn') {
  console.log(JSON.stringify({ ok: true, action: 'spawned', permissionMode: 'autonomous', peer: { id: ${JSON.stringify(freshSpawnId)}, name: 'reviewer', cwd: ${JSON.stringify(ws)}, status: 'online' } }));
  process.exit(0);
}
`,
    'utf8',
  );

  const env = { ...process.env, PI_COMMS_AGY_CLI_OVERRIDE: fakeAgyCli };
  const baseOpts = {
    defaultRuntime: 'agy' as const,
    stateDir,
    intercomDir,
    brokerUrl: builtBrokerUrl,
    defaultCwd: ws,
    env,
    listOnlineSessions: async () => [
      { id: mainA, name: 'main-a', cwd: ws, model: 'antigravity', runtime: 'agy' as const, startedAt: Date.now(), lastActivity: Date.now() },
      { id: mainB, name: 'main-b', cwd: ws, model: 'antigravity', runtime: 'agy' as const, startedAt: Date.now(), lastActivity: Date.now() },
    ],
    agyDeps: { cliPath: fakeAgyCli, ensurePluginInstalled: () => 'present' as const },
  };

  // 1. Agent list defaults to caller's own lineage (Main A sees only workerA, NOT workerB or orphanAgy)
  const listMineA = await manageWindows(
    { action: 'list' },
    { ...baseOpts, callerId: mainA, callerName: 'main-a', authority: 'agent' },
  );
  const mineAPeers = listMineA.peers as Array<{ id: string }>;
  assert.deepEqual(mineAPeers.map((p) => p.id), [workerA]);

  // 2. Agent list scope:"all" shows all windows with ownership tags & leftover summary
  const listAllA = await manageWindows(
    { action: 'list', scope: 'all' },
    { ...baseOpts, callerId: mainA, callerName: 'main-a', authority: 'agent' },
  );
  const allAPeers = listAllA.peers as Array<{ id: string; ownership: string }>;
  assert.equal(allAPeers.find((p) => p.id === workerA)?.ownership, 'mine');
  assert.equal(allAPeers.find((p) => p.id === workerB)?.ownership, 'other');
  assert.equal(allAPeers.find((p) => p.id === orphanAgy)?.ownership, 'orphan');
  assert.equal((listAllA.leftoverSummary as { orphanedLiveCount: number }).orphanedLiveCount, 1);

  // 3. Main A cannot stop or wake Main B's workerB
  await assert.rejects(
    () =>
      manageWindows(
        { action: 'stop', target: workerB },
        { ...baseOpts, callerId: mainA, callerName: 'main-a', authority: 'agent' },
      ),
    /NOT_IN_LINEAGE/,
  );
  await assert.rejects(
    () =>
      manageWindows(
        { action: 'wake', target: workerB },
        { ...baseOpts, callerId: mainA, callerName: 'main-a', authority: 'agent' },
      ),
    /NOT_IN_LINEAGE/,
  );

  // 4. Main A waking its own workerA preserves saved permissionMode: "ask" and flags autoApproveOnWake: true
  const wokeA = await manageWindows(
    { action: 'wake', target: 'reviewer' },
    { ...baseOpts, callerId: mainA, callerName: 'main-a', authority: 'agent' },
  );
  assert.equal(wokeA.permissionMode, 'ask');
  assert.equal(wokeA.autoApproveOnWake, true);

  // If revoked, waking still works for the owner (window control stays) but does NOT auto-approve chat!
  await setParentRevocation(stateDir, mainA, workerA, true);
  const wokeRevoked = await manageWindows(
    { action: 'wake', target: 'reviewer' },
    { ...baseOpts, callerId: mainA, callerName: 'main-a', authority: 'agent' },
  );
  assert.equal(wokeRevoked.autoApproveOnWake, undefined);
  await setParentRevocation(stateDir, mainA, workerA, false);

  // 5. Main A `stop all:true` stops ONLY workerA, never workerB or orphanAgy!
  const stoppedA = await manageWindows(
    { action: 'stop', all: true },
    { ...baseOpts, callerId: mainA, callerName: 'main-a', authority: 'agent' },
  );
  assert.equal((stoppedA.stopped as Array<{ id: string }>).length, 1);
  assert.equal((stoppedA.stopped as Array<{ id: string }>)[0].id, workerA);

  // 6. Read-only list & cleanup scan detect stale dead instances and orphanAgy WITHOUT deleting files on disk!
  const piInstDir = join(stateDir, 'pi-instances');
  mkdirSync(piInstDir, { recursive: true });
  const staleRecordPath = join(piInstDir, 'crashed-test.json');
  writeFileSync(
    staleRecordPath,
    JSON.stringify({
      launchId: 'crashed-test',
      sessionId: randomUUID(),
      name: 'dead-pi-worker',
      piPid: 99999999,
      startedAt: new Date(Date.now() - 60_000).toISOString(),
    }),
  );
  await manageWindows(
    { action: 'list', scope: 'all' },
    { ...baseOpts, callerId: mainB, callerName: 'main-b', authority: 'agent' },
  );
  assert.equal(existsSync(staleRecordPath), true, 'read-only list must not delete stale instance files');

  const scan = await manageWindows(
    { action: 'cleanup', mode: 'scan' },
    { ...baseOpts, callerId: mainB, callerName: 'main-b', authority: 'agent' },
  );
  assert.equal(existsSync(staleRecordPath), true, 'read-only cleanup scan must not delete stale instance files');
  assert.equal((scan.orphanedLive as Array<{ id: string }>).length, 1);
  assert.equal((scan.orphanedLive as Array<{ id: string }>)[0].id, orphanAgy);
  assert.equal((scan.staleDead as Array<{ name: string }>).length, 1);
  assert.match(formatWindowManageResult(scan), /old-helper/);

  // 7. Takeover moves orphanAgy (via fromOwner "yesterday-main") to Main B cleanly
  const moved = await manageWindows(
    { action: 'takeover', fromOwner: 'yesterday-main' },
    { ...baseOpts, callerId: mainB, callerName: 'main-b', authority: 'agent' },
  );
  const taken = moved.takenOver as Array<{ id: string; autoApproveEligible: boolean }>;
  assert.equal(taken.length, 1);
  assert.equal(taken[0].id, orphanAgy);
  assert.equal(taken[0].autoApproveEligible, true);

  // Now Main B owns orphanAgy!
  const listMineB = await manageWindows(
    { action: 'list' },
    { ...baseOpts, callerId: mainB, callerName: 'main-b', authority: 'agent' },
  );
  assert.ok((listMineB.peers as Array<{ id: string }>).some((p) => p.id === orphanAgy));
});

test('Antigravity PreToolUse hook enforces force_ask on takeover and mutating cleanup, allows read-only scan/list', async () => {
  const takeoverRes = await runHook({
    hookEventName: 'PreToolUse',
    conversationId: randomUUID(),
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'pi-comms_pi-comms',
        ToolName: 'comms_windows',
        Arguments: { action: 'takeover', target: 'old-helper' },
      },
    },
  });
  assert.equal(takeoverRes.code, 0);
  const takeoverJson = JSON.parse(takeoverRes.stdout);
  assert.equal(takeoverJson.decision, 'force_ask');
  assert.match(takeoverJson.reason, /old-helper/);

  const cleanupCloseRes = await runHook({
    hookEventName: 'PreToolUse',
    conversationId: randomUUID(),
    toolCall: {
      name: 'pi-comms_pi-comms/comms_windows',
      args: { action: 'cleanup', mode: 'close_orphans' },
    },
  });
  assert.equal(cleanupCloseRes.code, 0);
  const cleanupCloseJson = JSON.parse(cleanupCloseRes.stdout);
  assert.equal(cleanupCloseJson.decision, 'force_ask');
  assert.match(cleanupCloseJson.reason, /leftover windows/);

  const cleanupScanRes = await runHook({
    hookEventName: 'PreToolUse',
    conversationId: randomUUID(),
    toolCall: {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'pi-comms_pi-comms',
        ToolName: 'comms_windows',
        Arguments: { action: 'cleanup', mode: 'scan' },
      },
    },
  });
  assert.equal(cleanupScanRes.code, 0);
  assert.equal(JSON.parse(cleanupScanRes.stdout).decision, 'allow');

  const listRes = await runHook({
    hookEventName: 'PreToolUse',
    conversationId: randomUUID(),
    toolCall: {
      name: 'pi-comms_pi-comms/comms_windows',
      args: { action: 'list', scope: 'all' },
    },
  });
  assert.equal(listRes.code, 0);
  assert.equal(JSON.parse(listRes.stdout).decision, 'allow');
});
