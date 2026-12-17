import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PairApprovalStore, pairKey } from '../../src/transport/broker/pair-approvals.ts';

const tempRoot = (t: { after: (fn: () => void) => void }, name: string) => {
  const root = mkdtempSync(join(tmpdir(), name));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

test('v0.7 lookup table: one unordered A-B approval survives restart; deliberate revoke writes durable 0 until explicit re-approve', t => {
  const root = tempRoot(t, 'pair-store-');
  const a = randomUUID(), b = randomUUID(), fork = randomUUID();
  const pairs = new PairApprovalStore(root);
  assert.equal(pairKey(undefined, a, b), pairKey(undefined, b, a));
  assert.equal(pairs.state(undefined, a, b).mode, 'none');
  pairs.decide(undefined, a, b, 'remembered', 'Review');
  assert.equal(pairs.state(undefined, b, a).mode, 'remembered');
  assert.equal(new PairApprovalStore(root).state(undefined, b, a).mode, 'remembered');
  assert.equal(pairs.state(undefined, a, fork).mode, 'none', 'a fork inherits nothing');
  assert.equal(pairs.state('different-scope', b, a).mode, 'none');

  // Deliberate revocation persists as state: 0 and blocks automatic grants.
  pairs.decide(undefined, b, a, 'none', '');
  const reloaded = new PairApprovalStore(root);
  assert.equal(reloaded.state(undefined, a, b).mode, 'none', 'ending is durable from either side');
  assert.equal(reloaded.state(undefined, a, b).revoked, true, 'revocation is recorded as durable 0');
  reloaded.decide(undefined, a, b, 'remembered', 'Auto attempt', { explicit: false });
  assert.equal(reloaded.state(undefined, a, b).mode, 'none', 'automatic grants cannot overwrite a deliberate revocation');

  // Explicit human approval flips 0 -> 1.
  reloaded.decide(undefined, a, b, 'remembered', 'Approved again', { explicit: true });
  assert.equal(new PairApprovalStore(root).state(undefined, b, a).mode, 'remembered', 'explicit approval clears 0');
});

test('v0.7 lookup table: all grants are permanent on disk (no session expiry, no silent downgrade, offline writes work)', t => {
  const root = tempRoot(t, 'pair-durable-');
  const a = randomUUID(), b = randomUUID();
  const pairs = new PairApprovalStore(root);
  // Legacy 'session' wire mode is stored durably as 1 and survives restarts/reloads.
  pairs.decide(undefined, a, b, 'session', 'Review');
  assert.equal(new PairApprovalStore(root).state(undefined, a, b).mode, 'remembered');
  assert.equal(pairs.state(undefined, a, b).mode, 'remembered');

  // Re-approving with legacy 'session' never downgrades or deletes a remembered grant.
  pairs.decide(undefined, b, a, 'session', 'Still permanent');
  assert.equal(new PairApprovalStore(root).state(undefined, a, b).mode, 'remembered');
});

test('v0.7 lookup table: defaultAllow local trust, bulk decideMany (star + mesh), and carryOver preserve 0 revocations', t => {
  const root = tempRoot(t, 'pair-v3-');
  const main = randomUUID(), newMain = randomUUID(), alice = randomUUID(), bob = randomUUID(), carol = randomUUID();
  const pairs = new PairApprovalStore(root);

  // Bulk star approve works offline without peer runtimes.
  pairs.decideMany(undefined, main, [alice, bob], 'remembered', 'Crew', { explicit: true, mesh: false });
  assert.equal(pairs.state(undefined, main, alice).mode, 'remembered');
  assert.equal(pairs.state(undefined, main, bob).mode, 'remembered');
  assert.equal(pairs.state(undefined, alice, bob).mode, 'none', 'star mode does not link siblings');

  // Revoke alice <-> bob, then bulk --mesh must NOT overwrite the deliberate 0.
  pairs.decide(undefined, alice, bob, 'none', '');
  pairs.decideMany(undefined, main, [alice, bob, carol], 'remembered', 'Crew mesh', { explicit: true, mesh: true });
  assert.equal(pairs.state(undefined, main, carol).mode, 'remembered');
  assert.equal(pairs.state(undefined, alice, carol).mode, 'remembered');
  assert.equal(pairs.state(undefined, bob, carol).mode, 'remembered');
  assert.equal(pairs.state(undefined, alice, bob).mode, 'none', 'incidental mesh edge never overwrites deliberate 0');

  // Spawn anchor mesh: only links incident edges to newChild.
  const dave = randomUUID();
  pairs.decideMany(undefined, main, [alice, bob, dave], 'remembered', 'Spawned', {
    explicit: false,
    mesh: true,
    meshAnchorId: dave,
  });
  assert.equal(pairs.state(undefined, main, dave).mode, 'remembered');
  assert.equal(pairs.state(undefined, alice, dave).mode, 'remembered');
  assert.equal(pairs.state(undefined, bob, dave).mode, 'remembered');

  // Carry over copies both 1 approvals and 0 revocations to newMain.
  pairs.decide(undefined, main, carol, 'none', '');
  const carried = pairs.carryOver(undefined, main, newMain);
  assert.ok(carried.copied >= 3);
  assert.equal(pairs.state(undefined, newMain, alice).mode, 'remembered');
  assert.equal(pairs.state(undefined, newMain, carol).mode, 'none');
  assert.equal(pairs.state(undefined, newMain, carol).revoked, true);

  // Local trust (defaultAllow = true) allows undecided pairs while 0 revocations still hard-block.
  pairs.setDefaultAllow(true);
  const reloaded = new PairApprovalStore(root);
  assert.equal(reloaded.defaultAllow, true);
  assert.equal(reloaded.state(undefined, newMain, randomUUID()).mode, 'remembered');
  assert.equal(reloaded.state(undefined, newMain, carol).mode, 'none', '0 beats defaultAllow');
  assert.equal(reloaded.state(undefined, alice, bob).mode, 'none', '0 beats defaultAllow');

  // Toggling defaultAllow back to false reverts undecided pairs while preserving explicit 1s.
  reloaded.setDefaultAllow(false);
  assert.equal(reloaded.state(undefined, newMain, randomUUID()).mode, 'none');
  assert.equal(reloaded.state(undefined, newMain, alice).mode, 'remembered');
});

test('F11: an unreadable file is kept aside and grants nothing; other approvals keep working', t => {
  const root = tempRoot(t, 'pair-torn-');
  const a = randomUUID(), b = randomUUID(), c = randomUUID();
  new PairApprovalStore(root).decide(undefined, a, b, 'remembered', 'Older grant');
  const file = join(root, 'pair-approvals.json');
  writeFileSync(file, readFileSync(file, 'utf8').slice(0, 31)); // Torn write.
  const recovered = new PairApprovalStore(root);
  assert.match(recovered.recovered ?? '', /moved to .*unreadable/);
  assert.equal(recovered.state(undefined, a, b).mode, 'none');
  assert.ok(readdirSync(root).some(name => name.startsWith('pair-approvals.json.unreadable-')), 'evidence is preserved');
  recovered.decide(undefined, a, c, 'remembered', 'New grant');
  assert.equal(new PairApprovalStore(root).state(undefined, c, a).mode, 'remembered');
});

test('F11: a failed save rejects only that decision and keeps earlier state', { skip: process.getuid?.() === 0 || process.platform === 'win32' }, t => {
  const root = tempRoot(t, 'pair-fail-');
  const a = randomUUID(), b = randomUUID(), c = randomUUID();
  const pairs = new PairApprovalStore(root);
  pairs.decide(undefined, a, b, 'remembered', 'Saved');
  chmodSync(root, 0o500);
  assert.throws(() => pairs.decide(undefined, a, c, 'remembered', 'Cannot save'));
  assert.equal(pairs.state(undefined, a, c).mode, 'none');
  assert.equal(pairs.state(undefined, a, b).mode, 'remembered', 'earlier approval unaffected');
  chmodSync(root, 0o700);
  pairs.decide(undefined, a, c, 'remembered', 'Saved after repair');
  assert.equal(new PairApprovalStore(root).state(undefined, a, c).mode, 'remembered');
});
