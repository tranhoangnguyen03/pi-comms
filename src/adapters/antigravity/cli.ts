#!/usr/bin/env node
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { INTERCOM_PACKAGE_VERSION } from '../../transport/broker/runtime-claim.ts';
import { inspectCliAgyBrain, readPeerHostInfo, wakeOrcaPeerById } from '../../transport/orca.ts';
import { cleanSubprocessEnv, deleteEnvKeys } from './ls.ts';
import {
  cmdSpawn,
  cmdStatus,
  cmdStop,
  cmdWake,
  inspectProcess,
  isValidInstanceFilePath,
  removeInstanceFileLocked,
  updateInstanceFileLocked,
} from './launcher.ts';
import { formatPiManageResult, managePiPeer, validatePiManageInput } from './pi-launcher.ts';
import { setParentRevocation } from './lineage.ts';
import {
  formatWindowManageResult,
  manageWindows,
  transferLineageOnSessionSwitch,
  type WindowAuthority,
  type WindowRuntime,
} from './windows.ts';
import { getAgentDirPath, getIntercomDirPath } from '../../transport/broker/paths.ts';
import {
  getEnvPath,
  getHomeDir,
  isDirectChildOfRealDir,
  pathsEqual,
  resolveAgyBin,
  resolveAgyStateDir,
  resolveBrokerEntryUrl,
  resolveNodeBin,
  resolveWinSpawnSpec,
} from './paths.ts';
import { PeerRegistry, type PeerRegistryRecord } from './store.ts';

function writeAtomicPrivateFile(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    if (process.platform !== 'win32') {
      chmodSync(tmp, 0o600);
    }
    renameSync(tmp, filePath);
  } finally {
    rmSync(tmp, { force: true });
  }
}

interface AgyConversationSummary {
  id: string;
  modified: string;
  status: string;
  title: string;
}

interface InstallMarker {
  managedBy: string;
  version: string;
  mode: 'copy';
  installedAt: string;
}

interface BinMarker {
  managedBy: string;
  binLink: string;
  target: string;
  installedAt: string;
}

const INSTALL_META_FILE = '.pi-comms-install.json';
const CMD_SHIM_MARKER = ':: managed-by: pi-comms-agy';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONV_LINE_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s+.+?\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s+(.+?)\s*$/i;

function resolveRepoRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const twoUp = resolve(here, '../..');
  if (existsSync(join(twoUp, 'plugins/antigravity/plugin.json'))) {
    return twoUp;
  }
  const threeUp = resolve(here, '../../..');
  if (existsSync(join(threeUp, 'plugins/antigravity/plugin.json'))) {
    return threeUp;
  }
  return twoUp;
}

function getInstallTargets(env: NodeJS.ProcessEnv = process.env) {
  const repoRoot = resolveRepoRoot();
  const home = getHomeDir(env);
  return {
    repoRoot,
    pluginSource: join(repoRoot, 'plugins/antigravity'),
    cliSource: join(repoRoot, 'dist/antigravity/cli.js'),
    pluginLink: join(home, '.gemini/config/plugins/pi-comms'),
    binLink: join(home, '.local/bin', process.platform === 'win32' ? 'pi-comms-agy.cmd' : 'pi-comms-agy'),
    binMetaFile: join(home, '.gemini/config/.pi-comms-bin.json'),
  };
}

function readLstat(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

function isManagedCopyDir(dirPath: string): boolean {
  const stat = readLstat(dirPath);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false;
  const metaPath = join(dirPath, INSTALL_META_FILE);
  const metaStat = readLstat(metaPath);
  if (!metaStat || metaStat.isSymbolicLink() || !metaStat.isFile()) return false;
  if (typeof process.getuid === 'function' && metaStat.uid !== process.getuid()) return false;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<InstallMarker>;
    return parsed.managedBy === 'pi-comms-agy';
  } catch {
    return false;
  }
}

function readManagedBinMarker(metaPath: string, expectedBinLink: string): BinMarker | null {
  const metaStat = readLstat(metaPath);
  if (!metaStat || metaStat.isSymbolicLink() || !metaStat.isFile()) return null;
  if (typeof process.getuid === 'function' && metaStat.uid !== process.getuid()) return null;
  try {
    const parsed = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<BinMarker>;
    if (
      parsed.managedBy !== 'pi-comms-agy' ||
      typeof parsed.binLink !== 'string' ||
      typeof parsed.target !== 'string'
    ) {
      return null;
    }
    if (!pathsEqual(parsed.binLink, expectedBinLink)) return null;
    return parsed as BinMarker;
  } catch {
    return null;
  }
}

function parseInstallFlags(args: string[]) {
  let copy = false;
  let linkBin = false;
  let force = false;
  for (const arg of args) {
    if (arg === '--copy') copy = true;
    else if (arg === '--link-bin') linkBin = true;
    else if (arg === '--force') force = true;
    else {
      throw new Error(
        `UNKNOWN_FLAG: unknown option "${arg}" for install (supported: --copy, --link-bin, --force)`,
      );
    }
  }
  return { copy, linkBin, force };
}

function parseUninstallFlags(args: string[]) {
  let force = false;
  for (const arg of args) {
    if (arg === '--force') force = true;
    else {
      throw new Error(`UNKNOWN_FLAG: unknown option "${arg}" for uninstall (supported: --force)`);
    }
  }
  return { force };
}

function parseListFlags(args: string[]) {
  let showAll = false;
  for (const arg of args) {
    if (arg === '--all') showAll = true;
    else {
      throw new Error(`UNKNOWN_FLAG: unknown option "${arg}" for list (supported: --all)`);
    }
  }
  return { showAll };
}

function isManagedWinCmdShim(filePath: string): boolean {
  try {
    return readFileSync(filePath, 'utf8').includes(CMD_SHIM_MARKER);
  } catch {
    return false;
  }
}

function formatWinCmdShim(nodeBin: string, cliSource: string): string {
  return `@echo off\r\n${CMD_SHIM_MARKER}\r\n"${nodeBin}" "${resolve(cliSource)}" %*\r\n`;
}

function removeSymlinkOrJunction(linkPath: string): void {
  if (process.platform === 'win32') {
    const stat = readLstat(linkPath);
    if (stat?.isSymbolicLink()) {
      try {
        rmdirSync(linkPath);
        return;
      } catch {
        // File symlink falls back to rmSync below.
      }
    }
  }
  rmSync(linkPath, { force: true });
}

function preflightPluginDest(
  destPath: string,
  sourcePath: string,
  copy: boolean,
  force: boolean,
): 'create' | 'unchanged' | 'replace' {
  const stat = readLstat(destPath);
  if (!stat) return 'create';

  if (stat.isSymbolicLink()) {
    const currentTarget = resolve(dirname(destPath), readlinkSync(destPath));
    if (!copy && pathsEqual(currentTarget, sourcePath)) {
      return 'unchanged';
    }
    if (!force) {
      throw new Error(
        `Existing symlink at ${destPath} points to ${currentTarget}. Re-run with --force to replace it.`,
      );
    }
    return 'replace';
  }

  if (stat.isDirectory() && isManagedCopyDir(destPath)) {
    if (copy || force) return 'replace';
    throw new Error(
      `Existing managed copy at ${destPath}. Re-run with --copy to update the copy, or --force to replace with a symlink.`,
    );
  }

  throw new Error(
    `Refusing to overwrite non-managed path at ${destPath}. Move or remove it manually before installing pi-comms.`,
  );
}

