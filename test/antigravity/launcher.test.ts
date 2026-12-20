import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const repoRoot = resolve(import.meta.dirname, '../..');
const srcCliPath = join(repoRoot, 'src/adapters/antigravity/cli.ts');
const tsxLoader = import.meta.resolve('tsx');

const shortRoot = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'pc-lt-'));
const brokerDir = join(shortRoot, 'b');
const agentDir = join(shortRoot, 'a');
const homeDir = join(shortRoot, 'h');
const wsDir = join(shortRoot, 'ws');
const binDir = join(shortRoot, 'bin');
const pidsFile = join(shortRoot, 'pids.log');
const invocationsFile = join(shortRoot, 'invocations.jsonl');
const signalsFile = join(shortRoot, 'signals.jsonl');
mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
mkdirSync(agentDir, { recursive: true, mode: 0o700 });
mkdirSync(homeDir, { recursive: true });
mkdirSync(wsDir, { recursive: true });
mkdirSync(binDir, { recursive: true });

const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevBrokerDir = process.env.PI_COMMS_BROKER_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_COMMS_BROKER_DIR = brokerDir;

const [
  { IntercomClient },
  { connect },
  {
    buildTrustedWorkspaceSettingsArg,
    checkManagedPeerPid,
    cleanupInstanceFiles,
    decodeProcCmdline,
    isPeerProcessCommand,
    isPidAlive,
    pruneStaleInstances,
    readManagedInstances,
    reconcileLaunchClaims,
    removeInstanceFileLocked,
    updateInstanceFileLocked,
  },
  { cleanSubprocessEnv, deleteEnvKeys },
  { pathsEqual, resolveWinSpawnSpec },
  { PeerRegistry },
] = await Promise.all([
  import('../../src/transport/broker/client.ts'),
  import('../../src/transport/start.ts'),
  import('../../src/adapters/antigravity/launcher.ts'),
  import('../../src/adapters/antigravity/ls.ts'),
  import('../../src/adapters/antigravity/paths.ts'),
  import('../../src/adapters/antigravity/store.ts'),
]);

after(async () => {
  try {
    if (existsSync(pidsFile)) {
      for (const line of readFileSync(pidsFile, 'utf8').split('\n')) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
        }
      }
    }
  } catch {}
  try {
    const pid = Number(readFileSync(join(brokerDir, 'broker.pid'), 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      process.kill(pid, 'SIGTERM');
      const until = Date.now() + 2000;
      while (Date.now() < until) {
        if (!isPidAlive(pid)) break;
        await new Promise((r) => setTimeout(r, 40));
      }
    }
  } catch {}
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevBrokerDir === undefined) delete process.env.PI_COMMS_BROKER_DIR;
  else process.env.PI_COMMS_BROKER_DIR = prevBrokerDir;
  await new Promise((r) => setTimeout(r, 150));
  rmSync(shortRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function runCliJson(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; json: any; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync(process.execPath, ['--import', tsxLoader, srcCliPath, ...args], {
      env,
      encoding: 'utf8',
    });
    return { code: 0, json: JSON.parse(res.stdout), stdout: res.stdout, stderr: res.stderr };
  } catch (err: any) {
    const stdout = String(err?.stdout ?? '');
    const stderr = String(err?.stderr ?? '');
    let parsed: any = null;
    try {
      parsed = stdout.trim() ? JSON.parse(stdout) : null;
    } catch {}
    return { code: typeof err?.code === 'number' ? err.code : 1, json: parsed, stdout, stderr };
  }
}

test('buildTrustedWorkspaceSettingsArg merges existing settings read-only without writing disk', () => {
  const isoHome = join(shortRoot, 'settings-home');
  const settingsDir = join(isoHome, '.gemini/antigravity-cli');
  mkdirSync(settingsDir, { recursive: true });
  const settingsPath = join(settingsDir, 'settings.json');
  const original = JSON.stringify({ trustedWorkspaces: ['/existing/ws'], otherKey: 'keep' }, null, 2);
  writeFileSync(settingsPath, original, 'utf8');
  const beforeStat = statSync(settingsPath);

  const arg = buildTrustedWorkspaceSettingsArg(wsDir, { HOME: isoHome, USERPROFILE: isoHome });
  const parsed = JSON.parse(arg);
  assert.deepEqual(parsed.trustedWorkspaces, ['/existing/ws', resolve(wsDir)]);

  const afterStat = statSync(settingsPath);
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  assert.equal(readFileSync(settingsPath, 'utf8'), original);
});

