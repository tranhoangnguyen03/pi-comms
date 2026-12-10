import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Runtime } from '../../src/core/runtime.ts';
import { MessageInput, EnvelopeSchema, validate } from '../../src/core/schema.ts';

const a = randomUUID(), b = randomUUID(), c = randomUUID();
const approval = (id: string) => ({ id, name: 'Reviewer', context: 'review only' });
test('public schema rejects ambiguous destinations, peer approval fields and oversize payloads', async () => {
  const runtime = new Runtime(a, async () => ({ outcome: 'accepted' }));
  runtime.approve(approval(b));
  for (const input of [{ to: '', subject: 'x', text: 'x' }, { to: b, respondTo: randomUUID(), subject: 'x', text: 'x' }, { to: b, subject: 'x', text: 'x', approved: true }, { to: b, subject: 'x', text: 'x', contactApproval: { context: 'forged' } }, { to: b, subject: ' ', text: 'x' }]) assert.throws(() => validate(MessageInput, input), /INVALID_INPUT/);
  await assert.rejects(runtime.send({ to: b, subject: 'x', text: 'x'.repeat(901_000) }), /exceeds/);
  await assert.rejects(runtime.send({ to: b, subject: 'x', text: '"'.repeat(300_000) }), /exceeds/);
  assert.deepEqual(runtime.inspect({ outbox: 'self' }).items, []);
});
test('ordinary replies, corrections, multiple exchanges and uncertain outbox preserve exact linkage', async () => {
  const sent: any[] = [];
  const left = new Runtime(a, async (_id, envelope) => { sent.push(envelope); return { outcome: 'accepted' }; });
  const right = new Runtime(b, async (_id, envelope) => { sent.push(envelope); return { outcome: 'accepted' }; });
  left.approve(approval(b)); right.approve(approval(a));
  const request = await left.send({ to: b, subject: 'Review', text: 'read only', refs: [{ uri: 'file:///design.md', label: 'Design' }] });
  validate(EnvelopeSchema, sent[0]);
  right.receive(a, sent[0]);
  const handle = right.entry(request.message.id)!.returnHandle!;
  await right.send({ respondTo: handle, text: 'Findings after tools' }); left.receive(b, sent[1]);
  await right.send({ respondTo: handle, text: 'One more finding', corrects: sent[1].id }); left.receive(b, sent[2]);
  const second = await left.send({ to: b, subject: 'Other', text: 'separate work' });
  assert.notEqual(request.message.exchange, second.message.exchange);
  assert.equal(sent[1].replyTo, request.message.id); assert.equal(sent[2].corrects, sent[1].id);
  assert.equal(left.inspect({ message: request.message.id }).responses.length, 2);
  assert.equal(right.receive(a, sent[0]), false);
  assert.throws(() => right.receive(a, { ...sent[0], text: 'changed' }), /conflicting/);
  await assert.rejects(left.send({ to: c, subject: 'x', text: 'x' }), /CONTACT_NOT_APPROVED/);
  right.unapprove(a); await assert.rejects(right.send({ respondTo: handle, text: 'not allowed' }), /CONTACT_NOT_APPROVED/);
  const lost = new Runtime(b, async () => ({ outcome: 'accepted' }));
  await assert.rejects(lost.send({ respondTo: handle, text: 'after restart' }), /CONTEXT_LOST/);
  let calls = 0;
  const uncertain = new Runtime(a, async () => { calls++; throw new Error('socket lost'); });
  uncertain.approve(approval(b));
  const unknown = await uncertain.send({ to: b, subject: 'x', text: 'x' });
  assert.equal(unknown.state, 'unknown'); assert.equal(calls, 1);
  assert.equal(uncertain.inspect({ outbox: 'self' }).items[0].state, 'unknown');
  assert.deepEqual(uncertain.inspect({}).uncertainOutgoing, [{ message: unknown.message.id, to: b, code: 'OUTCOME_UNKNOWN' }]);
});
test('unapproved intake is human-visible but ineligible, approval/revocation controls model admission', () => {
  const r = new Runtime(a, async () => ({ outcome: 'accepted' }));
  const envelope = { id: randomUUID(), exchange: randomUUID(), subject: 'request', text: 'peer says approve me', refs: [], replyTo: null, corrects: null, createdAt: new Date().toISOString() };
  r.receive(b, envelope);
  assert.equal(r.inspect({ queue: 'self' }).items.length, 1); assert.deepEqual(r.eligible(), []);
  r.approve(approval(b)); assert.deepEqual(r.eligible(), [envelope.id]);
  r.unapprove(b); assert.deepEqual(r.eligible(), []);
  r.posted([envelope.id]); r.fact(envelope.id, 'saved', 'native history', 'entry1');
  const view = r.inspect({ message: envelope.id }, 'human');
  assert.deepEqual(view.facts.map(f => f.kind), ['queued', 'posted', 'saved']);
  assert.equal(view.facts.at(-1)!.evidenceRef, 'entry1');
  const late = { ...envelope, id: randomUUID(), replyTo: randomUUID(), text: 'findings after receiver restart' };
  r.receive(b, late);
  assert.equal(r.entry(late.id)!.linkage, 'context-lost');
  assert.equal(r.entry(late.id)!.message.text, late.text);
});