function preflightBinDest(
  destPath: string,
  sourcePath: string,
  force: boolean,
): 'create' | 'unchanged' | 'replace' {
  const stat = readLstat(destPath);
  if (!stat) return 'create';

  if (process.platform === 'win32' && stat.isFile() && isManagedWinCmdShim(destPath)) {
    const currentText = readFileSync(destPath, 'utf8').toLowerCase();
    const expectedLine = `"${resolve(sourcePath).toLowerCase()}"`;
    if (currentText.includes(expectedLine)) {
      return 'unchanged';
    }
    if (!force) {
      throw new Error(`Existing pi-comms-agy shim at ${destPath} targets a different build. Re-run with --force to replace it.`);
    }
    return 'replace';
  }

  if (stat.isSymbolicLink()) {
    const currentTarget = resolve(dirname(destPath), readlinkSync(destPath));
    if (pathsEqual(currentTarget, sourcePath)) {
      return 'unchanged';
    }
    if (!force) {
      throw new Error(
        `Existing symlink at ${destPath} points to ${currentTarget}. Re-run with --force to replace it.`,
      );
    }
    return 'replace';
  }

  throw new Error(
    `Refusing to overwrite non-symlink file at ${destPath}. Move or remove it manually before linking pi-comms-agy.`,
  );
}

function applyPluginLink(
  linkPath: string,
  targetPath: string,
  plan: 'create' | 'unchanged' | 'replace',
): 'created' | 'unchanged' | 'updated' | 'copied' {
  if (plan === 'unchanged') return 'unchanged';
  mkdirSync(dirname(linkPath), { recursive: true });
  let replacedCopy = false;
  if (plan === 'replace') {
    const stat = readLstat(linkPath);
    if (stat?.isSymbolicLink()) {
      removeSymlinkOrJunction(linkPath);
    } else if (stat && isManagedCopyDir(linkPath)) {
      rmSync(linkPath, { recursive: true, force: true });
      replacedCopy = true;
    }
  }
  try {
    symlinkSync(targetPath, linkPath, process.platform === 'win32' ? 'junction' : undefined);
    return plan === 'create' ? 'created' : 'updated';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV')) {
      const state = applyStagedCopy(targetPath, linkPath, 'create');
      return replacedCopy || plan === 'replace' ? 'updated' : state;
    }
    throw err;
  }
}

function applyBinLink(
  linkPath: string,
  targetPath: string,
  plan: 'create' | 'unchanged' | 'replace',
): 'created' | 'unchanged' | 'updated' {
  if (plan === 'unchanged') return 'unchanged';
  mkdirSync(dirname(linkPath), { recursive: true });
  if (process.platform === 'win32') {
    writeFileSync(linkPath, formatWinCmdShim(resolveNodeBin(), targetPath), 'utf8');
    return plan === 'create' ? 'created' : 'updated';
  }
  if (plan === 'replace') {
    const stat = readLstat(linkPath);
    if (stat?.isSymbolicLink()) {
      rmSync(linkPath, { force: true });
    }
  }
  symlinkSync(targetPath, linkPath);
  return plan === 'create' ? 'created' : 'updated';
}

function applyStagedCopy(
  sourcePath: string,
  destPath: string,
  plan: 'create' | 'replace',
): 'copied' | 'updated' {
  const parent = dirname(destPath);
  mkdirSync(parent, { recursive: true });
  const stageDir = join(parent, `.pi-comms-stage-${process.pid}-${Date.now()}`);
  const backupDir = join(parent, `.pi-comms-backup-${process.pid}-${Date.now()}`);

  rmSync(stageDir, { recursive: true, force: true });
  rmSync(backupDir, { recursive: true, force: true });

  let movedOldToBackup = false;
  try {
    cpSync(sourcePath, stageDir, { recursive: true });
    const marker: InstallMarker = {
      managedBy: 'pi-comms-agy',
      version: INTERCOM_PACKAGE_VERSION,
      mode: 'copy',
      installedAt: new Date().toISOString(),
    };
    writeFileSync(join(stageDir, INSTALL_META_FILE), JSON.stringify(marker, null, 2) + '\n', 'utf8');

    if (plan === 'replace') {
      renameSync(destPath, backupDir);
      movedOldToBackup = true;
    }
    renameSync(stageDir, destPath);
    if (movedOldToBackup) {
      rmSync(backupDir, { recursive: true, force: true });
    }
    return plan === 'create' ? 'copied' : 'updated';
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    if (movedOldToBackup && !readLstat(destPath) && readLstat(backupDir)) {
      try {
        renameSync(backupDir, destPath);
      } catch {}
    }
    throw err;
  }
}

function requiredPluginArtifacts(targets: ReturnType<typeof getInstallTargets>, includeCli: boolean): string[] {
  return [
    join(targets.pluginSource, 'plugin.json'),
    join(targets.pluginSource, 'mcp_config.json'),
    join(targets.pluginSource, 'hooks.json'),
    join(targets.pluginSource, 'package.json'),
    join(targets.pluginSource, 'LICENSE'),
    join(targets.pluginSource, 'THIRD-PARTY-NOTICES.md'),
    join(targets.pluginSource, 'dist/mcp.js'),
    join(targets.pluginSource, 'dist/hook.js'),
    join(targets.pluginSource, 'dist/VERSION'),
    join(targets.pluginSource, 'dist/transport/broker/broker.js'),
    join(targets.pluginSource, 'skills/comms-approve/SKILL.md'),
    join(targets.pluginSource, 'skills/comms-connect/SKILL.md'),
    join(targets.pluginSource, 'skills/comms-revoke/SKILL.md'),
    join(targets.pluginSource, 'skills/pi-comms/SKILL.md'),
    ...(includeCli ? [targets.cliSource] : []),
  ];
}

function assertPluginArtifactsExist(targets: ReturnType<typeof getInstallTargets>, includeCli: boolean): void {
  for (const file of requiredPluginArtifacts(targets, includeCli)) {
    if (!existsSync(file)) {
      throw new Error(`Missing built plugin artifact: ${file}. Run "npm run build" in ${targets.repoRoot} first.`);
    }
  }
}

export function ensurePluginInstalled(env: NodeJS.ProcessEnv = process.env): 'installed' | 'present' {
  const targets = getInstallTargets(env);
  const stat = readLstat(targets.pluginLink);
  if (stat) {
    if (stat.isSymbolicLink() && !existsSync(targets.pluginLink)) {
      assertPluginArtifactsExist(targets, false);
      applyPluginLink(targets.pluginLink, targets.pluginSource, 'replace');
      return 'installed';
    }
    return 'present';
  }
  assertPluginArtifactsExist(targets, false);
  try {
    applyPluginLink(targets.pluginLink, targets.pluginSource, 'create');
    return 'installed';
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST' && readLstat(targets.pluginLink)) {
      return 'present';
    }
    throw err;
  }
}