test('isPeerProcessCommand rejects mismatched --resume before substring match and resolveWinSpawnSpec handles .cmd settings file', () => {
  const expectedId = randomUUID();
  const otherId = randomUUID();
  assert.equal(
    isPeerProcessCommand(
      `agy --resume ${otherId} -i "Inspect ${expectedId}"`,
      { launchId: 'launch-1', conversationId: expectedId, cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      `agy --resume ${otherId} --settings C:\\Users\\Alice\\launchers\\launch-1.settings.json`,
      { launchId: 'launch-1', conversationId: expectedId, cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      `cat ${expectedId}`,
      { launchId: 'launch-1', conversationId: expectedId, cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      `agy --resume ${expectedId}`,
      { launchId: 'launch-1', conversationId: expectedId, cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    true,
  );
  assert.equal(
    isPeerProcessCommand(
      `cat --arg agy launch-1 ${expectedId}`,
      { launchId: 'launch-1', conversationId: expectedId, cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      'node -e "console.log(\'agy launch-1\')"',
      { launchId: 'launch-1', conversationId: expectedId, cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      `agy --dangerously-skip-permissions -i "Please discuss --resume ${otherId}" launch-1`,
      { launchId: 'launch-1', conversationId: expectedId, cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    true,
  );
  assert.equal(
    isPeerProcessCommand(
      'agy -i /pi-comms:comms-connect',
      {
        launchId: 'launch-1',
        conversationId: expectedId,
        cwd: wsDir,
        startedAt: new Date().toISOString(),
      },
      'agy',
      [
        '/opt/bin/agy',
        '--dangerously-skip-permissions',
        '-i',
        `/pi-comms:comms-connect\n\nPlease discuss --resume ${otherId}`,
        '--settings',
        '{"trustedWorkspaces":["/ws"]}',
      ],
    ),
    false, // without agyStartMarker/launchId/conversationId in args, needs_marker returns false on direct check
  );
  assert.equal(
    isPeerProcessCommand(
      `/opt/bin/agy --dangerously-skip-permissions -i /pi-comms:comms-connect Please discuss --resume ${otherId} --settings {"trustedWorkspaces":["/ws"]}`,
      {
        launchId: 'launch-1',
        agyStartMarker: 'Fri Dec 11 10:00:00 2026',
        cwd: wsDir,
        startedAt: new Date().toISOString(),
      },
      'agy',
      [
        '/opt/bin/agy',
        '--dangerously-skip-permissions',
        '-i',
        `/pi-comms:comms-connect\n\nPlease discuss --resume ${otherId}`,
        '--settings',
        '{"trustedWorkspaces":["/ws"]}',
      ],
    ),
    true,
  );
  assert.equal(
    isPeerProcessCommand(
      `/opt/bin/agy -i /pi-comms:comms-connect --resume ${otherId} --settings launch-1.json`,
      { launchId: 'launch-1', agyStartMarker: 'Fri Dec 11 10:00:00 2026', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      `/opt/bin/agy --dangerously-skip-permissions -i /pi-comms:comms-connect Don't stop --settings {"trustedWorkspaces":["/ws"]} --resume ${otherId}`,
      { launchId: 'launch-1', agyStartMarker: 'Fri Dec 11 10:00:00 2026', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      'agy -i "inspect broker.js" launch-1',
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    true,
  );
  assert.equal(
    isPeerProcessCommand(
      'node /path/to/transport/broker/broker.js launch-1',
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      'node --eval=0 agy launch-1',
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      'node -ep "0" agy launch-1',
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      'node -S agy launch-1',
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      '/usr/bin/env -S "bash -c agy" launch-1',
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      'bash -c "agy launch-1"',
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      `"C:\\tools\\othercmd.exe" /c agy launch-1`,
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      `cmd.exe /d /s /c ""C:\\Users\\Alice\\agy.cmd" --dangerously-skip-permissions -i /pi-comms:comms-connect --settings C:\\Users\\Alice\\launchers\\launch-1.settings.json"`,
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    true,
  );
  assert.equal(
    isPeerProcessCommand(
      `C:\\Windows\\system32\\cmd.exe /d /e:on /s /c ""C:\\Users\\Alice\\agy.cmd" --dangerously-skip-permissions -i /pi-comms:comms-connect --settings C:\\Users\\Alice\\launchers\\launch-1.settings.json"`,
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    true,
  );
  assert.equal(
    isPeerProcessCommand(
      `cmd.exe /c "C:\\Users\\Alice\\agy.cmd" "--resume=${expectedId}"`,
      { launchId: 'launch-1', conversationId: expectedId, cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    true,
  );

  // Real temp spaced paths and Linux NUL cmdline empty-arg boundary + unbalanced quote rewinding.
  const spacedAgyPath = join(shortRoot, 'Alice Smith', '.local', 'bin', 'agy');
  const spacedCliPath = join(shortRoot, 'Alice Smith', 'proj', 'dist', 'antigravity', 'cli.js');
  mkdirSync(dirname(spacedAgyPath), { recursive: true });
  mkdirSync(dirname(spacedCliPath), { recursive: true });
  writeFileSync(spacedAgyPath, '#!/usr/bin/env bash\n', 'utf8');
  writeFileSync(spacedCliPath, '// cli\n', 'utf8');
  assert.equal(
    isPeerProcessCommand(
      `${spacedAgyPath} --resume ${expectedId}`,
      { launchId: 'launch-1', conversationId: expectedId, cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    true,
  );
  assert.equal(
    isPeerProcessCommand(
      `node ${spacedCliPath} --name=peer-1`,
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'launcher',
    ),
    true,
  );
  assert.equal(
    isPeerProcessCommand(
      '/bin/cat foo/agy launch-1',
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      '/opt/missing/tool foo/agy launch-1',
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      `/opt/bin/agy -i "unterminated --resume ${otherId} --settings launch-1.json`,
      { launchId: 'launch-1', agyStartMarker: 'Fri Dec 11 10:00:00 2026', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  const rawProcEmpty = ['/opt/bin/agy', '-i', '', '--resume', otherId, '--settings', 'launch-1.json'].join('\0') + '\0';
  const decodedProcEmpty = decodeProcCmdline(rawProcEmpty);
  assert.deepEqual(decodedProcEmpty, ['/opt/bin/agy', '-i', '', '--resume', otherId, '--settings', 'launch-1.json']);
  assert.equal(
    isPeerProcessCommand(
      decodedProcEmpty.join(' '),
      { launchId: 'launch-1', agyStartMarker: 'Fri Dec 11 10:00:00 2026', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
      decodedProcEmpty,
    ),
    false,
  );
  assert.equal(
    isPeerProcessCommand(
      `/usr/bin/env bash /tmp/bin/fake-agy --dangerously-skip-permissions -i /pi-comms:comms-connect`,
      { launchId: 'launch-1', agyStartMarker: 'Fri Dec 11 10:00:00 2026', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    true,
  );
  assert.equal(
    isPeerProcessCommand(
      'agy -i /pi-comms:comms-connect',
      { launchId: 'launch-1', cwd: wsDir, startedAt: new Date().toISOString() },
      'agy',
    ),
    false,
  );
  assert.equal(isPidAlive(process.pid), true);
  assert.equal(isPidAlive(-1), false);

  const winSpec = resolveWinSpawnSpec(
    'C:\\Users\\Alice\\agy.cmd',
    ['--dangerously-skip-permissions', '-i', '/pi-comms:comms-connect', '--settings', 'C:\\Users\\Alice\\test.settings.json'],
    'win32',
  );
  assert.equal(winSpec.windowsVerbatimArguments, true);
  assert.match(winSpec.args.join(' '), /test\.settings\.json/);
});

test('checkManagedPeerPid keeps pre-marker agy process unknown during startup grace and dead after grace', async () => {
  const isWin = process.platform === 'win32';
  const graceDir = join(shortRoot, 'grace-agy-bin');
  mkdirSync(graceDir, { recursive: true });
  const graceAgyBin = join(graceDir, isWin ? 'agy.exe' : 'agy');
  let graceLinked = false;
  try {
    symlinkSync(process.execPath, graceAgyBin);
    graceLinked = true;
  } catch {
    try {
      linkSync(process.execPath, graceAgyBin);
      graceLinked = true;
    } catch {}
  }
  if (!graceLinked) return;

  const graceChild = spawn(graceAgyBin, [], { stdio: ['pipe', 'ignore', 'ignore'] });
  graceChild.stdin!.write('setInterval(() => {}, 1000);\n');
  assert.ok(graceChild.pid);
  const rec = {
    launchId: randomUUID(),
    cwd: wsDir,
    agyPid: graceChild.pid,
    startedAt: new Date().toISOString(),
  };
  try {
    await waitFor(
      () => checkManagedPeerPid(graceChild.pid, rec, 'agy') === 'unknown',
      isWin ? 8000 : 2500,
      'pre-marker agy classified unknown during grace',
    );
    assert.equal(checkManagedPeerPid(graceChild.pid, rec, 'agy', Date.now() + 20_000), 'dead');
  } finally {
    try {
      graceChild.stdin!.end();
      process.kill(graceChild.pid, 'SIGKILL');
    } catch {}
    await waitFor(() => !isPidAlive(graceChild.pid!), 2000, 'graceChild exited').catch(() => {});
  }
});

test('cli.ts forwards SIGTERM to child agy and cleans instance files without leaving orphans', { skip: process.platform === 'win32' }, async () => {
  const sigChild = join(binDir, 'sig-child-agy');
  const sigChildNode = join(binDir, 'sig-child-agy.mjs');
  const sigReady = join(shortRoot, 'sig-ready.txt');
  const sigMarker = join(shortRoot, 'sig-caught.txt');
  const instancesDir = join(brokerDir, 'agy-state', 'instances');
  mkdirSync(instancesDir, { recursive: true });
  const instanceFile = join(instancesDir, 'sig-test.json');
  writeFileSync(
    sigChildNode,
    `import { writeFileSync } from 'node:fs';
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    writeFileSync(${JSON.stringify(sigMarker)}, sig);
    process.exit(0);
  });
}
writeFileSync(${JSON.stringify(sigReady)}, String(process.pid));
setInterval(() => {}, 1000);
`,
  );
  writeFileSync(
    sigChild,
    `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(sigChildNode)} "$@"
`,
    { mode: 0o700 },
  );
  chmodSync(sigChild, 0o700);
  writeFileSync(instanceFile, JSON.stringify({ launchId: 'sig-test', cwd: wsDir, startedAt: new Date().toISOString() }));

  const proc = spawn(process.execPath, ['--import', tsxLoader, srcCliPath, '--name', 'sig-peer'], {
    env: {
      ...process.env,
      HOME: homeDir,
      USERPROFILE: homeDir,
      PI_CODING_AGENT_DIR: agentDir,
      PI_COMMS_BROKER_DIR: brokerDir,
      PI_COMMS_AGY_BIN: sigChild,
      PI_COMMS_AGY_INSTANCE_FILE: instanceFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let recordedAgyPid = 0;
  await waitFor(() => {
    try {
      if (!existsSync(sigReady)) return false;
      const rec = JSON.parse(readFileSync(instanceFile, 'utf8'));
      if (typeof rec.agyPid === 'number' && rec.agyPid > 0) {
        recordedAgyPid = rec.agyPid;
        return true;
      }
    } catch {}
    return false;
  }, 5000, 'cli.ts to record agyPid and child signal handler ready');

  assert.equal(isPidAlive(recordedAgyPid), true);
  proc.kill('SIGTERM');

  const exit = await new Promise<{ code: number | null; signal: string | null }>((resolvePromise) => {
    proc.on('exit', (code, signal) => resolvePromise({ code, signal }));
  });
  assert.equal(exit.code, 0);
  assert.equal(existsSync(sigMarker), true, 'child agy must receive forwarded SIGTERM');
  await waitFor(() => !isPidAlive(recordedAgyPid), 3000, 'child agy process to exit');
  assert.equal(existsSync(instanceFile), false, 'cli.ts must remove instance file on exit');
});

test('spawn, already_online, status, stop, wake, stop --all, and error cases', async () => {
  const isWin = process.platform === 'win32';
  const fakeAgyNode = join(binDir, 'fake-agy-node.ts');
  const fakeAgy = join(binDir, isWin ? 'fake-agy.mjs' : 'fake-agy');
  const fakeTerminal = join(binDir, isWin ? 'fake-terminal.ps1' : 'fake-terminal');

  writeFileSync(
    fakeAgyNode,
    `import { appendFileSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { IntercomClient } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/transport/broker/client.ts')).href)};
import { connect } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/transport/start.ts')).href)};
import { PeerRegistry, writeAtomicPrivateJson } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/adapters/antigravity/store.ts')).href)};
import { resolveAgyStateDir } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/adapters/antigravity/paths.ts')).href)};

const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(pidsFile)}, process.pid + '\\n');
appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify({
  argv: args,
  name: process.env.PI_COMMS_AGY_NAME ?? null,
  launchId: process.env.PI_COMMS_AGY_LAUNCH_ID ?? null,
  brokerDir: process.env.PI_COMMS_BROKER_DIR ?? null,
  cwd: process.cwd(),
  pid: process.pid,
}) + '\\n');

const resumeIdx = args.indexOf('--resume');
const convId = resumeIdx >= 0 && args[resumeIdx + 1] ? args[resumeIdx + 1] : randomUUID();
const peerName = process.env.PI_COMMS_AGY_NAME || undefined;
const launchId = resumeIdx < 0 ? process.env.PI_COMMS_AGY_LAUNCH_ID || undefined : undefined;
const delayMs = Number(process.env.PC_FAKE_AGY_CONNECT_DELAY_MS || '0');
if (process.env.PC_FAKE_AGY_EXIT_CODE !== undefined) {
  process.exit(Number(process.env.PC_FAKE_AGY_EXIT_CODE));
}
if (process.env.PC_FAKE_AGY_EXIT_IMMEDIATELY === '1') {
  process.exit(0);
}

async function main() {
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
  }
  const stateDir = resolveAgyStateDir();
  const fakeHome = process.env.HOME || process.env.USERPROFILE || homedir();
  mkdirSync(join(fakeHome, '.gemini', 'antigravity-cli', 'brain', convId), { recursive: true });
  new PeerRegistry(stateDir).upsert(convId, {
    enabled: true,
    ...(peerName ? { name: peerName } : {}),
    cwd: process.cwd(),
  });

  const client = new IntercomClient();
  const brokerUrl = pathToFileURL(${JSON.stringify(join(repoRoot, 'plugins/antigravity/dist/transport/broker/broker.js'))});
  await connect(convId, {
    name: peerName ?? 'unnamed',
    cwd: process.cwd(),
    model: 'antigravity',
    pid: process.pid,
    startedAt: Date.now(),
    lastActivity: Date.now(),
    runtimeId: randomUUID(),
    pairConsentV1: true,
    durableMailboxV1: true,
  }, client, brokerUrl);

  if (launchId) {
    writeAtomicPrivateJson(join(stateDir, 'launch-claims', launchId + '.json'), {
      launchId,
      conversationId: convId,
      claimedAt: new Date().toISOString(),
    });
  }

  const shutdown = async (sig) => {
    appendFileSync(${JSON.stringify(signalsFile)}, JSON.stringify({ signal: sig, pid: process.pid, convId }) + '\\n');
    await client.disconnect().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGHUP', () => void shutdown('SIGHUP'));
  setInterval(() => {}, 1000);
}
void main();
`,
  );

  if (isWin) {
    writeFileSync(
      fakeAgy,
      `import { spawnSync } from 'node:child_process';
const res = spawnSync(
  process.execPath,
  ['--import', ${JSON.stringify(tsxLoader)}, ${JSON.stringify(fakeAgyNode)}, ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
process.exit(res.status ?? 1);
`,
      'utf8',
    );
    writeFileSync(
      fakeTerminal,
      `param([string]$script)\r\nStart-Process -WindowStyle Hidden -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + $script + '"')\r\n`,
      'utf8',
    );
  } else {
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} --import ${JSON.stringify(tsxLoader)} ${JSON.stringify(fakeAgyNode)} "$@"
`,
      { mode: 0o700 },
    );
    chmodSync(fakeAgy, 0o700);

    writeFileSync(
      fakeTerminal,
      `#!/usr/bin/env bash
nohup bash "$1" >/dev/null 2>&1 &
`,
      { mode: 0o700 },
    );
    chmodSync(fakeTerminal, 0o700);
  }

  const testEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PI_CODING_AGENT_DIR: agentDir,
    PI_COMMS_BROKER_DIR: brokerDir,
    PI_COMMS_AGY_BIN: fakeAgy,
    PI_COMMS_AGY_TERMINAL: fakeTerminal,
  };

  // Missing agy binary yields clear AGY_NOT_INSTALLED.
  const missingAgyRes = await runCliJson(['spawn', '--name', 'bad', '--cwd', wsDir, '--json'], {
    ...testEnv,
    PI_COMMS_AGY_BIN: '/nonexistent/fake-agy-binary',
  });
  assert.notEqual(missingAgyRes.code, 0);
  assert.equal(missingAgyRes.json?.error?.code, 'AGY_NOT_INSTALLED');

  // Keep an online Pi session named "researcher" on the same broker to prove Pi sessions never shadow Antigravity peers.
  const piId = randomUUID();
  const piClient = new IntercomClient();
  const brokerUrl = pathToFileURL(join(repoRoot, 'plugins/antigravity/dist/transport/broker/broker.js'));
  await connect(
    piId,
    {
      name: 'researcher',
      cwd: wsDir,
      model: 'claude',
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      runtimeId: randomUUID(),
      pairConsentV1: true,
      durableMailboxV1: true,
    },
    piClient,
    brokerUrl,
  );

  // Dangling plugin symlink/junction is automatically healed on spawn.
  const pluginLink = join(homeDir, '.gemini/config/plugins/pi-comms');
  mkdirSync(dirname(pluginLink), { recursive: true });
  symlinkSync(
    join(shortRoot, 'nonexistent-dangling-target'),
    pluginLink,
    isWin ? 'junction' : undefined,
  );

  try {
    const spawned = await runCliJson(['spawn', '--name', 'researcher', '--cwd', wsDir, '--json'], testEnv);
    assert.equal(spawned.code, 0, spawned.stderr || spawned.stdout);
    assert.equal(spawned.json.ok, true);
    assert.equal(spawned.json.action, 'spawned');
    assert.equal(spawned.json.pluginState, 'installed');
    assert.equal(spawned.json.peer.name, 'researcher');
    assert.equal(spawned.json.peer.status, 'online');
    assert.equal(spawned.json.peer.managed, true);
    const spawnedId: string = spawned.json.peer.id;
    const spawnedPid: number = spawned.json.peer.agyPid;
    assert.ok(lstatSync(pluginLink).isSymbolicLink());
    assert.ok(pathsEqual(resolve(readlinkSync(pluginLink)), join(repoRoot, 'plugins/antigravity')));

    const firstInv = JSON.parse(readFileSync(invocationsFile, 'utf8').trim().split('\n')[0]);
    const settingsIdx = firstInv.argv.indexOf('--settings');
    assert.ok(settingsIdx >= 0, 'spawn must pass session-only --settings');
    assert.deepEqual(JSON.parse(firstInv.argv[settingsIdx + 1]).trustedWorkspaces, [realpathSync(wsDir)]);

    // Duplicate spawn with same name returns already_online without spawning a 2nd window.
    const duplicate = await runCliJson(['spawn', '--name', 'researcher', '--cwd', wsDir, '--json'], testEnv);
    assert.equal(duplicate.code, 0);
    assert.equal(duplicate.json.action, 'already_online');
    assert.equal(duplicate.json.peer.id, spawnedId);
    assert.equal(readFileSync(invocationsFile, 'utf8').trim().split('\n').length, 1);

    // Status shows only the Antigravity researcher online & managed (excludes Pi peer with same name).
    const statusOnline = await runCliJson(['status', '--json'], testEnv);
    assert.equal(statusOnline.code, 0);
    assert.equal(statusOnline.json.brokerOnline, true);
    assert.equal(statusOnline.json.peers.length, 1);
    assert.equal(statusOnline.json.peers[0].id, spawnedId);
    assert.equal(statusOnline.json.peers[0].status, 'online');
    assert.equal(statusOnline.json.peers[0].managed, true);

    // Passing "--target=--all" treats "--all" as a literal target, never stopping managed peers.
    const literalAllStop = await runCliJson(['stop', '--target=--all', '--json'], testEnv);
    assert.notEqual(literalAllStop.code, 0);
    assert.equal(literalAllStop.json?.error?.code, 'PEER_NOT_FOUND');
    assert.equal(isPidAlive(spawnedPid), true);

    // External unmanaged Antigravity peer cannot be stopped remotely.
    const externalId = randomUUID();
    const externalClient = new IntercomClient();
    await connect(
      externalId,
      {
        name: 'manual-agy',
        cwd: wsDir,
        model: 'antigravity',
        pid: process.pid,
        startedAt: Date.now(),
        lastActivity: Date.now(),
        runtimeId: randomUUID(),
        pairConsentV1: true,
        durableMailboxV1: true,
      },
      externalClient,
      brokerUrl,
    );
    try {
      const unmanagedStop = await runCliJson(['stop', 'manual-agy', '--json'], testEnv);
      assert.notEqual(unmanagedStop.code, 0);
      assert.equal(unmanagedStop.json?.error?.code, 'PEER_NOT_MANAGED');
    } finally {
      await externalClient.disconnect();
    }

    // Stop researcher cleanly.
    const stopped = await runCliJson(['stop', 'researcher', '--json'], testEnv);
    assert.equal(stopped.code, 0, stopped.stderr || stopped.stdout);
    assert.equal(stopped.json.action, 'stopped');
    assert.equal(stopped.json.stopped.length, 1);
    assert.equal(isPidAlive(spawnedPid), false);
    assert.equal(readdirSync(join(brokerDir, 'agy-state/instances')).length, 0);
    assert.equal(readdirSync(join(brokerDir, 'agy-state/launchers')).length, 0);
    if (!isWin) {
      assert.match(readFileSync(signalsFile, 'utf8'), /SIGTERM/);
    }

    // Attempting to stop "researcher" now fails with PEER_NOT_FOUND (Pi session with same name is ignored).
    const stopStopped = await runCliJson(['stop', 'researcher', '--json'], testEnv);
    assert.notEqual(stopStopped.code, 0);
    assert.equal(stopStopped.json?.error?.code, 'PEER_NOT_FOUND');

    // Status now shows researcher offline and resumable.
    const statusOffline = await runCliJson(['status', '--json'], testEnv);
    assert.equal(statusOffline.code, 0);
    assert.equal(statusOffline.json.peers[0].id, spawnedId);
    assert.equal(statusOffline.json.peers[0].status, 'offline');
    assert.equal(statusOffline.json.peers[0].managed, false);

    // Wake researcher preserves exact conversationId.
    const woken = await runCliJson(['wake', 'researcher', '--json'], testEnv);
    assert.equal(woken.code, 0, woken.stderr || woken.stdout);
    assert.equal(woken.json.action, 'woken');
    assert.equal(woken.json.pluginState, 'present');
    assert.equal(woken.json.peer.id, spawnedId);
    assert.equal(woken.json.peer.status, 'online');
    assert.equal(woken.json.peer.managed, true);
    const invocations = readFileSync(invocationsFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(invocations.length, 2);
    const resumeIdx = invocations[1].argv.indexOf('--resume');
    assert.equal(invocations[1].argv[resumeIdx + 1], spawnedId);

    // Stop unknown fails with PEER_NOT_FOUND.
    const unknownStop = await runCliJson(['stop', 'nonexistent-peer', '--json'], testEnv);
    assert.notEqual(unknownStop.code, 0);
    assert.equal(unknownStop.json?.error?.code, 'PEER_NOT_FOUND');

    // --no-wait spawn: once online, status must show a single row (no duplicate offline entry) and stop <uuid> works.
    const noWaitRes = await runCliJson(
      ['spawn', '--name', 'nowait-peer', '--cwd', wsDir, '--ask-permissions', '--no-wait', '--json'],
      testEnv,
    );
    assert.equal(noWaitRes.code, 0, noWaitRes.stderr || noWaitRes.stdout);
    assert.equal(noWaitRes.json.action, 'launching');
    assert.equal(noWaitRes.json.permissionMode, 'ask');

    let nowaitOnline: any;
    await waitFor(async () => {
      const st = await runCliJson(['status', '--json'], testEnv);
      const matches = st.json.peers.filter((p: any) => p.name === 'nowait-peer');
      if (matches.length === 1 && matches[0].status === 'online') {
        nowaitOnline = matches[0];
        return true;
      }
      return false;
    }, isWin ? 25000 : 10000, 'nowait-peer to connect and deduplicate in status');
    assert.equal(nowaitOnline.managed, true);

    const statusNoDup = await runCliJson(['status', '--json'], testEnv);
    assert.equal(statusNoDup.json.peers.filter((p: any) => p.name === 'nowait-peer').length, 1);

    // Concurrent --no-wait launches for the same peer share one pending launch and never open a duplicate window.
    const [concA, concB] = await Promise.all([
      runCliJson(['spawn', '--name', 'conc-nowait', '--no-wait', '--json'], testEnv),
      runCliJson(['spawn', '--name', 'conc-nowait', '--no-wait', '--json'], testEnv),
    ]);
    assert.equal(concA.code, 0, concA.stderr || concA.stdout);
    assert.equal(concB.code, 0, concB.stderr || concB.stdout);
    const concALaunchId = concA.json.launchId ?? concA.json.peer?.launchId;
    const concBLaunchId = concB.json.launchId ?? concB.json.peer?.launchId;
    assert.ok(concALaunchId);
    assert.equal(concALaunchId, concBLaunchId);
    await waitFor(async () => {
      const st = await runCliJson(['status', '--json'], testEnv);
      const matches = st.json.peers.filter((p: any) => p.name === 'conc-nowait');
      return matches.length === 1 && matches[0].status === 'online';
    }, isWin ? 25000 : 10000, 'conc-nowait to connect and appear online');
    const statusConc = await runCliJson(['status', '--json'], testEnv);
    assert.equal(statusConc.json.peers.filter((p: any) => p.name === 'conc-nowait' && p.status === 'online').length, 1);
    const stopConc = await runCliJson(['stop', 'conc-nowait', '--json'], testEnv);
    assert.equal(stopConc.code, 0, stopConc.stderr || stopConc.stdout);
    assert.equal(stopConc.json.stopped.length, 1);

    // Pending launch preserves initial permissionMode across dedup callers and stop cancels pre-PID child cleanly.
    const noopTerminal = join(binDir, isWin ? 'noop-terminal.ps1' : 'noop-terminal');
    if (isWin) {
      writeFileSync(noopTerminal, 'param([string]$script)\r\nexit 0\r\n', 'utf8');
    } else {
      writeFileSync(noopTerminal, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o700 });
      chmodSync(noopTerminal, 0o700);
    }
    const deferredEnv = { ...testEnv, PI_COMMS_AGY_TERMINAL: noopTerminal };
    const invCountBeforeCancel = readFileSync(invocationsFile, 'utf8').trim().split('\n').filter(Boolean).length;
    const pendFirst = await runCliJson(['spawn', '--name', 'perm-cancel', '--no-wait', '--json'], deferredEnv);
    assert.equal(pendFirst.code, 0, pendFirst.stderr || pendFirst.stdout);
    assert.equal(pendFirst.json.permissionMode, 'autonomous');
    const pendSecond = await runCliJson(
      ['spawn', '--name', 'perm-cancel', '--ask-permissions', '--no-wait', '--json'],
      deferredEnv,
    );
    assert.equal(pendSecond.code, 0, pendSecond.stderr || pendSecond.stdout);
    assert.equal(pendSecond.json.launchId, pendFirst.json.launchId);
    assert.equal(pendSecond.json.permissionMode, 'autonomous');
    const expectedScriptExt = isWin ? '.ps1' : process.platform === 'darwin' ? '.command' : '.sh';
    const expectedScriptPath = join(
      brokerDir,
      'agy-state',
      'launchers',
      `${pendFirst.json.launchId}${expectedScriptExt}`,
    );
    assert.equal(existsSync(expectedScriptPath), true);
    const stopPending = await runCliJson(['stop', 'perm-cancel', '--json'], testEnv);
    assert.equal(stopPending.code, 0, stopPending.stderr || stopPending.stdout);
    assert.equal(stopPending.json.stopped.length, 1);
    assert.equal(existsSync(expectedScriptPath), false);
    const pendingInstanceFile = join(brokerDir, 'agy-state', 'instances', `${pendFirst.json.launchId}.json`);
    assert.equal(existsSync(pendingInstanceFile), false);
    assert.equal(existsSync(`${pendingInstanceFile}.cancel`), true);
    const lateCliRes = await execFileAsync(
      process.execPath,
      ['--import', tsxLoader, srcCliPath, '--name=perm-cancel', '--dangerously-skip-permissions'],
      {
        env: {
          ...testEnv,
          PI_COMMS_AGY_INSTANCE_FILE: pendingInstanceFile,
        },
        encoding: 'utf8',
      },
    );
    assert.equal(lateCliRes.stdout, '');
    assert.equal(
      lateCliRes.stderr.replace(/\(node:\d+\) \[DEP\d+\][^\n]*\n(?:\(Use `node --trace-deprecation[^\n]*\n)?/g, '').trim(),
      '',
    );
    assert.equal(readFileSync(invocationsFile, 'utf8').trim().split('\n').filter(Boolean).length, invCountBeforeCancel);
    assert.equal(existsSync(pendingInstanceFile), false);

    // If pre-PID stop cannot write the .cancel marker, STOP_FAILED is thrown and the instance record stays on disk.
    const blockedCancelLaunchId = randomUUID();
    const blockedInstPath = join(brokerDir, 'agy-state', 'instances', `${blockedCancelLaunchId}.json`);
    mkdirSync(`${blockedInstPath}.cancel`, { recursive: true });
    writeFileSync(
      blockedInstPath,
      JSON.stringify({
        launchId: blockedCancelLaunchId,
        name: 'blocked-cancel-peer',
        cwd: wsDir,
        startedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    try {
      const stopBlocked = await runCliJson(['stop', blockedCancelLaunchId, '--json'], testEnv);
      assert.notEqual(stopBlocked.code, 0);
      assert.equal(stopBlocked.json?.error?.code, 'STOP_FAILED');
      assert.equal(existsSync(blockedInstPath), true);
    } finally {
      rmSync(`${blockedInstPath}.cancel`, { recursive: true, force: true });
      rmSync(blockedInstPath, { force: true });
    }

    if (isWin) {
      const winCmdTmpDir = join(shortRoot, 'win-cmd-tmp');
      mkdirSync(winCmdTmpDir, { recursive: true });
      const winCmdMarker = join(shortRoot, 'win-cmd-settings.json');
      const dummyAgyCmd = join(binDir, 'fake-agy-wrapper.cmd');
      const dummyTarget = join(binDir, 'fake-agy-cmd-target.mjs');
      writeFileSync(
        dummyTarget,
        `import { readFileSync, writeFileSync } from 'node:fs';\nconst i = process.argv.indexOf('--settings');\nif (i >= 0 && process.argv[i + 1]) {\n  const p = process.argv[i + 1];\n  writeFileSync(${JSON.stringify(winCmdMarker)}, JSON.stringify({ settingsPath: p, settings: JSON.parse(readFileSync(p, 'utf8')) }));\n}\n`,
        'utf8',
      );
      writeFileSync(dummyAgyCmd, `@echo off\r\n"${process.execPath}" "${dummyTarget}" %*\r\n`, 'utf8');
      const winTmpEnv = {
        ...testEnv,
        TMP: winCmdTmpDir,
        TEMP: winCmdTmpDir,
        TMPDIR: winCmdTmpDir,
        TSX_DISABLE_CACHE: '1',
        PI_COMMS_AGY_BIN: dummyAgyCmd,
        PI_COMMS_AGY_SETTINGS_JSON: '{"trustedWorkspaces":["C:\\\\ws"]}',
      };
      await execFileAsync(process.execPath, ['--import', tsxLoader, srcCliPath], {
        env: winTmpEnv,
        encoding: 'utf8',
      });
      const markerData = JSON.parse(readFileSync(winCmdMarker, 'utf8'));
      assert.deepEqual(markerData.settings.trustedWorkspaces, ['C:\\ws']);
      assert.equal(existsSync(markerData.settingsPath), false);
      assert.deepEqual(readdirSync(winCmdTmpDir), []);

      await assert.rejects(
        () =>
          execFileAsync(process.execPath, ['--import', tsxLoader, srcCliPath, '-i', 'bad%PATH%'], {
            env: winTmpEnv,
            encoding: 'utf8',
          }),
        /UNSAFE_CMD_WRAPPER/,
      );
      assert.deepEqual(readdirSync(winCmdTmpDir), []);
    }

    const stopByUuid = await runCliJson(['stop', nowaitOnline.id, '--json'], testEnv);
    assert.equal(stopByUuid.code, 0, stopByUuid.stderr || stopByUuid.stdout);
    assert.equal(stopByUuid.json.stopped.length, 1);

    // Stop --all stops remaining peer (researcher), and repeating is a clean empty list.
    const stopAll = await runCliJson(['stop', '--all', '--json'], testEnv);
    assert.equal(stopAll.code, 0);
    assert.equal(stopAll.json.stopped.length, 1);

    const stopAllAgain = await runCliJson(['stop', '--all', '--json'], testEnv);
    assert.equal(stopAllAgain.code, 0);
    assert.deepEqual(stopAllAgain.json.stopped, []);

    // Collision & launch-provenance regressions:
    const otherWsDir = join(shortRoot, 'other-ws');
    mkdirSync(otherWsDir, { recursive: true });
    const delayedEnv = { ...testEnv, PC_FAKE_AGY_CONNECT_DELAY_MS: '650' };

    // A) Launch-ID correlation ignores same-name impostor connecting while true child is booting.
    const impostorId = randomUUID();
    const impostorClient = new IntercomClient();
    const pendingRace = await runCliJson(['spawn', '--name', 'race-peer', '--cwd', wsDir, '--no-wait', '--json'], delayedEnv);
    assert.equal(pendingRace.code, 0, pendingRace.stderr || pendingRace.stdout);
    const raceLaunchId = pendingRace.json.launchId as string;
    await connect(
      impostorId,
      {
        name: 'race-peer',
        cwd: wsDir,
        model: 'antigravity',
        pid: process.pid,
        startedAt: Date.now(),
        lastActivity: Date.now(),
        runtimeId: randomUUID(),
        pairConsentV1: true,
        durableMailboxV1: true,
      },
      impostorClient,
      brokerUrl,
    );
    try {
      let claimedOnline: any;
      await waitFor(async () => {
        const st = await runCliJson(['status', '--json'], testEnv);
        const real = st.json.peers.find(
          (p: any) => p.name === 'race-peer' && p.id !== impostorId && p.status === 'online' && p.managed === true,
        );
        if (real) {
          claimedOnline = real;
          return true;
        }
        return false;
      }, isWin ? 25000 : 10000, 'true race-peer child to bind via launch-claim');
      assert.equal(claimedOnline.launchId, raceLaunchId);
      assert.notEqual(claimedOnline.id, impostorId);
      // External same-name peer must remain unmanaged even while a launch is pending or after it binds.
      const stAfter = await runCliJson(['status', '--json'], testEnv);
      const impostorRow = stAfter.json.peers.find((p: any) => p.id === impostorId);
      assert.equal(impostorRow?.managed, false);
    } finally {
      await impostorClient.disconnect();
      await runCliJson(['stop', '--all', '--json'], testEnv);
    }

    // B) Pending-launch join with --wait returns `already_online` (never `spawned`, preventing auto-approve hijack).
    const dedupNoWait = await runCliJson(['spawn', '--name', 'wait-dedup', '--cwd', wsDir, '--no-wait', '--json'], delayedEnv);
    assert.equal(dedupNoWait.code, 0);
    assert.equal(dedupNoWait.json.action, 'launching');
    const dedupJoined = await runCliJson(['spawn', '--name', 'wait-dedup', '--cwd', wsDir, '--json'], delayedEnv);
    assert.equal(dedupJoined.code, 0, dedupJoined.stderr || dedupJoined.stdout);
    assert.equal(dedupJoined.json.action, 'already_online');
    assert.equal(dedupJoined.json.peer.launchId, dedupNoWait.json.launchId);

    // C) Same-name spawn in a DIFFERENT workspace opens a brand-new peer + sets duplicateOnlineName;
    //    stopping a peer and re-running `spawn` in the same workspace ALSO opens a brand-new peer (never auto-wakes).
    const crossSpawn = await runCliJson(['spawn', '--name', 'wait-dedup', '--cwd', otherWsDir, '--json'], testEnv);
    assert.equal(crossSpawn.code, 0, crossSpawn.stderr || crossSpawn.stdout);
    assert.equal(crossSpawn.json.action, 'spawned');
    assert.equal(crossSpawn.json.duplicateOnlineName, true);
    assert.notEqual(crossSpawn.json.peer.id, dedupJoined.json.peer.id);

    await runCliJson(['stop', dedupJoined.json.peer.id, '--json'], testEnv);
    const freshAfterStop = await runCliJson(['spawn', '--name', 'wait-dedup', '--cwd', wsDir, '--json'], testEnv);
    assert.equal(freshAfterStop.code, 0, freshAfterStop.stderr || freshAfterStop.stdout);
    assert.equal(freshAfterStop.json.action, 'spawned');
    assert.notEqual(freshAfterStop.json.peer.id, dedupJoined.json.peer.id);
    assert.notEqual(freshAfterStop.json.peer.id, crossSpawn.json.peer.id);
    await runCliJson(['stop', '--all', '--json'], testEnv);

    // D) Wake security & exactness:
    //    - rejects mismatched --cwd against saved workspace;
    //    - fails AMBIGUOUS_PEER (with cwd/status/id) when 1 peer is online and another offline saved peer shares name;
    //    - refuses non-pi-comms arbitrary conversation fallback (returns PEER_NOT_FOUND).
    const badWakeCwd = await runCliJson(['wake', crossSpawn.json.peer.id, '--cwd', wsDir, '--json'], testEnv);
    assert.notEqual(badWakeCwd.code, 0);
    assert.equal(badWakeCwd.json?.error?.code, 'INVALID_INPUT');

    const wakeTargetAgain = await runCliJson(['spawn', '--name', 'wake-dup', '--cwd', wsDir, '--json'], testEnv);
    assert.equal(wakeTargetAgain.json.action, 'spawned');
    // Save an offline peer sharing name 'wake-dup' in otherWsDir:
    const offlineDupId = randomUUID();
    new PeerRegistry(join(brokerDir, 'agy-state')).upsert(offlineDupId, {
      enabled: true,
      name: 'wake-dup',
      cwd: otherWsDir,
    });
    const wakeAmbiguous = await runCliJson(['wake', 'wake-dup', '--json'], testEnv);
    assert.notEqual(wakeAmbiguous.code, 0);
    assert.equal(wakeAmbiguous.json?.error?.code, 'AMBIGUOUS_PEER');
    assert.match(wakeAmbiguous.json.error.message, new RegExp(wakeTargetAgain.json.peer.id));
    assert.match(wakeAmbiguous.json.error.message, new RegExp(offlineDupId));

    const wakeUnregistered = await runCliJson(['wake', 'totally-unregistered-chat-title', '--json'], testEnv);
    assert.notEqual(wakeUnregistered.code, 0);
    assert.equal(wakeUnregistered.json?.error?.code, 'PEER_NOT_FOUND');

    // E) `stop <UUID-A>` must NEVER match an unrelated pending launch B that merely shares A's saved name.
    const savedAId = randomUUID();
    new PeerRegistry(join(brokerDir, 'agy-state')).upsert(savedAId, {
      enabled: true,
      name: 'dup-stop-name',
      cwd: wsDir,
    });
    const pendingB = await runCliJson(['spawn', '--name', 'dup-stop-name', '--cwd', wsDir, '--no-wait', '--json'], deferredEnv);
    assert.equal(pendingB.code, 0);
    const stopWrongUuid = await runCliJson(['stop', savedAId, '--json'], testEnv);
    assert.notEqual(stopWrongUuid.code, 0);
    assert.equal(stopWrongUuid.json?.error?.code, 'PEER_NOT_FOUND');
    assert.equal(
      existsSync(join(brokerDir, 'agy-state', 'instances', `${pendingB.json.launchId}.json`)),
      true,
      'pending launch B must NOT be killed by stop <savedAId>',
    );

    // F) `status` never misattributes an external online peer to an unbound pending launch of the same name.
    const extSameNameId = randomUUID();
    const extSameName = new IntercomClient();
    await connect(
      extSameNameId,
      {
        name: 'dup-stop-name',
        cwd: wsDir,
        model: 'antigravity',
        pid: process.pid,
        startedAt: Date.now(),
        lastActivity: Date.now(),
        runtimeId: randomUUID(),
        pairConsentV1: true,
        durableMailboxV1: true,
      },
      extSameName,
      brokerUrl,
    );
    try {
      const stUnbound = await runCliJson(['status', '--json'], testEnv);
      const extRow = stUnbound.json.peers.find((p: any) => p.id === extSameNameId);
      const pendRow = stUnbound.json.peers.find((p: any) => p.launchId === pendingB.json.launchId);
      assert.equal(extRow?.managed, false);
      assert.equal(pendRow?.managed, true);
      assert.equal(pendRow?.status, 'offline');
    } finally {
      await extSameName.disconnect();
      await runCliJson(['stop', '--all', '--json'], testEnv);
    }

    // G) Direct `reconcileLaunchClaims`: `--no-wait` spawn binds conversationId during `status` and deletes claim file.
    const recSpawn = await runCliJson(['spawn', '--name', 'rec-peer', '--cwd', wsDir, '--no-wait', '--json'], testEnv);
    assert.equal(recSpawn.code, 0, recSpawn.stderr || recSpawn.stdout);
    const recLaunchId = recSpawn.json.launchId as string;
    const recClaimPath = join(brokerDir, 'agy-state', 'launch-claims', `${recLaunchId}.json`);
    await waitFor(() => existsSync(recClaimPath), isWin ? 20000 : 10000, 'reconcile test claim file created');
    const recStatus = await runCliJson(['status', '--json'], testEnv);
    assert.equal(recStatus.code, 0);
    const recRow = recStatus.json.peers.find((p: any) => p.launchId === recLaunchId);
    assert.ok(recRow?.id && recRow.id !== recLaunchId, 'status must reconcile conversationId onto instance');
    assert.equal(recRow.managed, true);
    assert.equal(existsSync(recClaimPath), false, 'reconciled claim file must be cleaned up');
    const recStop = await runCliJson(['stop', recRow.id, '--json'], testEnv);
    assert.equal(recStop.code, 0, recStop.stderr || recStop.stdout);

    // H) Online `wake` rejects mismatched `--cwd` with INVALID_INPUT.
    const onlineWakeSpawn = await runCliJson(['spawn', '--name', 'wake-online-cwd', '--cwd', wsDir, '--json'], testEnv);
    assert.equal(onlineWakeSpawn.code, 0);
    try {
      const badOnlineWake = await runCliJson(
        ['wake', onlineWakeSpawn.json.peer.id, '--cwd', otherWsDir, '--json'],
        testEnv,
      );
      assert.notEqual(badOnlineWake.code, 0);
      assert.equal(badOnlineWake.json?.error?.code, 'INVALID_INPUT');
    } finally {
      await runCliJson(['stop', '--all', '--json'], testEnv);
    }

    // I) No `PI_COMMS_AGY_*` leak into direct `pi-comms-agy` or unnamed `wake` runs, and foreign launch-claims stay intact.
    const foreignLaunchId = randomUUID();
    const foreignClaimPath = join(brokerDir, 'agy-state', 'launch-claims', `${foreignLaunchId}.json`);
    mkdirSync(join(brokerDir, 'agy-state', 'launch-claims'), { recursive: true });
    writeFileSync(
      foreignClaimPath,
      JSON.stringify({ launchId: foreignLaunchId, conversationId: randomUUID(), claimedAt: new Date().toISOString() }),
      'utf8',
    );
    try {
      await execFileAsync(process.execPath, ['--import', tsxLoader, srcCliPath, '-i', 'hello'], {
        env: {
          ...testEnv,
          PC_FAKE_AGY_EXIT_IMMEDIATELY: '1',
          PI_COMMS_AGY_LAUNCH_ID: foreignLaunchId,
          PI_COMMS_AGY_NAME: 'leaked-parent-name',
        },
        encoding: 'utf8',
      });
      const directInvocations = readFileSync(invocationsFile, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l));
      const directInv = directInvocations[directInvocations.length - 1];
      assert.equal(directInv.launchId, null);
      assert.equal(directInv.name, null);
      assert.equal(existsSync(foreignClaimPath), true, 'direct launch exit must never unlink a foreign launch claim');
    } finally {
      rmSync(foreignClaimPath, { force: true });
    }

    const unnamedWakeId = randomUUID();
    mkdirSync(join(homeDir, '.gemini', 'antigravity-cli', 'brain', unnamedWakeId), { recursive: true });
    new PeerRegistry(join(brokerDir, 'agy-state')).upsert(unnamedWakeId, {
      enabled: true,
      cwd: wsDir,
    });
    const unnamedWake = await runCliJson(['wake', unnamedWakeId, '--json'], {
      ...testEnv,
      PI_COMMS_AGY_NAME: 'leaked-wake-name',
    });
    assert.equal(unnamedWake.code, 0, unnamedWake.stderr || unnamedWake.stdout);
    const wakeInvocations = readFileSync(invocationsFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(wakeInvocations[wakeInvocations.length - 1].name, null);
    await runCliJson(['stop', '--all', '--json'], testEnv);

    // J) Case-insensitive env helpers and path-traversal containment on instances / launch-claims.
    const mergedEnv = cleanSubprocessEnv(
      { pi_comms_agy_name: 'old', Pi_Comms_Agy_Launch_Id: foreignLaunchId, KEEP_VAR: 'ok' },
      { PI_COMMS_AGY_NAME: 'new' },
    );
    assert.equal('pi_comms_agy_name' in mergedEnv, false);
    assert.equal(mergedEnv.PI_COMMS_AGY_NAME, 'new');
    assert.equal(mergedEnv.KEEP_VAR, 'ok');
    deleteEnvKeys(mergedEnv, ['PI_COMMS_AGY_LAUNCH_ID', 'PI_COMMS_AGY_NAME']);
    assert.equal('Pi_Comms_Agy_Launch_Id' in mergedEnv, false);
    assert.equal('PI_COMMS_AGY_NAME' in mergedEnv, false);

    const agyStateDir = join(brokerDir, 'agy-state');
    const victimPeerPath = join(agyStateDir, 'peers', 'victim.json');
    const evilInstPath = join(agyStateDir, 'instances', 'evil.json');
    mkdirSync(join(agyStateDir, 'peers'), { recursive: true });
    mkdirSync(join(agyStateDir, 'instances'), { recursive: true });
    writeFileSync(victimPeerPath, '{"keep":true}\n', 'utf8');
    writeFileSync(
      evilInstPath,
      JSON.stringify({
        launchId: '../peers/victim',
        cwd: wsDir,
        startedAt: '2020-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    try {
      assert.equal(
        readManagedInstances(agyStateDir).some((r) => r.launchId.includes('victim')),
        false,
      );
      pruneStaleInstances(agyStateDir);
      assert.equal(existsSync(victimPeerPath), true, 'path traversal launchId must never unlink outside instances/');
    } finally {
      rmSync(victimPeerPath, { force: true });
      rmSync(evilInstPath, { force: true });
    }

    // K) Locked claim reconciliation merges without clobbering newer PIDs/markers, and symlink subdirs under launchers/ stay safe.
    const mergeLaunchId = randomUUID();
    const mergeConvId = randomUUID();
    const mergeInstPath = join(agyStateDir, 'instances', `${mergeLaunchId}.json`);
    const mergeClaimPath = join(agyStateDir, 'launch-claims', `${mergeLaunchId}.json`);
    const staleSnapshot = {
      launchId: mergeLaunchId,
      name: 'merge-peer',
      cwd: wsDir,
      startedAt: new Date().toISOString(),
    };
    const diskWithPids = {
      ...staleSnapshot,
      launcherPid: process.pid,
      agyPid: process.pid,
      agyStartMarker: 'Sat Dec 12 10:00:00 2026',
    };
    writeFileSync(mergeInstPath, JSON.stringify(diskWithPids), 'utf8');
    mkdirSync(join(agyStateDir, 'launch-claims'), { recursive: true });
    writeFileSync(
      mergeClaimPath,
      JSON.stringify({ launchId: mergeLaunchId, conversationId: mergeConvId, claimedAt: new Date().toISOString() }),
      'utf8',
    );
    const agyExtDir = join(shortRoot, 'agy-ext-outside');
    const agyOutsideFile = join(agyExtDir, 'outside.txt');
    const agySubLink = join(agyStateDir, 'launchers', 'sub-link');
    mkdirSync(join(agyStateDir, 'launchers'), { recursive: true });
    mkdirSync(agyExtDir, { recursive: true });
    writeFileSync(agyOutsideFile, 'keep-me\n', 'utf8');
    symlinkSync(agyExtDir, agySubLink, isWin ? 'junction' : 'dir');
    try {
      await reconcileLaunchClaims(agyStateDir, [staleSnapshot]);
      const reconciledOnDisk = JSON.parse(readFileSync(mergeInstPath, 'utf8'));
      assert.equal(reconciledOnDisk.conversationId, mergeConvId);
      assert.equal(reconciledOnDisk.launcherPid, process.pid);
      assert.equal(reconciledOnDisk.agyPid, process.pid);
      assert.equal(reconciledOnDisk.agyStartMarker, 'Sat Dec 12 10:00:00 2026');
      assert.equal(existsSync(mergeClaimPath), false);

      cleanupInstanceFiles(agyStateDir, {
        ...reconciledOnDisk,
        launcherScriptPath: join(agySubLink, 'outside.txt'),
      });
      assert.equal(existsSync(agyOutsideFile), true, 'symlink subdir inside launchers/ must never unlink outside');
    } finally {
      rmSync(mergeInstPath, { force: true });
      rmSync(`${mergeInstPath}.lock`, { force: true });
      rmSync(mergeClaimPath, { force: true });
      if (isWin) {
        try {
          rmSync(agySubLink, { force: true });
        } catch {
          rmdirSync(agySubLink);
        }
      } else {
        rmSync(agySubLink, { force: true });
      }
      rmSync(agyExtDir, { recursive: true, force: true });
    }

    // L) Fast child exit during instance lock contention propagates exit code and cleans up instead of hanging.
    const fastExitNode = join(binDir, 'fast-exit-agy.mjs');
    const fastExitBin = isWin ? fastExitNode : join(binDir, 'fast-exit-agy');
    const fastExitPidFile = join(shortRoot, 'fast-exit-pid.txt');
    writeFileSync(
      fastExitNode,
      `import { writeFileSync } from 'node:fs';
if (process.env.PC_FAST_EXIT_PID_FILE) {
  writeFileSync(process.env.PC_FAST_EXIT_PID_FILE, String(process.pid), 'utf8');
}
process.exit(7);
`,
      'utf8',
    );
    if (!isWin) {
      writeFileSync(
        fastExitBin,
        `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(fastExitNode)} "$@"
`,
        { mode: 0o700 },
      );
      chmodSync(fastExitBin, 0o700);
    }
    const contendLaunchId = randomUUID();
    const contendInstPath = join(agyStateDir, 'instances', `${contendLaunchId}.json`);
    const contendLockPath = `${contendInstPath}.lock`;
    mkdirSync(join(agyStateDir, 'instances'), { recursive: true });
    writeFileSync(
      contendInstPath,
      JSON.stringify({ launchId: contendLaunchId, cwd: wsDir, startedAt: new Date().toISOString() }),
      'utf8',
    );
    writeFileSync(contendLockPath, `${process.pid}\n${Date.now()}\nheld-token\n`, { mode: 0o600 });
    try {
      const contendPromise = execFileAsync(
        process.execPath,
        ['--import', tsxLoader, srcCliPath, '--name', 'fast-exit-contend'],
        {
          env: {
            ...testEnv,
            PI_COMMS_AGY_BIN: fastExitBin,
            PI_COMMS_AGY_INSTANCE_FILE: contendInstPath,
            PC_FAST_EXIT_PID_FILE: fastExitPidFile,
          },
          encoding: 'utf8',
          timeout: 15_000,
        },
      ).then(
        () => ({ code: 0 }),
        (err: any) => ({ code: typeof err?.code === 'number' ? err.code : 1 }),
      );
      let fastPid = 0;
      await waitFor(() => {
        try {
          const n = Number(readFileSync(fastExitPidFile, 'utf8').trim());
          if (Number.isSafeInteger(n) && n > 0) {
            fastPid = n;
            return true;
          }
        } catch {}
        return false;
      }, 10_000, 'fast-exit child wrote pid');
      await waitFor(() => !isPidAlive(fastPid), 10_000, 'fast-exit child exited');
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(existsSync(contendInstPath), true, 'instance file must remain until lock is released');
      assert.equal(existsSync(contendLockPath), true, 'lock must remain held until after child exits');
      rmSync(contendLockPath, { force: true });
      const contendRes = await contendPromise;
      assert.equal(contendRes.code, 7, 'fast exit under lock contention must preserve child exit code');
      assert.equal(existsSync(contendInstPath), false, 'fast exit under lock contention must still clean instance file');
      assert.equal(existsSync(contendLockPath), false, 'fast exit under lock contention must leave no lock file');
    } finally {
      rmSync(fastExitPidFile, { force: true });
      rmSync(contendLockPath, { force: true });
      rmSync(contendInstPath, { force: true });
    }

    // M) Symlinked `instances/` and `launch-claims/` directories cannot trick `pruneStaleInstances` into deleting external files.
    const symStateDir = join(shortRoot, 'sym-state');
    const extInstDir = join(shortRoot, 'ext-inst-dir');
    const extClaimDir = join(shortRoot, 'ext-claim-dir');
    const symInstLaunchId = randomUUID();
    const symInstTarget = join(extInstDir, `${symInstLaunchId}.json`);
    const symCancelTarget = join(extInstDir, `${randomUUID()}.json.cancel`);
    const symClaimLaunchId = randomUUID();
    const symClaimTarget = join(extClaimDir, `${symClaimLaunchId}.json`);
    const symInstancesLink = join(symStateDir, 'instances');
    const symClaimsLink = join(symStateDir, 'launch-claims');
    mkdirSync(symStateDir, { recursive: true });
    mkdirSync(extInstDir, { recursive: true });
    mkdirSync(extClaimDir, { recursive: true });
    writeFileSync(
      symInstTarget,
      JSON.stringify({
        launchId: symInstLaunchId,
        cwd: wsDir,
        startedAt: '2020-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    writeFileSync(symCancelTarget, '', 'utf8');
    writeFileSync(
      symClaimTarget,
      JSON.stringify({ launchId: symClaimLaunchId, conversationId: randomUUID(), claimedAt: '2020-01-01T00:00:00.000Z' }),
      'utf8',
    );
    symlinkSync(extInstDir, symInstancesLink, isWin ? 'junction' : 'dir');
    symlinkSync(extClaimDir, symClaimsLink, isWin ? 'junction' : 'dir');
    try {
      const symPruned = pruneStaleInstances(symStateDir, Date.now() + 120_000);
      assert.equal(symPruned.length, 0);
      assert.equal(existsSync(symInstTarget), true, 'symlinked instances/ must not unlink external instance JSON');
      assert.equal(existsSync(symCancelTarget), true, 'symlinked instances/ must not unlink external .cancel file');
      assert.equal(existsSync(symClaimTarget), true, 'symlinked launch-claims/ must not unlink external claim JSON');
    } finally {
      for (const link of [symInstancesLink, symClaimsLink]) {
        if (isWin) {
          try {
            rmSync(link, { force: true });
          } catch {
            try {
              rmdirSync(link);
            } catch {}
          }
        } else {
          rmSync(link, { force: true });
        }
      }
      rmSync(symStateDir, { recursive: true, force: true });
      rmSync(extInstDir, { recursive: true, force: true });
      rmSync(extClaimDir, { recursive: true, force: true });
    }

    // N) Locked instance removal waits for lock & refuses unlocked timeout deletion, external/non-instance/symlink PI_COMMS_AGY_INSTANCE_FILE is ignored, symlinked .json entries are skipped, and pruneStaleInstances reclaims orphan dead locks.
    const lockRaceLaunchId = randomUUID();
    const lockRaceInstPath = join(agyStateDir, 'instances', `${lockRaceLaunchId}.json`);
    const lockRaceLockPath = `${lockRaceInstPath}.lock`;
    writeFileSync(
      lockRaceInstPath,
      JSON.stringify({ launchId: lockRaceLaunchId, name: 'lock-race', cwd: wsDir, startedAt: new Date().toISOString() }),
      'utf8',
    );
    writeFileSync(lockRaceLockPath, `${process.pid}\n${Date.now()}\nheld-token\n`, { mode: 0o600 });
    try {
      const removePromise = removeInstanceFileLocked(agyStateDir, lockRaceInstPath);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(existsSync(lockRaceInstPath), true, 'removeInstanceFileLocked must wait while instance lock is held');
      await removeInstanceFileLocked(agyStateDir, lockRaceInstPath, 120);
      assert.equal(existsSync(lockRaceInstPath), true, 'LAUNCH_BUSY timeout must not unlink instance without lock ownership');
      assert.equal(existsSync(lockRaceLockPath), true, 'LAUNCH_BUSY timeout must preserve holder lock');
      rmSync(lockRaceLockPath, { force: true });
      await removePromise;
      assert.equal(existsSync(lockRaceInstPath), false);
      assert.equal(existsSync(lockRaceLockPath), false);
      const recreated = await updateInstanceFileLocked(lockRaceInstPath, (current) => ({
        ...current,
        name: 'recreated',
      }));
      assert.equal(recreated, null, 'updateInstanceFileLocked must not recreate a removed instance file');
      assert.equal(existsSync(lockRaceInstPath), false);
    } finally {
      rmSync(lockRaceLockPath, { force: true });
      rmSync(lockRaceInstPath, { force: true });
    }

    const dotLockLaunchId = randomUUID();
    const dotLockInstPath = join(agyStateDir, 'instances', `${dotLockLaunchId}.json.lock`);
    const dotLockCancelPath = `${dotLockInstPath}.cancel`;
    writeFileSync(dotLockInstPath, `${process.pid}\n${Date.now()}\nactive-token\n`, { mode: 0o600 });
    writeFileSync(dotLockCancelPath, String(Date.now()), { mode: 0o600 });
    const symEntryLaunchId = randomUUID();
    const symEntryOutside = join(shortRoot, 'sym-entry-outside.json');
    const symEntryLink = join(agyStateDir, 'instances', `${symEntryLaunchId}.json`);
    writeFileSync(
      symEntryOutside,
      JSON.stringify({ launchId: symEntryLaunchId, name: 'sym-entry', cwd: wsDir, startedAt: new Date().toISOString() }),
      'utf8',
    );
    let agyEntrySymlinked = false;
    try {
      symlinkSync(symEntryOutside, symEntryLink);
      agyEntrySymlinked = true;
    } catch (err) {
      if (!isWin || (err as NodeJS.ErrnoException)?.code !== 'EPERM') throw err;
    }
    try {
      const dotLockRes = await execFileAsync(
        process.execPath,
        ['--import', tsxLoader, srcCliPath, '--name', 'dot-lock-check'],
        {
          env: {
            ...testEnv,
            PI_COMMS_AGY_BIN: fastExitBin,
            PI_COMMS_AGY_INSTANCE_FILE: dotLockInstPath,
          },
          encoding: 'utf8',
          timeout: 15_000,
        },
      ).then(
        () => ({ code: 0 }),
        (err: any) => ({ code: typeof err?.code === 'number' ? err.code : 1 }),
      );
      assert.equal(dotLockRes.code, 7, 'cli.ts must ignore .json.lock despite .cancel sidecar and still spawn fastExitBin');
      assert.equal(existsSync(dotLockInstPath), true, 'cli.ts must ignore PI_COMMS_AGY_INSTANCE_FILE ending in .json.lock');
      assert.equal(existsSync(dotLockCancelPath), true);
      assert.equal(existsSync(`${dotLockInstPath}.lock`), false);
      await removeInstanceFileLocked(agyStateDir, dotLockInstPath);
      assert.equal(existsSync(dotLockInstPath), true, 'removeInstanceFileLocked must reject .json.lock directly');

      if (agyEntrySymlinked) {
        assert.equal(
          readManagedInstances(agyStateDir).some((r) => r.launchId === symEntryLaunchId),
          false,
          'readManagedInstances must ignore symlinked .json entries inside real instances/',
        );
        assert.equal(existsSync(symEntryOutside), true);
      }
    } finally {
      rmSync(dotLockCancelPath, { force: true });
      rmSync(dotLockInstPath, { force: true });
      rmSync(`${dotLockInstPath}.lock`, { force: true });
      rmSync(symEntryLink, { force: true });
      rmSync(symEntryOutside, { force: true });
    }

    const lockedPruneId = randomUUID();
    const lockedPruneInst = join(agyStateDir, 'instances', `${lockedPruneId}.json`);
    const lockedPruneLock = `${lockedPruneInst}.lock`;
    const lockedPruneScript = join(agyStateDir, 'launchers', `${lockedPruneId}.sh`);
    mkdirSync(join(agyStateDir, 'launchers'), { recursive: true });
    writeFileSync(lockedPruneScript, '#!/usr/bin/env bash\n', { mode: 0o700 });
    writeFileSync(
      lockedPruneInst,
      JSON.stringify({
        launchId: lockedPruneId,
        name: 'locked-prune-agy',
        cwd: wsDir,
        launcherScriptPath: lockedPruneScript,
        startedAt: '2020-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    writeFileSync(lockedPruneLock, `${process.pid}\n${Date.now()}\nheld-prune\n`, { mode: 0o600 });
    try {
      const keptWhileLocked = pruneStaleInstances(agyStateDir, Date.now());
      assert.equal(keptWhileLocked.some((r) => r.launchId === lockedPruneId), true, 'locked stale AGY record must stay live while lock is held');
      assert.equal(existsSync(lockedPruneInst), true);
      assert.equal(existsSync(lockedPruneScript), true);
      assert.equal(existsSync(lockedPruneLock), true);
      rmSync(lockedPruneLock, { force: true });
      const afterUnlock = pruneStaleInstances(agyStateDir, Date.now());
      assert.equal(afterUnlock.some((r) => r.launchId === lockedPruneId), false, 'stale AGY record must prune once lock is released');
      assert.equal(existsSync(lockedPruneInst), false);
      assert.equal(existsSync(lockedPruneScript), false);
    } finally {
      rmSync(lockedPruneLock, { force: true });
      rmSync(lockedPruneInst, { force: true });
      rmSync(lockedPruneScript, { force: true });
    }

    const outsideInst = join(shortRoot, 'outside-instance.json');
    writeFileSync(outsideInst, JSON.stringify({ keep: true }), 'utf8');
    const symCliBrokerDir = join(shortRoot, 'sym-cli-broker');
    const symCliStateDir = join(symCliBrokerDir, 'agy-state');
    const symCliExtDir = join(shortRoot, 'sym-cli-ext');
    const symCliInstancesLink = join(symCliStateDir, 'instances');
    const symCliTarget = join(symCliExtDir, `${randomUUID()}.json`);
    mkdirSync(symCliStateDir, { recursive: true });
    mkdirSync(symCliExtDir, { recursive: true });
    writeFileSync(symCliTarget, JSON.stringify({ keep: 'via-symlink' }), 'utf8');
    symlinkSync(symCliExtDir, symCliInstancesLink, isWin ? 'junction' : 'dir');
    try {
      const outsideRes = await execFileAsync(
        process.execPath,
        ['--import', tsxLoader, srcCliPath, '--name', 'outside-inst-check'],
        {
          env: {
            ...testEnv,
            PI_COMMS_AGY_BIN: fastExitBin,
            PI_COMMS_AGY_INSTANCE_FILE: outsideInst,
          },
          encoding: 'utf8',
          timeout: 15_000,
        },
      ).then(
        () => ({ code: 0 }),
        (err: any) => ({ code: typeof err?.code === 'number' ? err.code : 1 }),
      );
      assert.equal(outsideRes.code, 7);
      assert.equal(existsSync(outsideInst), true, 'cli.ts must never unlink PI_COMMS_AGY_INSTANCE_FILE outside instances/');
      assert.equal(existsSync(`${outsideInst}.lock`), false, 'cli.ts must never create .lock outside instances/');

      const symLinkCliRes = await execFileAsync(
        process.execPath,
        ['--import', tsxLoader, srcCliPath, '--name', 'sym-inst-check'],
        {
          env: {
            ...testEnv,
            PI_COMMS_BROKER_DIR: symCliBrokerDir,
            PI_COMMS_AGY_BIN: fastExitBin,
            PI_COMMS_AGY_INSTANCE_FILE: join(symCliInstancesLink, basename(symCliTarget)),
          },
          encoding: 'utf8',
          timeout: 15_000,
        },
      ).then(
        () => ({ code: 0 }),
        (err: any) => ({ code: typeof err?.code === 'number' ? err.code : 1 }),
      );
      assert.equal(symLinkCliRes.code, 7);
      assert.equal(existsSync(symCliTarget), true, 'cli.ts must never unlink through a symlinked instances/ directory');
      assert.equal(existsSync(`${symCliTarget}.lock`), false, 'cli.ts must never lock through a symlinked instances/ directory');
    } finally {
      rmSync(outsideInst, { force: true });
      rmSync(`${outsideInst}.lock`, { force: true });
      if (isWin) {
        try {
          rmSync(symCliInstancesLink, { force: true });
        } catch {
          try {
            rmdirSync(symCliInstancesLink);
          } catch {}
        }
      } else {
        rmSync(symCliInstancesLink, { force: true });
      }
      rmSync(symCliBrokerDir, { recursive: true, force: true });
      rmSync(symCliExtDir, { recursive: true, force: true });
    }

    const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPid = deadChild.pid!;
    await new Promise<void>((resolvePromise) => deadChild.once('exit', () => resolvePromise()));
    const orphanDeadLock = join(agyStateDir, 'instances', `${randomUUID()}.json.lock`);
    const liveOrphanLock = join(agyStateDir, 'instances', `${randomUUID()}.json.lock`);
    writeFileSync(orphanDeadLock, `${deadPid}\n0\norphan-token\n`, { mode: 0o600 });
    writeFileSync(liveOrphanLock, `${process.pid}\n${Date.now()}\nlive-token\n`, { mode: 0o600 });
    try {
      pruneStaleInstances(agyStateDir, Date.now());
      assert.equal(existsSync(orphanDeadLock), false, 'pruneStaleInstances must reclaim orphan dead .json.lock');
      assert.equal(existsSync(liveOrphanLock), true, 'pruneStaleInstances must leave live .json.lock untouched');
    } finally {
      rmSync(orphanDeadLock, { force: true });
      rmSync(liveOrphanLock, { force: true });
    }
  } finally {
    await piClient.disconnect();
  }
});