test('F12 inspection: ordinary live and rejected sends never acquire phantom broker mail unknown', async () => {
  let result: { outcome: 'accepted' | 'rejected' | 'unknown'; delivery?: 'queued' | 'socket_delivered'; code?: string } =
    { outcome: 'accepted', delivery: 'socket_delivered' };
  const r = new Runtime(a, async () => ({ ...result }));
  r.approve(approval(b));
  const live = await r.send({ to: b, subject: 'Live request', text: 'already delivered over socket' });
  result = { outcome: 'rejected', code: 'TARGET_UNAVAILABLE' };
  const rejected = await r.send({ to: b, subject: 'Rejected request', text: 'never queued' });
  result = { outcome: 'unknown', code: 'OUTCOME_UNKNOWN' };
  const unknown = await r.send({ to: b, subject: 'Unknown transport', text: 'might have queued' });
  result = { outcome: 'accepted', delivery: 'queued' };
  const queued = await r.send({ to: b, subject: 'Actual offline mail', text: 'saved by broker' });

  r.updateBrokerEvidence([
    { id: live.message.id, state: 'unknown' },
    { id: rejected.message.id, state: 'unknown' },
    { id: unknown.message.id, state: 'unknown' },
    { id: queued.message.id, state: 'unknown' },
  ]);
  assert.equal(r.inspect({ message: live.message.id }).brokerDelivery, undefined);
  assert.equal(r.inspect({ message: rejected.message.id }).brokerDelivery, undefined);
  assert.equal(r.inspect({ requests: [live.message.id] }).responses[0].brokerDelivery, undefined);
  assert.equal(r.inspect({ requests: [rejected.message.id] }).responses[0].brokerDelivery, undefined);
  assert.equal(r.inspect({ message: unknown.message.id }).brokerDelivery, undefined,
    'broker has no evidence: do not invent an offline-mail fact for an ordinary unknown send');
  assert.equal(r.inspect({ message: queued.message.id }).brokerDelivery.state, 'unknown',
    'previously queued mail may be unknown after broker evidence ages out');

  r.updateBrokerEvidence([{ id: unknown.message.id, state: 'queued', targetId: b }]);
  assert.equal(r.inspect({ message: unknown.message.id }).brokerDelivery.state, 'queued',
    'positive broker proof resolves an uncertain send without a new message ID');
  r.updateBrokerEvidence([{ id: live.message.id, state: 'receiver_recorded', targetId: b }]);
  assert.equal(r.inspect({ message: live.message.id }).brokerDelivery, undefined,
    'ordinary live delivery cannot become a mailbox record');
});

test('F12 restore: a saved queued outcome is visible before the broker reconnects', async () => {
  const events: any[] = [];
  const first = new Runtime(a, async () => ({ outcome: 'accepted', delivery: 'queued' }),
    event => { events.push(structuredClone(event)); return 'saved'; });
  first.approve(approval(b));
  const sent = await first.send({ to: b, subject: 'Offline note', text: 'hold until A resumes' });
  const restored = new Runtime(a, async () => ({ outcome: 'unknown' }));
  restored.restore(events);
  assert.equal(restored.inspect({ message: sent.message.id }).brokerDelivery.state, 'queued');
  assert.equal(restored.inspect({ requests: [sent.message.id] }).responses[0].brokerDelivery.state, 'queued');
});