function cmdInstall(args: string[]) {
  const opts = parseInstallFlags(args);
  const targets = getInstallTargets();

  const isEphemeralNpx = targets.repoRoot.includes('/_npx/') || targets.repoRoot.includes('\\_npx\\');
  if (isEphemeralNpx && (!opts.copy || opts.linkBin)) {
    throw new Error(
      'EPHEMERAL_NPX_INSTALL: invoked from an ephemeral npx cache. Re-run with "npx -y -p pi-comms pi-comms-agy install --copy" (without --link-bin), or use "npm install -g pi-comms" / "pi install npm:pi-comms" with --link-bin.',
    );
  }

  assertPluginArtifactsExist(targets, opts.linkBin);

  const pluginPlan = preflightPluginDest(targets.pluginLink, targets.pluginSource, opts.copy, opts.force);
  const binPlan = opts.linkBin ? preflightBinDest(targets.binLink, targets.cliSource, opts.force) : null;

  if (opts.copy) {
    const copyPlan: 'create' | 'replace' = pluginPlan === 'create' ? 'create' : 'replace';
    const state = applyStagedCopy(targets.pluginSource, targets.pluginLink, copyPlan);
    console.log(`Antigravity plugin (${state} copy): ${targets.pluginLink}`);
  } else {
    const pluginState = applyPluginLink(targets.pluginLink, targets.pluginSource, pluginPlan);
    console.log(`Antigravity plugin (${pluginState}): ${targets.pluginLink} -> ${targets.pluginSource}`);
  }

  if (opts.linkBin && binPlan) {
    const existingMarker = binPlan === 'unchanged' ? readManagedBinMarker(targets.binMetaFile, targets.binLink) : null;
    const hadManagedMarker =
      existingMarker !== null && pathsEqual(existingMarker.target, targets.cliSource);
    const binState = applyBinLink(targets.binLink, targets.cliSource, binPlan);
    if (binPlan === 'create' || binPlan === 'replace' || hadManagedMarker) {
      writeAtomicPrivateFile(targets.binMetaFile, {
        managedBy: 'pi-comms-agy',
        binLink: resolve(targets.binLink),
        target: resolve(targets.cliSource),
        installedAt: new Date().toISOString(),
      } satisfies BinMarker);
    }
    console.log(`Shortcut binary (${binState}): ${targets.binLink} -> ${targets.cliSource}`);
    const binDir = dirname(targets.binLink);
    const pathDirs = getEnvPath()
      .split(delimiter)
      .map((p) => resolve(p || '.'));
    if (!pathDirs.some((p) => pathsEqual(p, binDir))) {
      console.log(`Note: ${binDir} is not currently in PATH.`);
    }
  }
}

function preflightRemovePlugin(destPath: string, expectedTarget: string, force: boolean): 'missing' | 'symlink' | 'copy' {
  const stat = readLstat(destPath);
  if (!stat) return 'missing';
  if (stat.isSymbolicLink()) {
    const currentTarget = resolve(dirname(destPath), readlinkSync(destPath));
    if (!pathsEqual(currentTarget, expectedTarget) && !force) {
      throw new Error(`Refusing to remove symlink at ${destPath} pointing to ${currentTarget} without --force.`);
    }
    return 'symlink';
  }
  if (stat.isDirectory() && isManagedCopyDir(destPath)) {
    return 'copy';
  }
  throw new Error(`Refusing to remove non-managed path at ${destPath}. Remove it manually if intended.`);
}

function preflightRemoveBin(destPath: string, expectedTarget: string, force: boolean): 'missing' | 'symlink' {
  const stat = readLstat(destPath);
  if (!stat) return 'missing';
  if (process.platform === 'win32' && stat.isFile() && isManagedWinCmdShim(destPath)) {
    return 'symlink';
  }
  if (stat.isSymbolicLink()) {
    const currentTarget = resolve(dirname(destPath), readlinkSync(destPath));
    if (!pathsEqual(currentTarget, expectedTarget) && !force) {
      throw new Error(`Refusing to remove symlink at ${destPath} pointing to ${currentTarget} without --force.`);
    }
    return 'symlink';
  }
  throw new Error(`Refusing to remove non-symlink path at ${destPath}. Remove it manually if intended.`);
}

function cmdUninstall(args: string[]) {
  const { force } = parseUninstallFlags(args);
  const targets = getInstallTargets();
  const pluginPlan = preflightRemovePlugin(targets.pluginLink, targets.pluginSource, force);
  const binMarker = readManagedBinMarker(targets.binMetaFile, targets.binLink);
  const binPlan = binMarker ? preflightRemoveBin(targets.binLink, binMarker.target, force) : 'unmanaged';

  if (pluginPlan === 'symlink') {
    removeSymlinkOrJunction(targets.pluginLink);
    console.log(`Removed plugin symlink: ${targets.pluginLink}`);
  } else if (pluginPlan === 'copy') {
    rmSync(targets.pluginLink, { recursive: true, force: true });
    console.log(`Removed plugin copy: ${targets.pluginLink}`);
  } else {
    console.log(`Plugin not present: ${targets.pluginLink}`);
  }

  if (binPlan === 'symlink') {
    rmSync(targets.binLink, { force: true });
    rmSync(targets.binMetaFile, { force: true });
    console.log(`Removed shortcut binary: ${targets.binLink}`);
  } else if (binPlan === 'missing') {
    rmSync(targets.binMetaFile, { force: true });
    console.log(`Shortcut binary not present: ${targets.binLink}`);
  }
}

function listAgyConversations(agyBin: string): { rows: AgyConversationSummary[]; error?: string } {
  try {
    const spawnSpec = resolveWinSpawnSpec(agyBin, ['conversations', 'list', '--sort', 'age', '--limit', '0']);
    const out = execFileSync(spawnSpec.command, spawnSpec.args, {
      env: cleanSubprocessEnv(process.env),
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(spawnSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    const rows: AgyConversationSummary[] = [];
    for (const line of out.split(/\r?\n/)) {
      const m = CONV_LINE_RE.exec(line.trim());
      if (!m) continue;
      rows.push({
        id: m[1],
        modified: m[2],
        status: m[3],
        title: m[4].trim(),
      });
    }
    return { rows: rows.reverse() };
  } catch (err) {
    return { rows: [], error: err instanceof Error ? err.message : String(err) };
  }
}

function formatPeerRow(peer: PeerRegistryRecord, agyTitle?: string): string {
  const name = peer.name || (agyTitle && agyTitle !== '(untitled)' ? agyTitle : '(unnamed)');
  const status = peer.enabled ? 'enabled' : 'disabled';
  return `${peer.conversationId}  ${status.padEnd(8)}  ${peer.updatedAt}  ${name}${peer.cwd ? `  [${peer.cwd}]` : ''}`;
}

function cmdList(args: string[]) {
  const { showAll } = parseListFlags(args);
  const registry = new PeerRegistry(resolveAgyStateDir());
  const peers = registry.list();
  const agyResult = listAgyConversations(resolveAgyBin());
  const agyById = new Map(agyResult.rows.map((c) => [c.id, c]));

  if (peers.length === 0) {
    console.log('No registered pi-comms Antigravity peers yet.');
    console.log('Run "pi-comms-agy" (or start "agy" and send "/pi-comms:comms-connect") to register a peer.');
  } else {
    console.log('Registered pi-comms Antigravity peers:');
    console.log('CONVERSATION_ID                       STATUS    UPDATED_AT                NAME');
    for (const peer of peers) {
      console.log(formatPeerRow(peer, agyById.get(peer.conversationId)?.title));
    }
  }

  if (showAll) {
    if (agyResult.error) {
      console.log(`\nNote: could not query live agy conversations (${agyResult.error}).`);
    } else if (agyResult.rows.length > 0) {
      console.log('\nRecent Antigravity conversations:');
      for (const conv of agyResult.rows.slice(0, 20)) {
        const tag = registry.isEnabled(conv.id) ? '[pi-comms]' : '          ';
        console.log(`${conv.id}  ${tag}  ${conv.modified}  ${conv.title}`);
      }
    } else {
      console.log('\nNo Antigravity conversations found.');
    }
  }
}

async function pickConversationInteractively(
  peers: PeerRegistryRecord[],
  agyConvs: AgyConversationSummary[],
  agyError?: string,
): Promise<string> {
  const agyById = new Map(agyConvs.map((c) => [c.id, c]));
  const items: Array<{ id: string; label: string }> = [];
  const seen = new Set<string>();

  for (const peer of peers) {
    if (!peer.enabled) continue;
    seen.add(peer.conversationId);
    const title = peer.name || agyById.get(peer.conversationId)?.title || '(unnamed)';
    items.push({
      id: peer.conversationId,
      label: `[pi-comms] ${title} (${peer.conversationId.slice(0, 8)}, ${peer.updatedAt})`,
    });
  }
  for (const conv of agyConvs.slice(0, 15)) {
    if (seen.has(conv.id)) continue;
    items.push({
      id: conv.id,
      label: `[agy]      ${conv.title} (${conv.id.slice(0, 8)}, ${conv.modified})`,
    });
  }

  if (items.length === 0) {
    throw new Error(
      agyError
        ? `No Antigravity peers found, and failed to list agy conversations (${agyError}).`
        : 'No Antigravity peers or saved conversations found to resume.',
    );
  }
  if (!process.stdin.isTTY) {
    throw new Error('Interactive --resume selection requires a TTY. Pass a peer name or conversation UUID.');
  }

  items.forEach((item, index) => {
    console.log(`${String(index + 1).padStart(2, ' ')}) ${item.label}`);
  });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(`Select conversation [1-${items.length}] (q to cancel): `)).trim();
    if (!answer || answer.toLowerCase() === 'q') {
      throw new Error('Cancelled.');
    }
    if (!/^\d+$/.test(answer)) {
      throw new Error(`Invalid selection: ${answer}`);
    }
    const idx = Number.parseInt(answer, 10);
    if (!Number.isInteger(idx) || idx < 1 || idx > items.length) {
      throw new Error(`Invalid selection: ${answer}`);
    }
    return items[idx - 1].id;
  } finally {
    rl.close();
  }
}

async function resolveResumeTarget(query: string | null, agyBin: string): Promise<string> {
  const registry = new PeerRegistry(resolveAgyStateDir());
  if (!query) {
    const agyResult = listAgyConversations(agyBin);
    return pickConversationInteractively(registry.list(), agyResult.rows, agyResult.error);
  }

  try {
    return registry.resolve(query);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.startsWith('PEER_NOT_FOUND:')) {
      throw err;
    }
  }

  const agyResult = listAgyConversations(agyBin);
  const agyConvs = agyResult.rows;
  const trimmed = query.trim();
  const titleMatches = agyConvs.filter(
    (c) => c.title !== '(untitled)' && c.title.toLowerCase() === trimmed.toLowerCase(),
  );
  if (titleMatches.length === 1) return titleMatches[0].id;
  if (titleMatches.length > 1) {
    throw new Error(
      `AMBIGUOUS_CONVERSATION: multiple Antigravity conversations titled "${trimmed}": ${titleMatches.map((m) => m.id).join(', ')}`,
    );
  }

  if (/^[0-9a-f-]{4,}$/i.test(trimmed)) {
    const prefixMatches = agyConvs.filter((c) => c.id.toLowerCase().startsWith(trimmed.toLowerCase()));
    if (prefixMatches.length === 1) return prefixMatches[0].id;
    if (prefixMatches.length > 1) {
      throw new Error(
        `AMBIGUOUS_UUID_PREFIX: "${trimmed}" matches ${prefixMatches.map((m) => m.id).join(', ')}`,
      );
    }
  }

  if (UUID_RE.test(trimmed)) return trimmed;
  throw new Error(
    agyResult.error
      ? `PEER_NOT_FOUND: no registered peer matching "${query}", and agy query failed (${agyResult.error})`
      : `PEER_NOT_FOUND: no registered peer or saved Antigravity conversation matching "${query}"`,
  );
}

function parseLaunchArgs(argv: string[]) {
  let resumeRequested = false;
  let resumeQuery: string | null = null;
  let name: string | null = null;
  let initialPrompt: string | null = null;
  let askPermissions = false;
  const passArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      passArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--ask-permissions') {
      askPermissions = true;
      continue;
    }
    if (arg === '--name') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-') || !next.trim()) {
        throw new Error('--name requires a non-empty label value');
      }
      name = next.trim();
      i++;
      continue;
    }
    if (arg.startsWith('--name=')) {
      const val = arg.slice('--name='.length);
      if (!val.trim()) {
        throw new Error('--name= requires a non-empty label value');
      }
      name = val.trim();
      continue;
    }
    if (arg === '--resume' || arg === '-r') {
      resumeRequested = true;
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        resumeQuery = next;
        i++;
      }
      continue;
    }
    if (arg.startsWith('--resume=')) {
      resumeRequested = true;
      resumeQuery = arg.slice('--resume='.length) || null;
      continue;
    }
    if (arg === '-i' || arg === '--initial-prompt') {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`${arg} requires a prompt string (use --initial-prompt=... if it starts with '-')`);
      }
      initialPrompt = next;
      i++;
      continue;
    }
    if (arg.startsWith('--initial-prompt=')) {
      initialPrompt = arg.slice('--initial-prompt='.length);
      continue;
    }
    passArgs.push(arg);
  }

  return { resumeRequested, resumeQuery, name, initialPrompt, askPermissions, passArgs };
}

function printHelp() {
  console.log(`pi-comms — Visible Pi & Antigravity peer window manager (and pi-comms-agy shortcut)

Unified window commands (Pi & Antigravity):
  pi-comms windows list [--runtime pi|agy] [--scope mine|all] [--json]
      List open and saved offline Pi and Antigravity windows with ownership status
  pi-comms windows spawn [--runtime pi|agy] [--name <label>] [--cwd <dir>] [--model <model>] [--fresh] [--ask-permissions] [--timeout <sec>] [--json]
      Open a new visible Pi or Antigravity window in the workspace
  pi-comms windows wake <name|uuid> | --targets <a,b> [--runtime pi|agy] [--model <model>] [--ask-permissions] [--timeout <sec>] [--json]
      Reopen one or more saved offline windows (auto-detects Pi vs Antigravity when --runtime is omitted)
  pi-comms windows stop <name|uuid> | --all | --orphans [--runtime pi|agy] [--json]
      Close managed window(s) or live orphaned windows (auto-detects Pi vs Antigravity when --runtime is omitted)
  pi-comms windows takeover <name|uuid> | --from-owner <name|uuid> --to <session-uuid> [--runtime pi|agy] [--json]
      Switch ownership of a teammate or leftover squad to a target Main chat
  pi-comms windows cleanup [--mode scan|close_orphans|takeover_orphans|prune_only] [--to <session-uuid>] [--runtime pi|agy] [--json]
  pi-comms cleanup [same flags]
      Preview (default: scan) or clean up leftover windows with no active boss and dead crash records

Antigravity setup & direct launch (pi-comms-agy):
  pi-comms-agy install [--copy] [--link-bin] [--force]
      Install ~/.gemini/config/plugins/pi-comms (symlink by default; --copy copies standalone).
      Add --link-bin to also symlink ~/.local/bin/pi-comms-agy (ensure ~/.local/bin is in PATH).
  pi-comms-agy uninstall [--force]       Remove installed plugin and shortcut symlink
  pi-comms-agy list [--all]              List registered pi-comms Antigravity peers
  pi-comms-agy [--name <label>] [--ask-permissions] [agy...]
      Launch new agy session with /pi-comms:comms-connect
  pi-comms-agy --resume | -r [name|uuid] Resume registered peer (or pick interactively)
  pi-comms-agy -i <prompt>               Start or resume with a custom initial prompt

Setup routes:
  - Both Pi + agy:   pi install npm:pi-comms && ~/.pi/agent/npm/node_modules/.bin/pi-comms-agy install --link-bin
  - agy only (npm):  npm install -g pi-comms && pi-comms-agy install   (no Pi required)
  - agy only (copy): npx -y -p pi-comms pi-comms-agy install --copy  (bare agy + /pi-comms:comms-connect only)

In Antigravity TUI:
  /pi-comms:comms-connect                              Reconnect if previously disconnected (auto-connects by default)
  /pi-comms:comms-disconnect                           Disconnect & disable auto-connect until re-connected
  /pi-comms:comms-approve                              List visible peers and approval status
  /pi-comms:comms-approve <p1,p2|all> [--mesh] [why]   Approve peer(s) permanently until revoked
  /pi-comms:comms-revoke [p1,p2|all]                   List approved peers or revoke permanently in both directions
  /pi-comms:comms-trust [local|pair]                   Toggle local trust mode (skip per-pair prompts)

Notes:
  - Spawned Antigravity windows pass --dangerously-skip-permissions by default; pass --ask-permissions to keep interactive permission prompts.
  - Default broker & state directory is ~/.pi/agent/comms (even without Pi installed); export the same
    absolute PI_COMMS_BROKER_DIR across Pi and agy shells to isolate or override.`);
}

async function cleanupTrackedInstanceFiles(
  instanceFile: string | undefined,
  scriptPath: string | undefined,
  settingsFilePath?: string,
  tempSettingsFilePath?: string,
  launchId?: string,
): Promise<void> {
  const stateDir = resolveAgyStateDir();
  if (instanceFile) {
    await removeInstanceFileLocked(stateDir, instanceFile);
  }
  const launchersRoot = join(stateDir, 'launchers');
  for (const extraPath of [scriptPath, settingsFilePath]) {
    if (extraPath && isDirectChildOfRealDir(launchersRoot, extraPath)) {
      rmSync(resolve(extraPath), { force: true });
    }
  }
  if (tempSettingsFilePath) {
    rmSync(tempSettingsFilePath, { force: true });
  }
  if (launchId && UUID_RE.test(launchId)) {
    const claimsRoot = join(stateDir, 'launch-claims');
    const claimPath = join(claimsRoot, `${launchId}.json`);
    if (isDirectChildOfRealDir(claimsRoot, claimPath)) {
      rmSync(resolve(claimPath), { force: true });
    }
  }
}

async function killCancelledChild(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4000,
      });
    } catch {}
    return;
  }
  try {
    process.kill(child.pid, 'SIGTERM');
  } catch {}
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline && child.exitCode === null && child.signalCode === null) {
    await new Promise((r) => setTimeout(r, 25));
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {}
  }
}

function readTrackedInstanceScript(instanceFile: string | undefined): {
  existingInstance?: Record<string, unknown>;
  trackedScriptPath?: string;
  trackedSettingsFilePath?: string;
  trackedLaunchId?: string;
} {
  if (!instanceFile || !existsSync(instanceFile)) return {};
  try {
    const parsedRecord = JSON.parse(readFileSync(instanceFile, 'utf8')) as Record<string, unknown>;
    if (parsedRecord && typeof parsedRecord === 'object' && !Array.isArray(parsedRecord)) {
      return {
        existingInstance: parsedRecord,
        ...(typeof parsedRecord.launcherScriptPath === 'string'
          ? { trackedScriptPath: parsedRecord.launcherScriptPath }
          : {}),
        ...(typeof parsedRecord.settingsFilePath === 'string'
          ? { trackedSettingsFilePath: parsedRecord.settingsFilePath }
          : {}),
        ...(typeof parsedRecord.launchId === 'string' ? { trackedLaunchId: parsedRecord.launchId } : {}),
      };
    }
  } catch {}
  return {};
}

function parsePiSubcommandArgs(argv: string[]): { rawInput: Record<string, unknown>; json: boolean } {
  const [sub, ...rest] = argv;
  if (!sub || (sub !== 'spawn' && sub !== 'wake' && sub !== 'status' && sub !== 'list' && sub !== 'stop')) {
    throw new Error('INVALID_INPUT: usage: pi-comms-agy pi <spawn|wake|status|stop> [flags] [--json]');
  }
  const action = sub === 'status' ? 'list' : sub;
  const rawInput: Record<string, unknown> = { action };
  let json = false;
  const positionals: string[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const raw = rest[i];
    if (raw === '--json') {
      json = true;
      continue;
    }
    if (raw === '--fresh') {
      rawInput.fresh = true;
      continue;
    }
    if (raw === '--all') {
      rawInput.all = true;
      continue;
    }
    if (raw === '--orphans') {
      rawInput.orphans = true;
      continue;
    }
    let flag = raw;
    let inline: string | undefined;
    if (raw.startsWith('--') && raw.includes('=')) {
      const idx = raw.indexOf('=');
      flag = raw.slice(0, idx);
      inline = raw.slice(idx + 1);
    }
    const readVal = () => {
      if (inline !== undefined) return inline;
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`INVALID_INPUT: missing value for ${flag} (use ${flag}=<value> for values starting with "-")`);
      }
      i += 1;
      return next;
    };
    if (flag === '--name') rawInput.name = readVal();
    else if (flag === '--target') rawInput.target = readVal();
    else if (flag === '--cwd') rawInput.cwd = readVal();
    else if (flag === '--model') rawInput.model = readVal();
    else if (flag === '--timeout') {
      const n = Number(readVal());
      if (!Number.isFinite(n)) throw new Error('INVALID_INPUT: --timeout must be a number');
      rawInput.timeoutSeconds = n;
    } else if (raw.startsWith('-')) {
      throw new Error(`INVALID_INPUT: unknown flag ${raw}`);
    } else {
      positionals.push(raw);
    }
  }
  if ((action === 'wake' || action === 'stop') && !rawInput.target && positionals[0]) {
    rawInput.target = positionals[0];
  }
  return { rawInput, json };
}

async function cmdPiManage(argv: string[]): Promise<void> {
  const { rawInput, json } = parsePiSubcommandArgs(argv);
  const input = validatePiManageInput(rawInput);
  const stateDir = resolveAgyStateDir(process.env);
  const intercomDir = getIntercomDirPath(getAgentDirPath(process.env), process.env);
  const brokerUrl = resolveBrokerEntryUrl(import.meta.url);
  const res = await managePiPeer(input, {
    stateDir,
    intercomDir,
    brokerUrl,
    defaultCwd: process.cwd(),
    env: process.env,
    agyRegistry: new PeerRegistry(stateDir),
  });
  if (json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    process.stdout.write(formatPiManageResult(res, () => false) + '\n');
  }
}

function parseWindowsSubcommandArgs(argv: string[]): {
  rawInput: Record<string, unknown>;
  defaultRuntime: WindowRuntime;
  callerId?: string;
  callerName?: string;
  authority: WindowAuthority;
  toOwnerId?: string;
  json: boolean;
} {
  const [sub, ...rest] = argv;
  if (
    !sub ||
    (sub !== 'spawn' &&
      sub !== 'wake' &&
      sub !== 'status' &&
      sub !== 'list' &&
      sub !== 'stop' &&
      sub !== 'takeover' &&
      sub !== 'cleanup')
  ) {
    throw new Error('INVALID_INPUT: usage: pi-comms windows <list|spawn|wake|stop|takeover|cleanup> [flags] [--json]');
  }
  const action = sub === 'status' ? 'list' : sub;
  const rawInput: Record<string, unknown> = { action };
  let defaultRuntime: WindowRuntime = 'pi';
  let callerId: string | undefined;
  let callerName: string | undefined;
  let authority: WindowAuthority = 'global';
  let toOwnerId: string | undefined;
  let json = false;
  const positionals: string[] = [];
  const targetsList: string[] = [];

  for (let i = 0; i < rest.length; i += 1) {
    const raw = rest[i];
    if (raw === '--json') {
      json = true;
      continue;
    }
    if (raw === '--fresh') {
      rawInput.fresh = true;
      continue;
    }
    if (raw === '--all') {
      rawInput.all = true;
      continue;
    }
    if (raw === '--orphans') {
      rawInput.orphans = true;
      continue;
    }
    if (raw === '--ask-permissions') {
      rawInput.askPermissions = true;
      continue;
    }
    let flag = raw;
    let inline: string | undefined;
    if (raw.startsWith('--') && raw.includes('=')) {
      const idx = raw.indexOf('=');
      flag = raw.slice(0, idx);
      inline = raw.slice(idx + 1);
    }
    const readVal = () => {
      if (inline !== undefined) return inline;
      const next = rest[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`INVALID_INPUT: missing value for ${flag} (use ${flag}=<value> for values starting with "-")`);
      }
      i += 1;
      return next;
    };
    if (flag === '--runtime') rawInput.runtime = readVal();
    else if (flag === '--default-runtime') {
      const v = readVal();
      if (v !== 'pi' && v !== 'agy') throw new Error('INVALID_INPUT: --default-runtime must be "pi" or "agy"');
      defaultRuntime = v;
    } else if (flag === '--scope') {
      const v = readVal();
      if (v !== 'mine' && v !== 'all') throw new Error('INVALID_INPUT: --scope must be "mine" or "all"');
      rawInput.scope = v;
    } else if (flag === '--authority') {
      const v = readVal();
      if (v !== 'agent' && v !== 'global') throw new Error('INVALID_INPUT: --authority must be "agent" or "global"');
      authority = v;
    } else if (flag === '--caller-id') callerId = readVal();
    else if (flag === '--caller-name') callerName = readVal();
    else if (flag === '--to') toOwnerId = readVal();
    else if (flag === '--from-owner') rawInput.fromOwner = readVal();
    else if (flag === '--mode') rawInput.mode = readVal();
    else if (flag === '--name') rawInput.name = readVal();
    else if (flag === '--target') {
      const v = readVal();
      if (action === 'takeover' || action === 'wake') targetsList.push(v);
      else rawInput.target = v;
    } else if (flag === '--targets') {
      for (const item of readVal().split(',').map((s) => s.trim()).filter(Boolean)) {
        targetsList.push(item);
      }
    } else if (flag === '--cwd') rawInput.cwd = readVal();
    else if (flag === '--model') rawInput.model = readVal();
    else if (flag === '--timeout') {
      const n = Number(readVal());
      if (!Number.isFinite(n)) throw new Error('INVALID_INPUT: --timeout must be a number');
      rawInput.timeoutSeconds = n;
    } else if (raw.startsWith('-')) {
      throw new Error(`INVALID_INPUT: unknown flag ${raw}`);
    } else {
      positionals.push(raw);
    }
  }
  if (action === 'takeover' || action === 'wake') {
    if (targetsList.length === 1 && positionals.length === 0) {
      rawInput.target = targetsList[0];
    } else if (targetsList.length > 0 || positionals.length > 0) {
      const allTargets = [...targetsList, ...positionals];
      if (allTargets.length === 1) rawInput.target = allTargets[0];
      else rawInput.targets = allTargets;
    }
  } else if (action === 'stop' && !rawInput.target && positionals[0]) {
    rawInput.target = positionals[0];
  } else if (action === 'spawn' && !rawInput.name && positionals[0]) {
    rawInput.name = positionals[0];
  }
  return { rawInput, defaultRuntime, callerId, callerName, authority, toOwnerId, json };
}

async function cmdWindows(argv: string[]): Promise<void> {
  const sub = argv[0];
  const stateDir = resolveAgyStateDir(process.env);

  if (sub === 'transfer') {
    let fromId = '';
    let toId = '';
    let newName: string | undefined;
    let rt: WindowRuntime | undefined;
    for (let i = 1; i < argv.length; i += 1) {
      const raw = argv[i];
      const eq = raw.indexOf('=');
      const flag = eq >= 0 ? raw.slice(0, eq) : raw;
      const val = eq >= 0 ? raw.slice(eq + 1) : argv[++i] || '';
      if (flag === '--from') fromId = val;
      else if (flag === '--to') toId = val;
      else if (flag === '--caller-name') newName = val;
      else if (flag === '--runtime' && (val === 'pi' || val === 'agy')) rt = val;
    }
    const res = await transferLineageOnSessionSwitch(stateDir, fromId, toId, {
      ...(newName ? { newParentName: newName } : {}),
      ...(rt ? { newParentRuntime: rt } : {}),
    });
    process.stdout.write(JSON.stringify({ ok: true, action: 'transferred', ...res }) + '\n');
    return;
  }

  if (sub === 'revoke-mark') {
    let parentId = '';
    let childId = '';
    let revoked = false;
    for (let i = 1; i < argv.length; i += 1) {
      const raw = argv[i];
      const eq = raw.indexOf('=');
      const flag = eq >= 0 ? raw.slice(0, eq) : raw;
      const val = eq >= 0 ? raw.slice(eq + 1) : argv[++i] || '';
      if (flag === '--parent') parentId = val;
      else if (flag === '--child') childId = val;
      else if (flag === '--revoked') revoked = val === 'true' || val === '1';
    }
    await setParentRevocation(stateDir, parentId, childId, revoked);
    process.stdout.write(JSON.stringify({ ok: true, action: 'revoke_marked', revoked }) + '\n');
    return;
  }

  const { rawInput, defaultRuntime, callerId, callerName, authority, toOwnerId, json } =
    parseWindowsSubcommandArgs(argv);
  const intercomDir = getIntercomDirPath(getAgentDirPath(process.env), process.env);
  const brokerUrl = resolveBrokerEntryUrl(import.meta.url);
  const selfPath = fileURLToPath(import.meta.url);
  const siblingCli = join(dirname(selfPath), 'cli.js');
  const agyCliPath = existsSync(siblingCli) ? siblingCli : selfPath;
  const res = await manageWindows(rawInput, {
    defaultRuntime,
    stateDir,
    intercomDir,
    brokerUrl,
    defaultCwd: process.cwd(),
    env: process.env,
    agyRegistry: new PeerRegistry(stateDir),
    ...(callerId ? { callerId } : {}),
    ...(callerName ? { callerName } : {}),
    authority,
    ...(toOwnerId ? { toOwnerId } : {}),
    agyDeps: {
      cliPath: agyCliPath,
      ensurePluginInstalled,
    },
  });
  if (json) {
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } else {
    process.stdout.write(formatWindowManageResult(res, () => false, { host: defaultRuntime }) + '\n');
  }
}

declare const __PI_COMMS_UNIFIED_CLI__: boolean | undefined;

export async function runCli(argv: string[] = process.argv.slice(2), opts: { unified?: boolean } = {}) {
  const first = argv[0];
  const invokedAsUnified =
    opts.unified === true ||
    (typeof __PI_COMMS_UNIFIED_CLI__ !== 'undefined' && __PI_COMMS_UNIFIED_CLI__ === true) ||
    /^pi-comms(?:\.js|\.cmd|\.exe)?$/i.test((process.argv[1] || '').split(/[\\/]/).pop() || '');

  if (first === '-h' || first === '--help' || (!first && invokedAsUnified)) {
    printHelp();
    return;
  }
  if (first === 'windows') {
    await cmdWindows(argv.slice(1));
    return;
  }
  if (first === 'cleanup') {
    await cmdWindows(['cleanup', ...argv.slice(1)]);
    return;
  }
  if (first === 'install') {
    cmdInstall(argv.slice(1));
    return;
  }
  if (first === 'uninstall') {
    cmdUninstall(argv.slice(1));
    return;
  }
  if (first === 'list') {
    cmdList(argv.slice(1));
    return;
  }
  if (first === 'spawn') {
    await cmdSpawn(argv.slice(1), {
      cliPath: fileURLToPath(import.meta.url),
      ensurePluginInstalled,
    });
    return;
  }
  if (first === 'wake') {
    await cmdWake(argv.slice(1), {
      cliPath: fileURLToPath(import.meta.url),
      ensurePluginInstalled,
    });
    return;
  }
  if (first === 'stop') {
    await cmdStop(argv.slice(1));
    return;
  }
  if (first === 'status') {
    await cmdStatus(argv.slice(1));
    return;
  }
  if (first === 'pi') {
    await cmdPiManage(argv.slice(1));
    return;
  }

  const rawInstanceFile = process.env.PI_COMMS_AGY_INSTANCE_FILE?.trim() || undefined;
  const instanceFile =
    rawInstanceFile && isValidInstanceFilePath(resolveAgyStateDir(), rawInstanceFile)
      ? resolve(rawInstanceFile)
      : undefined;
  const cancelFile = instanceFile ? `${instanceFile}.cancel` : undefined;
  const isLaunchCancelled = () =>
    Boolean(instanceFile && ((cancelFile && existsSync(cancelFile)) || !existsSync(instanceFile)));
  const { trackedScriptPath, trackedSettingsFilePath, trackedLaunchId } = readTrackedInstanceScript(instanceFile);
  const trackedOrEnvLaunchId = instanceFile
    ? (trackedLaunchId ?? (process.env.PI_COMMS_AGY_LAUNCH_ID?.trim() || undefined))
    : undefined;

  let parsed: ReturnType<typeof parseLaunchArgs>;
  let agyBin: string;
  const agyArgs: string[] = [];
  let tempSettingsFilePath: string | undefined;
  let spawnSpec: ReturnType<typeof resolveWinSpawnSpec>;
  try {
    parsed = parseLaunchArgs(argv);
    agyBin = resolveAgyBin();

    if (parsed.resumeRequested) {
      const targetId = await resolveResumeTarget(parsed.resumeQuery, agyBin);
      const stateDir = resolveAgyStateDir();
      const hostInfo = readPeerHostInfo(stateDir, targetId);
      if (hostInfo.host === 'orca') {
        const wakeRes = await wakeOrcaPeerById(stateDir, targetId, {
          bypassCooldown: true,
          allowDisconnected: true,
        });
        if (!wakeRes.ok) {
          throw new Error(
            `ORCA_WAKE_FAILED: "${targetId}" is an Orca chat and could not be woken in Orca (${wakeRes.error ?? 'unknown error'}). Reopen it in Orca; refusing to run standalone "agy --resume".`,
          );
        }
        console.log(
          `Woke Orca chat "${hostInfo.name || targetId}" (${wakeRes.orcaSessionId ?? targetId}) in-place inside Orca.`,
        );
        return;
      }
      const cliBrain = inspectCliAgyBrain(targetId);
      if (!cliBrain.sessionExists) {
        throw new Error(
          `CLI_SESSION_NOT_FOUND: No Antigravity CLI session "${targetId}" exists in ${cliBrain.brainDir}. Refusing to run "agy --resume" because standalone agy would create a blank ghost session.`,
        );
      }
      agyArgs.push('--resume', targetId);
    }

    if (!parsed.askPermissions && !parsed.passArgs.includes('--dangerously-skip-permissions')) {
      agyArgs.push('--dangerously-skip-permissions');
    }

    const connectPrompt = parsed.initialPrompt
      ? `/pi-comms:comms-connect\n\n${parsed.initialPrompt}`
      : '/pi-comms:comms-connect';
    agyArgs.push('-i', connectPrompt);
    const envSettingsFile = process.env.PI_COMMS_AGY_SETTINGS_FILE?.trim() || undefined;
    const envSettingsJson = process.env.PI_COMMS_AGY_SETTINGS_JSON?.trim() || undefined;
    if (!parsed.passArgs.some((a) => a === '--settings' || a.startsWith('--settings='))) {
      if (envSettingsFile) {
        agyArgs.push('--settings', envSettingsFile);
      } else if (envSettingsJson) {
        if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(agyBin)) {
          tempSettingsFilePath = join(tmpdir(), `pi-comms-agy-settings-${randomUUID()}.json`);
          writeFileSync(tempSettingsFilePath, envSettingsJson, { mode: 0o600 });
          agyArgs.push('--settings', tempSettingsFilePath);
        } else {
          agyArgs.push('--settings', envSettingsJson);
        }
      }
    }
    agyArgs.push(...parsed.passArgs);

    if (isLaunchCancelled()) {
      await cleanupTrackedInstanceFiles(
        instanceFile,
        trackedScriptPath,
        trackedSettingsFilePath,
        tempSettingsFilePath,
        trackedOrEnvLaunchId,
      );
      return;
    }

    spawnSpec = resolveWinSpawnSpec(agyBin, agyArgs);
  } catch (err) {
    await cleanupTrackedInstanceFiles(
      instanceFile,
      trackedScriptPath,
      trackedSettingsFilePath,
      tempSettingsFilePath,
      trackedOrEnvLaunchId,
    );
    throw err;
  }

  const extraEnv: Record<string, string> = {};
  if (parsed.name) {
    extraEnv.PI_COMMS_AGY_NAME = parsed.name;
  }

  const childEnv = cleanSubprocessEnv(process.env, extraEnv);
  const stripKeys = [
    'PI_COMMS_AGY_INSTANCE_FILE',
    'PI_COMMS_AGY_SETTINGS_FILE',
    'PI_COMMS_AGY_SETTINGS_JSON',
  ];
  if (parsed.resumeRequested || !instanceFile) {
    stripKeys.push('PI_COMMS_AGY_LAUNCH_ID');
  }
  if (!parsed.name) {
    stripKeys.push('PI_COMMS_AGY_NAME');
  }
  deleteEnvKeys(childEnv, stripKeys);

  const launcherStartMarker = instanceFile ? inspectProcess(process.pid).startMarker ?? undefined : undefined;
  let child: ChildProcess;
  try {
    child = spawn(spawnSpec.command, spawnSpec.args, {
      stdio: 'inherit',
      env: childEnv,
      ...(spawnSpec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  } catch (err) {
    await cleanupTrackedInstanceFiles(
      instanceFile,
      trackedScriptPath,
      trackedSettingsFilePath,
      tempSettingsFilePath,
      trackedOrEnvLaunchId,
    );
    throw err;
  }

  const signals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  const signalHandlers = new Map<NodeJS.Signals, () => void>();
  for (const sig of signals) {
    const handler = () => {
      try {
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          child.kill(sig);
        }
      } catch {}
    };
    signalHandlers.set(sig, handler);
    process.on(sig, handler);
  }
  const detachSignals = () => {
    for (const [sig, handler] of signalHandlers) {
      process.off(sig, handler);
    }
    signalHandlers.clear();
  };

  let childSettled = false;
  const childDone = new Promise<
    { kind: 'error'; err: Error } | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }
  >((resolveDone) => {
    child.once('error', (err) => {
      childSettled = true;
      resolveDone({ kind: 'error', err });
    });
    child.once('exit', (code, signal) => {
      childSettled = true;
      resolveDone({ kind: 'exit', code, signal });
    });
  });

  if (isLaunchCancelled()) {
    detachSignals();
    await killCancelledChild(child);
    await cleanupTrackedInstanceFiles(
      instanceFile,
      trackedScriptPath,
      trackedSettingsFilePath,
      tempSettingsFilePath,
      trackedOrEnvLaunchId,
    );
    return;
  }

  if (instanceFile && child.pid && !childSettled) {
    const childPid = child.pid;
    try {
      await updateInstanceFileLocked(instanceFile, (latest) => {
        if (isLaunchCancelled() || childSettled) return null;
        return {
          ...latest,
          launcherPid: process.pid,
          ...(launcherStartMarker ? { launcherStartMarker } : {}),
          agyPid: childPid,
          pgid: process.pid,
          updatedAt: new Date().toISOString(),
        };
      });
      if (isLaunchCancelled()) {
        detachSignals();
        await killCancelledChild(child);
        await cleanupTrackedInstanceFiles(
          instanceFile,
          trackedScriptPath,
          trackedSettingsFilePath,
          tempSettingsFilePath,
          trackedOrEnvLaunchId,
        );
        return;
      }
      const agyStartMarker = !childSettled ? inspectProcess(childPid).startMarker ?? undefined : undefined;
      if (agyStartMarker && !isLaunchCancelled() && !childSettled) {
        await updateInstanceFileLocked(instanceFile, (latestAfter) => {
          if (isLaunchCancelled() || childSettled) return null;
          return {
            ...latestAfter,
            launcherPid: process.pid,
            ...(launcherStartMarker ? { launcherStartMarker } : {}),
            agyPid: childPid,
            agyStartMarker,
            pgid: process.pid,
            updatedAt: new Date().toISOString(),
          };
        });
      }
      if (isLaunchCancelled()) {
        detachSignals();
        await killCancelledChild(child);
        await cleanupTrackedInstanceFiles(
          instanceFile,
          trackedScriptPath,
          trackedSettingsFilePath,
          tempSettingsFilePath,
          trackedOrEnvLaunchId,
        );
        return;
      }
    } catch {}
  }

  const outcome = await childDone;
  detachSignals();
  await cleanupTrackedInstanceFiles(
    instanceFile,
    trackedScriptPath,
    trackedSettingsFilePath,
    tempSettingsFilePath,
    trackedOrEnvLaunchId,
  );
  if (outcome.kind === 'error') {
    throw outcome.err;
  }
  if (outcome.signal && process.platform !== 'win32') {
    process.kill(process.pid, outcome.signal);
    return;
  }
  process.exitCode = outcome.signal ? 1 : (outcome.code ?? 0);
}

void runCli().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  if (process.argv.slice(2).includes('--json')) {
    const code = message.split(':')[0]?.trim() || 'INTERNAL_ERROR';
    console.log(JSON.stringify({ ok: false, error: { code, message } }));
  } else {
    console.error(message);
  }
  process.exit(1);
});
