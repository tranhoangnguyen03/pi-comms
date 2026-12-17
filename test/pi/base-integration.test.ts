import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai';
import { KeybindingsManager, TUI_KEYBINDINGS } from '@earendil-works/pi-tui';
import { createAgentSessionRuntime, createAgentSessionServices, createAgentSessionFromServices, createReadTool, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { spawn, type ChildProcess } from 'node:child_process';
import { Type } from 'typebox';
import { createMessageReader, writeMessage } from '../../src/transport/broker/framing.ts';
import { getBrokerSocketPath } from '../../src/transport/broker/paths.ts';
const extensionPath = process.env.PI_COMMS_TEST_EXTENSION ?? fileURLToPath(new URL('../../dist/extension.js', import.meta.url));

const root = mkdtempSync(join(tmpdir(), 'pc-base-native-'));
// Set before dynamic broker imports; the bundled extension resolves paths at startup.
process.env.PI_CODING_AGENT_DIR = root;
const { IntercomClient } = await import('../../src/transport/broker/client.ts');
after(async () => {
  try { process.kill(Number(readFileSync(join(root, 'comms', 'broker.pid'), 'utf8')), 'SIGTERM'); } catch {}
  await new Promise(r => setTimeout(r, 100)); rmSync(root, { recursive: true, force: true });
});
const waitFor = async (predicate: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 8000;
  while (!await predicate()) { if (Date.now() > deadline) throw new Error('Native fixture timed out'); await new Promise(r => setTimeout(r, 10)); }
};
const text = (messages: any[]) => messages.map(m => typeof m.content === 'string' ? m.content : m.content?.map((b: any) => b.text ?? '').join('')).join('\n');
async function participant(label: string, interactive = true, extraTools: any[] = [], additionalExtensions: string[] = []) {
  const dir = join(root, label); mkdirSync(dir);
  const faux = fauxProvider({ provider: `comms-base-${label}` });
  const models = await ModelRuntime.create({ authPath: join(root, `${label}-auth.json`), modelsPath: null, refreshOnCreate: false }); models.registerNativeProvider(faux.provider);
  const observed: any[][] = []; const notifications: string[] = []; const inspectedByHuman: string[] = []; const events: any[] = []; const widgetUpdates: unknown[] = []; const selections: { title: string; choices: string[] }[] = [];
  const dialogs: { title: string; message: string }[] = [];
  let draft = ''; let confirm: boolean | ((opts?: { signal?: AbortSignal }) => Promise<boolean>) = false; let hold = false; let rememberNext = false;
  let selectGrant: ((title: string, choices: string[]) => string | undefined) | undefined;
  const releases: (() => void)[] = [];
  faux.setResponses(Array.from({ length: 100 }, () => async context => {
    observed.push(structuredClone(context.messages));
    if (hold) await new Promise<void>(resolve => releases.push(resolve));
    return fauxAssistantMessage('fixture response');
  }));
  const manager = SessionManager.create(dir, join(root, 'sessions'));
  const factory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }: any) => {
    const services = await createAgentSessionServices({ cwd, agentDir, modelRuntime: models, settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }), resourceLoaderOptions: { noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, additionalExtensionPaths: [extensionPath, ...additionalExtensions] } });
    const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: faux.getModel(), noTools: 'builtin', customTools: [createReadTool(cwd), ...extraTools] });
    return { ...created, services, diagnostics: [] };
  };
  const runtime = await createAgentSessionRuntime(factory, { cwd: dir, agentDir: root, sessionManager: manager });
  const bind = async (session: any) => session.bindExtensions(interactive ? { mode: 'tui', uiContext: { ...session.extensionRunner.getUIContext(), getEditorText: () => draft, notify: (message: string) => notifications.push(message), setWidget: (_key: string, content: unknown) => { widgetUpdates.push(content); }, confirm: async (title: string, message: string, opts?: { signal?: AbortSignal }) => { dialogs.push({ title, message }); return typeof confirm === 'function' ? confirm(opts) : confirm; }, input: async () => 'Base integration review', select: async (title: string, choices: string[], opts?: { signal?: AbortSignal }) => {
      if (choices.includes('Allow & remember')) {
        if (choices.includes('Cancel') && selectGrant) {
          selections.push({ title, choices }); return selectGrant(title, choices);
        }
        const [promptTitle, ...parts] = title.split('\n\n');
        dialogs.push({ title: promptTitle, message: parts.join('\n\n') });
        const allowed = typeof confirm === 'function' ? await confirm(opts) : confirm;
        return allowed ? choices[0] : choices[choices.length - 1];
      }
      selections.push({ title, choices }); return selectGrant ? selectGrant(title, choices) : choices[0];
    }, editor: async () => { assert.fail('Human inspection must not open an editable document'); }, custom: async (factory: any) => {
      let closed = false;
      const keys = new KeybindingsManager({ ...TUI_KEYBINDINGS, 'app.tools.expand': { defaultKeys: 'ctrl+o', description: 'Expand details' } });
      const view = await factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_key: string, value: string) => value }, keys, () => { closed = true; });
      const summary = view.render(100).join('\n');
      view.handleInput('d'); view.render(100); view.handleInput('\x1b[F');
      inspectedByHuman.push(`${summary}\n${view.render(100).join('\n')}`);
      view.handleInput('q'); view.dispose(); assert.equal(closed, true);
    } } } : { mode: 'print' });
  await bind(runtime.session); runtime.setRebindSession(bind);
  runtime.session.subscribe(event => events.push(event));
  const tool = async (name: string, input: unknown, signal?: AbortSignal) => {
    const session = runtime.session; const runner = session.extensionRunner!;
    const definition = runner.getToolDefinition(name)!;
    return definition.execute(randomUUID(), input, signal, undefined, runner.createToolContext(randomUUID(), signal));
  };
  return { runtime, models, observed, notifications, inspectedByHuman, dialogs, events, widgetUpdates, selections, tool, manager, dir,
    responses: (responses: any[]) => faux.setResponses(responses.map(response => async (context: any) => { observed.push(structuredClone(context.messages)); return typeof response === 'function' ? response(context) : response; })),
    id: () => runtime.session.sessionId,
    command: (args: string) => runtime.session.prompt(`/comms ${args}`),
    draft: (value: string) => { draft = value; }, confirm: (value: typeof confirm) => { confirm = value; }, remember: (value: boolean) => { rememberNext = value; }, selectGrant: (next: (title: string, choices: string[]) => string | undefined) => { selectGrant = next; }, hold: (value: boolean) => { hold = value; },
    release: () => { releases.shift()?.(); },
    close: async () => { hold = false; releases.splice(0).forEach(r => r()); await runtime.session.abort(); await runtime.dispose(); },
  };
}
test('organizing extension uses shared API for approved sends and request-linked inspection', async () => {
  // A small organizing package stands in for a consultant/team launcher. It
  // uses Pi's documented inter-extension bus, not private pi-comms runtime.
  const probePath = join(root, 'organizer-demo.mjs');
  const resultFile = join(root, 'organizer-demo-result.json');
  writeFileSync(probePath, `
import { writeFileSync } from 'node:fs';
export default function (pi) {
  pi.registerCommand('organizer-demo', {
    description: 'Local organizer integration fixture',
    handler: async (args) => {
      const request = JSON.parse(args);
      let service;
      pi.events.emit('pi-comms:organizer-api:v1', { version: 1, accept: (api) => { service = api; } });
      // Test-only handle; verify that a previously captured capability cannot
      // operate in a different Pi session after native session replacement.
      globalThis.__m3aCapturedService = service;
      const result = !service ? { ok: false, error: { code: 'NO_SERVICE' } } :
        request.operation === 'peers' ? await service.peers(request.input) :
        request.operation === 'send' ? await service.send(request.input) :
        request.operation === 'inspect' ? await service.inspect(request.input) :
        { ok: false, error: { code: 'INVALID_OPERATION' } };
      writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify({
        service: service ? { version: service.version, sessionId: service.sessionId } : null, result,
      }));
    }
  });
}
`);
  const lead = await participant('organizer-lead', true, [], [probePath]);
  const reviewer = await participant('organizer-reviewer');
  const invoke = async (operation: string, input: unknown) => {
    await lead.runtime.session.prompt(`/organizer-demo ${JSON.stringify({ operation, input })}`);
    return JSON.parse(readFileSync(resultFile, 'utf8'));
  };
  try {
    lead.confirm(true);
    const initial = await invoke('peers', { view: 'all' });
    assert.equal(initial.service.version, 1);
    assert.equal(initial.service.sessionId, lead.id());
    const before = initial.result.data.items.find((item: any) => item.id === reviewer.id());
    assert.equal(before.approved, false);

    const sent = await invoke('send', {
      to: reviewer.id(), subject: 'Consultant review', text: 'Review exactly this issue.',
      workRef: 'AUTH-42', recipientLabel: 'Engineering reviewer',
    });
    assert.equal(sent.result.ok, true);
    assert.equal(sent.result.data.message.workRef, 'AUTH-42');
    assert.equal(lead.dialogs.length, 1, 'organizer must use the same first-contact owner UI');
    await waitFor(() => reviewer.observed.some(messages => text(messages).includes('Review exactly this issue.')));
    const onReviewer = data(await reviewer.tool('comms_inspect', { message: sent.result.data.message.id })).data;
    assert.equal(onReviewer.message.recipientLabel, 'Engineering reviewer');

    const reply = data(await reviewer.tool('comms_message', {
      respondTo: onReviewer.returnHandle,
      text: 'Found an unsafe retry; a patch is needed.',
      report: { request: sent.result.data.message.id, state: 'complete' },
      structured: { finding_count: 1 },
    }));
    assert.equal(reply.ok, true);
    await waitFor(async () => {
      const inspection = data(await lead.tool('comms_inspect', { requests: [sent.result.data.message.id] })).data.responses[0];
      return inspection.reportCount === 1;
    });
    const inspected = await invoke('inspect', { requests: [sent.result.data.message.id] });
    assert.equal(inspected.result.ok, true);
    assert.equal(inspected.result.data.responses[0].latestReport.message.id, reply.data.message.id);
    assert.equal(inspected.result.data.responses[0].currentReport.message.report.state, 'complete');
    assert.equal(lead.dialogs.length, 1, 'same pair needs no new grant for inspection');

    lead.confirm(false);
    const second = await invoke('send', { to: reviewer.id(), subject: 'A second review',
      text: 'Another request from the same organizer.' });
    assert.equal(second.result.ok, true);
    assert.equal(lead.dialogs.length, 1, 'the integration uses existing bidirectional pair approval');
    const ordinary = data(await lead.tool('comms_message', { to: reviewer.id(), subject: 'Native send',
      text: 'A native tool send shares the same approval.' }));
    assert.equal(ordinary.ok, true);
    assert.equal(lead.dialogs.length, 1);
    const peers = await invoke('peers', { view: 'known' });
    assert.equal(peers.result.data.items.find((p: any) => p.id === reviewer.id()).approved, true);

    // The organizer and direct tool must use one inspection implementation.
    for (const input of [
      { requests: [sent.result.data.message.id] },
      { workRef: 'AUTH-42' },
      { peer: reviewer.id() },
      { queue: 'self' },
    ]) {
      const byOrganizer = (await invoke('inspect', input)).result;
      const byTool = data(await lead.tool('comms_inspect', input));
      assert.deepEqual(byOrganizer.data, byTool.data,
        'organizer inspection must match direct comms_inspect records and local transport state');
    }
    const invalid = { queue: 'self', requests: [sent.result.data.message.id] };
    const byOrganizer = (await invoke('inspect', invalid)).result;
    const byTool = data(await lead.tool('comms_inspect', invalid));
    assert.equal(byOrganizer.error.code, byTool.error.code, 'invalid selector errors must agree');

    const previous = (globalThis as any).__m3aCapturedService;
    assert.ok(previous && previous.sessionId === lead.id());
    await lead.runtime.newSession();
    assert.notEqual(lead.id(), previous.sessionId, 'a new session has a different identity');
    for (const result of [
      await previous.peers({ view: 'all' }),
      await previous.inspect({}),
      await previous.send({ to: reviewer.id(), subject: 'Stale handle', text: 'Must never send' }),
    ]) {
      assert.equal(result.ok, false);
      assert.equal(result.error?.code, 'CONTEXT_LOST',
        'stale handles use the same structured error contract as all public tool results');
    }
    assert.equal(data(await lead.tool('comms_inspect', { outbox: 'self' })).data.items.length, 0,
      'a stale organizer cannot send through the replacement session');
  } finally {
    delete (globalThis as any).__m3aCapturedService;
    await reviewer.close(); await lead.close();
  }
});

test('native explicit handover links old and new exchanges without carrying consent or history', async () => {
  const lead = await participant('handover-lead'), former = await participant('handover-former'),
    successor = await participant('handover-successor');
  try {
    lead.confirm(true);
    const original = data(await lead.tool('comms_message', {
      to: former.id(), subject: 'Risk review', text: 'Review unsafe write retries.',
      workRef: 'AUTH-42', recipientLabel: 'Initial reviewer',
    }));
    assert.equal(original.ok, true);
    assert.equal(lead.dialogs.length, 1);
    await waitFor(async () => data(await former.tool('comms_inspect', { message: original.data.message.id })).ok);
    const previous = data(await former.tool('comms_inspect', { message: original.data.message.id })).data;
    const finding = data(await former.tool('comms_message', {
      respondTo: previous.returnHandle, text: 'Old sensitive evidence held only by first reviewer.',
      report: { request: original.data.message.id, state: 'blocked' },
    }));
    assert.equal(finding.ok, true);
    await waitFor(async () => {
      const response = data(await lead.tool('comms_inspect', { requests: [original.data.message.id] })).data.responses[0];
      return response.reportCount === 1;
    });

    const oldExchange = original.data.message.exchange;
    const before = data(await lead.tool('comms_inspect', { exchange: oldExchange })).data;
    assert.deepEqual(before.handovers, []);
    const peers = data(await lead.tool('comms_peers', {})).data.items;
    assert.equal(peers.find((p: any) => p.id === successor.id()).approved, false,
      'former reviewer approval must not transfer to the successor');

    const brief = 'Goal: review AUTH-42. Finding: unsafe retry remains open. Next: confirm idempotency guard. Evidence: retry plan.';
    const sent = data(await lead.tool('comms_message', {
      to: successor.id(), subject: 'Authored handover brief', text: brief,
      handoverFrom: oldExchange, workRef: 'AUTH-42', recipientLabel: 'Replacement reviewer',
      refs: [{ label: 'Retry plan', uri: 'file:///retry-plan.md' }],
    }));
    assert.equal(sent.ok, true);
    assert.equal(lead.dialogs.length, 2, 'the successor requires a distinct explicit approval');
    assert.equal(sent.data.message.handoverFrom, oldExchange);
    assert.notEqual(sent.data.message.exchange, oldExchange);
    assert.equal(sent.data.message.to, successor.id());
    await waitFor(async () => data(await successor.tool('comms_inspect', { message: sent.data.message.id })).ok);
    const onSuccessor = data(await successor.tool('comms_inspect', { message: sent.data.message.id })).data;
    assert.equal(onSuccessor.message.text, brief);
    assert.equal(onSuccessor.message.handoverFrom, oldExchange);
    assert.equal(onSuccessor.message.replyTo, null);
    assert.equal(onSuccessor.message.refs[0].label, 'Retry plan');
    assert.equal(data(await successor.tool('comms_inspect', { message: original.data.message.id })).error.code, 'CONTEXT_LOST',
      'old exchange is not replicated into the successor session');

    await waitFor(() => successor.observed.some(messages => text(messages).includes('Authored handover brief')));
    assert.match(text(successor.observed.at(-1)!), /Handover from earlier exchange/);
    assert.doesNotMatch(text(successor.observed.at(-1)!), /Old sensitive evidence held only/);
    const native = successor.runtime.session.sessionManager.getEntries().find((entry: any) =>
      entry.type === 'custom_message' && (entry.details as any)?.ids?.includes(sent.data.message.id)) as any;
    assert.ok(native);
    assert.match(native.details.messages[0].handoverFrom, /^[0-9a-f-]{36}$/);
    assert.equal(native.details.messages[0].handoverFrom, oldExchange);
    assert.equal(lead.dialogs.length, 2);
    assert.equal(successor.dialogs.length, 0, 'receiver never needs redundant permission');
    assert.equal(data(await successor.tool('comms_peers', { view: 'known' })).data.items
      .some((p: any) => p.id === former.id()), false);

    const links = data(await lead.tool('comms_inspect', { exchange: oldExchange })).data;
    assert.equal(links.items.length, 2, 'old exchange stays intact');
    assert.deepEqual(links.handovers, [{
      toExchange: sent.data.message.exchange, toPeer: successor.id(), message: sent.data.message.id,
      state: 'accepted', code: null,
    }]);
    assert.equal(data(await former.tool('comms_inspect', { message: sent.data.message.id })).error.code, 'CONTEXT_LOST',
      'former reviewer receives no implicit replacement notification or copied record');

    const result = data(await successor.tool('comms_message', {
      respondTo: onSuccessor.returnHandle, text: 'New review: idempotency guard required.',
      report: { request: sent.data.message.id, state: 'complete' }, structured: { issues: 1 },
    }));
    assert.equal(result.ok, true);
    await waitFor(async () => data(await lead.tool('comms_inspect', {
      requests: [sent.data.message.id],
    })).data.responses[0].reportCount === 1);
    const after = data(await lead.tool('comms_inspect', { requests: [sent.data.message.id] })).data.responses[0];
    assert.equal(after.currentReport.message.report.state, 'complete');
    assert.equal(after.currentReport.message.exchange, sent.data.message.exchange);
    const old = data(await lead.tool('comms_inspect', { requests: [original.data.message.id] })).data.responses[0];
    assert.equal(old.currentReport.message.report.state, 'blocked');
  } finally { await successor.close(); await former.close(); await lead.close(); }
});

test('peer discovery reports live host activity separately from reachability', async () => {
  const coordinator = await participant('presence-coordinator'), reviewer = await participant('presence-reviewer');
  try {
    const current = async () => (data(await coordinator.tool('comms_peers', {})).data.items as any[]).find(p => p.id === reviewer.id());
    await waitFor(async () => (await current())?.activity === 'idle');
    const initial = await current();
    assert.equal(initial.presence, 'online'); assert.equal(initial.activityFreshness, 'recent');
    assert.match(initial.activityObservedAt, /^\d{4}-\d{2}-\d{2}T/);

    await new Promise(r => setTimeout(r, 15));
    reviewer.runtime.session.setSessionName('Renamed reviewer');
    await waitFor(async () => (await current())?.name === 'Renamed reviewer');
    const renamed = await current();
    assert.equal(renamed.activityObservedAt, initial.activityObservedAt, 'name-only presence must not refresh status timestamp');
    assert.ok(renamed.lastActivity >= initial.lastActivity, 'generic broker contact can still update');

    reviewer.hold(true);
    const running = reviewer.runtime.session.prompt('Review the current work without changing any files.');
    await waitFor(async () => (await current())?.activity === 'working');
    assert.equal((await current()).presence, 'online', 'busy does not mean disconnected');

    await waitFor(() => reviewer.observed.length > 0);
    reviewer.release(); reviewer.hold(false); await running;
    await waitFor(async () => (await current())?.activity === 'idle');
  } finally { reviewer.release(); await reviewer.close(); await coordinator.close(); }
});

test('native first-contact metadata groups an exchange and keeps labels descriptive', async () => {
  const lead = await participant('work-lead'), reviewer = await participant('work-reviewer');
  try {
    lead.confirm(true);
    const sent = data(await lead.tool('comms_message', {
      to: reviewer.id(), subject: 'Security review', text: 'Review safely and report findings.',
      workRef: 'AUTH-42', recipientLabel: 'Security reviewer',
    }));
    assert.equal(sent.ok, true);
    assert.equal(sent.data.message.workRef, 'AUTH-42');
    await waitFor(() => reviewer.observed.some(messages => text(messages).includes('Security reviewer')));
    assert.match(text(reviewer.observed.at(-1)!), /Recipient label \(sender-supplied, not authority\)/);
    const peers = data(await lead.tool('comms_peers', {})).data.items;
    const reviewerPeer = peers.find((p: any) => p.id === reviewer.id());
    assert.equal(reviewerPeer.peerLabels[0].label, 'Security reviewer');
    assert.equal(reviewerPeer.peerLabels[0].workRef, 'AUTH-42');
    assert.equal(reviewerPeer.peerLabels[0].source, 'sender-supplied');

    const onReviewer = data(await reviewer.tool('comms_inspect', { workRef: 'AUTH-42' })).data.items;
    assert.equal(onReviewer.length, 1);
    const seen = data(await reviewer.tool('comms_inspect', { message: sent.data.message.id })).data;
    const replied = data(await reviewer.tool('comms_message', {
      respondTo: seen.returnHandle, text: 'The retry could duplicate a write.',
    }));
    assert.equal(replied.ok, true);
    assert.equal(replied.data.message.workRef, 'AUTH-42');
    await waitFor(() => lead.observed.some(messages => text(messages).includes('duplicate a write')));
    const onLead = data(await lead.tool('comms_inspect', { workRef: 'AUTH-42' })).data.items;
    assert.equal(onLead.length, 1);
    assert.equal(onLead[0].recipientLabel, 'Security reviewer');
    assert.equal(onLead[0].labelSource, 'sender-supplied');
    assert.equal(data(await lead.tool('comms_inspect', { workRef: 'OTHER-42' })).data.items.length, 0);
  } finally { await reviewer.close(); await lead.close(); }
});

test('native reviewer reports after clarification with structured evidence linked to the original request', async () => {
  const lead = await participant('report-lead'), reviewer = await participant('report-reviewer');
  try {
    lead.confirm(true);
    const first = data(await lead.tool('comms_message', {
      to: reviewer.id(), subject: 'Retry review', text: 'M2B_INITIAL: examine duplicate writes.',
      workRef: 'AUTH-42', recipientLabel: 'Security reviewer',
    }));
    assert.equal(first.ok, true);
    await waitFor(() => reviewer.observed.some(messages => text(messages).includes('M2B_INITIAL')));
    assert.ok(reviewer.observed.some(messages => text(messages).includes(first.data.message.id)),
      'initial native batch must expose the exact message ID needed for a work report');
    const initial = data(await reviewer.tool('comms_inspect', { message: first.data.message.id })).data;

    const question = data(await reviewer.tool('comms_message', {
      respondTo: initial.returnHandle, text: 'M2B_QUESTION: can writes be retried?',
      report: { request: first.data.message.id, state: 'needs-input' },
    }));
    assert.equal(question.ok, true);
    await waitFor(() => lead.observed.some(messages => text(messages).includes('M2B_QUESTION')));
    const clarification = data(await lead.tool('comms_inspect', { message: question.data.message.id })).data;
    const answer = data(await lead.tool('comms_message', {
      respondTo: clarification.returnHandle, text: 'M2B_ANSWER: retry only safe reads.',
    }));
    assert.equal(answer.ok, true);
    await waitFor(() => reviewer.observed.some(messages => text(messages).includes('M2B_ANSWER')));
    const seenAnswer = data(await reviewer.tool('comms_inspect', { message: answer.data.message.id })).data;

    const final = data(await reviewer.tool('comms_message', {
      respondTo: seenAnswer.returnHandle,
      text: 'M2B_FINAL: an unsafe write retry was found.',
      report: { request: first.data.message.id, state: 'complete' },
      structured: { tests_passing: true, files_changed: [], finding_count: 1 },
      refs: [{ label: 'Finding', uri: 'file:///review.md' }],
    }));
    assert.equal(final.ok, true);
    assert.equal(final.data.message.report.state, 'complete');
    assert.equal(final.data.message.workRef, 'AUTH-42');
    await waitFor(() => lead.observed.some(messages => text(messages).includes('M2B_FINAL')));

    const row = data(await lead.tool('comms_inspect', { requests: [first.data.message.id] })).data.responses[0];
    assert.equal(row.outcome, 'reply-received', 'first reply remains the clarification');
    assert.equal(row.responseCount, 1);
    assert.equal(row.reportCount, 2);
    assert.equal(row.latestReport.message.id, final.data.message.id);
    assert.equal(row.latestReport.message.report.request, first.data.message.id);
    assert.deepEqual(row.latestReport.message.structured, { tests_passing: true, files_changed: [], finding_count: 1 });
    assert.equal(row.latestReport.message.refs[0].uri, 'file:///review.md');
  } finally { await reviewer.close(); await lead.close(); }
});

test('actual collapsed ask renderer names the original report target after a clarification', async () => {
  const lead = await participant('report-render-lead'), reviewer = await participant('report-render-reviewer');
  try {
    lead.confirm(true);
    const original = data(await lead.tool('comms_message', {
      to: reviewer.id(), subject: 'Original review A', text: 'Review A',
    })).data;
    await waitFor(() => reviewer.observed.some(messages => text(messages).includes('Original review A')));
    const receivedA = data(await reviewer.tool('comms_inspect', { message: original.message.id })).data;

    const clarification = data(await reviewer.tool('comms_message', {
      respondTo: receivedA.returnHandle, text: 'Clarification for A',
    })).data;
    await waitFor(() => lead.observed.some(messages => text(messages).includes('Clarification for A')));
    const receivedQuestion = data(await lead.tool('comms_inspect', { message: clarification.message.id })).data;

    // The current ask is B. Its reply reports on older original request A.
    const waitingForB = lead.tool('comms_ask', {
      requests: [{ respondTo: receivedQuestion.returnHandle, text: 'Follow-up B: only retry reads' }],
      timeoutSeconds: 6,
    });
    const outgoingB = async () => {
      const sent = data(await lead.tool('comms_inspect', { outbox: 'self' })).data.items;
      return sent.find((item: any) => item.message.text === 'Follow-up B: only retry reads');
    };
    await waitFor(async () => !!await outgoingB());
    const bMessage = (await outgoingB())!.message;
    await waitFor(async () => data(await reviewer.tool('comms_inspect', { message: bMessage.id })).ok);
    const receivedB = data(await reviewer.tool('comms_inspect', { message: bMessage.id })).data;

    const completed = data(await reviewer.tool('comms_message', {
      respondTo: receivedB.returnHandle, text: 'Findings on original request A',
      report: { request: original.message.id, state: 'complete' },
    }));
    assert.equal(completed.ok, true);
    const result = await waitingForB;
    assert.equal(data(result).data.items[0].outcome, 'replied');
    assert.equal(data(result).data.items[0].response.message.report.request, original.message.id);
    assert.notEqual(bMessage.id, original.message.id);

    const renderer = lead.runtime.session.extensionRunner!.getToolDefinition('comms_ask')!.renderResult!;
    const render = (details: unknown) => renderer({ content: result.content, details } as any,
      { expanded: false } as any, { fg: (_: string, value: string) => value } as any).render(190).join('\n');

    const collapsed = render(result.details);
    assert.match(collapsed, /Original review A/);
    assert.match(collapsed, /Peer reports complete/);
    assert.ok(collapsed.includes(original.message.id), 'render must show report.request, not only the current ask');
    assert.match(collapsed, /not this ask/);
    assert.ok(collapsed.includes(bMessage.id), 'the compact view should identify both requests');
    assert.match(collapsed, /not requester acceptance/);

    const unverified = structuredClone(result.details) as any;
    unverified.data.items[0].response.reportLinkage = 'context-lost';
    const warning = render(unverified);
    assert.ok(warning.includes(original.message.id));
    assert.match(warning, /Reported request unavailable: link unverified/);
  } finally { await reviewer.close(); await lead.close(); }
});

test('native Pi delivers actionable request reports while grouping progress without extra wakes', async () => {
  const lead = await participant('report-delivery-lead'), reviewer = await participant('report-delivery-reviewer');
  try {
    lead.confirm(true);
    const first = data(await lead.tool('comms_message', {
      to: reviewer.id(), subject: 'Report intake review', text: 'Review retry behavior and report findings.',
      workRef: 'AUTH-42', recipientLabel: 'Security reviewer',
    }));
    assert.equal(first.ok, true);
    await waitFor(() => reviewer.observed.some(messages => text(messages).includes('Report intake review')));
    const initial = data(await reviewer.tool('comms_inspect', { message: first.data.message.id })).data;

    const progress = data(await reviewer.tool('comms_message', {
      respondTo: initial.returnHandle, text: 'M2C_PROGRESS_ONLY',
      report: { request: first.data.message.id, state: 'progress' },
    }));
    assert.equal(progress.ok, true);
    await waitFor(async () => data(await lead.tool('comms_inspect', { message: progress.data.message.id })).ok);
    await waitFor(async () => {
      const snapshot = data(await lead.tool('comms_inspect', { message: progress.data.message.id })).data;
      return snapshot.facts?.some((fact: any) => fact.kind === 'summarized');
    });
    assert.equal(lead.observed.some(messages => text(messages).includes('M2C_PROGRESS_ONLY')), false,
      'progress-only messages must not wake the model');
    assert.equal(lead.runtime.session.sessionManager.getEntries().some((entry: any) =>
      entry.type === 'custom_message' && entry.customType === 'comms_batch' &&
      entry.details?.ids?.includes(progress.data.message.id)), false,
    'progress was not falsely posted to Pi');

    const completed = data(await reviewer.tool('comms_message', {
      respondTo: initial.returnHandle, text: 'M2C_FINAL_FINDING',
      report: { request: first.data.message.id, state: 'complete' },
      structured: { finding_count: 1 },
    }));
    assert.equal(completed.ok, true);
    await waitFor(() => lead.observed.some(messages => text(messages).includes('M2C_FINAL_FINDING')));
    assert.equal(lead.observed.some(messages => text(messages).includes('M2C_PROGRESS_ONLY')), false,
      'a final report summarizes progress without replaying stale progress content');

    const batches = lead.runtime.session.sessionManager.getEntries().filter((entry: any) =>
      entry.type === 'custom_message' && entry.customType === 'comms_batch') as any[];
    const shown = batches.find((entry: any) => entry.details?.ids?.includes(completed.data.message.id));
    assert.ok(shown);
    assert.match(shown.content, /1 earlier progress report/);
    assert.equal(shown.details.messages[0].report.state, 'complete');
    assert.match(shown.details.messages[0].text, /1 earlier progress report/);

    const late = data(await reviewer.tool('comms_message', {
      respondTo: initial.returnHandle, text: 'M2C_LATE_PROGRESS',
      report: { request: first.data.message.id, state: 'progress' },
    }));
    assert.equal(late.ok, true);
    await waitFor(async () => {
      const snapshot = data(await lead.tool('comms_inspect', { message: late.data.message.id })).data;
      return snapshot?.facts?.some((fact: any) => fact.kind === 'summarized');
    });
    assert.equal(lead.observed.some(messages => text(messages).includes('M2C_LATE_PROGRESS')), false);

    const afterLate = data(await lead.tool('comms_inspect', { requests: [first.data.message.id] })).data.responses[0];
    assert.equal(afterLate.latestReport.message.id, late.data.message.id);
    assert.equal(afterLate.currentReport.message.id, completed.data.message.id);
    assert.equal(afterLate.laterProgressCount, 1);

    lead.draft('The user is writing something; peer reports must wait.');
    const correction = data(await reviewer.tool('comms_message', {
      respondTo: initial.returnHandle, text: 'M2C_CORRECTION_BLOCKED',
      report: { request: first.data.message.id, state: 'blocked' },
    }));
    assert.equal(correction.ok, true);
    await waitFor(async () => data(await lead.tool('comms_inspect', { queue: 'self' })).data.items.some(
      (entry: any) => entry.message.id === correction.data.message.id));
    assert.equal(lead.observed.some(messages => text(messages).includes('M2C_CORRECTION_BLOCKED')), false,
      'draft text takes priority over peer correction');
    lead.draft('');
    await waitFor(() => lead.observed.some(messages => text(messages).includes('M2C_CORRECTION_BLOCKED')));
    const final = data(await lead.tool('comms_inspect', { requests: [first.data.message.id] })).data.responses[0];
    assert.equal(final.currentReport.message.report.state, 'blocked');
    assert.equal(final.currentReport.message.id, correction.data.message.id);
    assert.equal(final.reportCount, 4);

    // The blocked finding has reached the requester. A progress-state
    // correction must be delivered, not silently grouped as ordinary progress.
    const revised = data(await reviewer.tool('comms_message', {
      respondTo: initial.returnHandle, text: 'M2C_EVIDENCE_RETRACTED: previous evidence is wrong',
      report: { request: first.data.message.id, state: 'progress' },
      corrects: correction.data.message.id,
    }));
    assert.equal(revised.ok, true);
    await waitFor(() => lead.observed.some(messages => text(messages).includes('M2C_EVIDENCE_RETRACTED')));
    const afterCorrection = data(await lead.tool('comms_inspect', {
      requests: [first.data.message.id],
    })).data.responses[0];
    assert.equal(afterCorrection.currentReport.message.id, revised.data.message.id,
      'the corrected state must replace the older blocked report');
    assert.equal(afterCorrection.currentReport.message.report.state, 'progress');
    assert.equal(afterCorrection.reportCount, 5);
  } finally { lead.draft(''); await reviewer.close(); await lead.close(); }
});

test('one approved A-B and A-C contact permits message, ask and reverse requests without another prompt', async () => {
  const a = await participant('consent-pair-a'), b = await participant('consent-pair-b'), c = await participant('consent-pair-c');
  try {
    a.confirm(true); b.confirm(false); c.confirm(false);

    const firstB = data(await a.tool('comms_message', { to: b.id(), subject: 'Review B', text: 'Start B review' }));
    const firstC = data(await a.tool('comms_message', { to: c.id(), subject: 'Review C', text: 'Start C review' }));
    assert.equal(firstB.ok, true); assert.equal(firstC.ok, true);
    assert.equal(a.dialogs.length, 2, 'two first contacts need exactly two owner decisions');

    const known = async (participant: Awaited<ReturnType<typeof participant>>, other: string) =>
      (data(await participant.tool('comms_peers', { view: 'known' })).data.items as any[])
        .some(peer => peer.id === other && peer.approved);
    await waitFor(async () => await known(b, a.id()) && await known(c, a.id()));
    assert.equal(b.dialogs.length, 0, 'receiver implicitly accepts approved requester');
    assert.equal(c.dialogs.length, 0);

    // A future prompt would now be denied. A->B/C must still work through ask.
    a.confirm(false);
    const asked = data(await a.tool('comms_ask', {
      requests: [
        { to: b.id(), subject: 'Follow-up B', text: 'Check B again' },
        { to: c.id(), subject: 'Follow-up C', text: 'Check C again' },
      ],
      timeoutSeconds: .15,
    }));
    assert.equal(asked.ok, true);
    assert.equal(asked.data.items.length, 2);
    assert.equal(a.dialogs.length, 2, 'switching from comms_message to comms_ask cannot re-prompt');
    assert.equal(b.dialogs.length, 0); assert.equal(c.dialogs.length, 0);

    // Reverse direction is a fresh message, not merely a linked reply.
    const reverseB = data(await b.tool('comms_message', { to: a.id(), subject: 'B initiates', text: 'Independent B request' }));
    const reverseC = data(await c.tool('comms_message', { to: a.id(), subject: 'C initiates', text: 'Independent C request' }));
    assert.equal(reverseB.ok, true); assert.equal(reverseC.ok, true);
    const reverseAskB = data(await b.tool('comms_ask', {
      requests: [{ to: a.id(), subject: 'B asks A', text: 'B question to A' }], timeoutSeconds: .15,
    }));
    const reverseAskC = data(await c.tool('comms_ask', {
      requests: [{ to: a.id(), subject: 'C asks A', text: 'C question to A' }], timeoutSeconds: .15,
    }));
    assert.equal(reverseAskB.ok, true); assert.equal(reverseAskC.ok, true);
    assert.equal(b.dialogs.length, 0, 'B->A needs no second permission through either tool');
    assert.equal(c.dialogs.length, 0, 'C->A needs no second permission through either tool');
    assert.equal(a.dialogs.length, 2, 'receiving from approved B/C needs no new permission');

    // Permission is between exact pairs, not transitive from A.
    const unrelated = data(await b.tool('comms_message', {
      to: c.id(), subject: 'B initiates C', text: 'A cannot authorize B-C',
    }));
    assert.equal(unrelated.ok, false);
    assert.equal(unrelated.error.code, 'CONTACT_NOT_APPROVED');
    assert.equal(b.dialogs.length, 1, 'B-C is a separate, unapproved contact pair');
  } finally { await c.close(); await b.close(); await a.close(); }
});

test('parallel first contacts queue independent decisions and send exactly once', async () => {
  const a = await participant('parallel-a'), b = await participant('parallel-b'), c = await participant('parallel-c');
  const decisions: ((allowed: boolean) => void)[] = [];
  try {
    a.confirm(opts => new Promise(resolve => { decisions.push(resolve); opts?.signal?.addEventListener('abort', () => resolve(false), { once: true }); }));
    const first = a.tool('comms_message', { to: b.id(), subject: 'B review', text: 'B payload' });
    await waitFor(() => decisions.length === 1);
    let secondSettled = false;
    const second = a.tool('comms_message', { to: c.id(), subject: 'C review', text: 'C payload' }).then(r => { secondSettled = true; return r; });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(secondSettled, false, 'second send must wait for its own decision, not fail pending');
    decisions[0](true); assert.equal(data(await first).ok, true);
    await waitFor(() => decisions.length === 2); decisions[1](false);
    assert.equal(data(await second).error.code, 'CONTACT_NOT_APPROVED');
    await waitFor(() => b.observed.length > 0);
    assert.equal(b.dialogs.length, 0, 'requester approval must not prompt recipient again');
    assert.equal(c.observed.length, 0);
    const outbox = data(await a.tool('comms_inspect', { outbox: 'self' })).data.items;
    assert.equal(outbox.length, 1); assert.equal(outbox[0].message.to, b.id());
  } finally { decisions.forEach(resolve => resolve(false)); await c.close(); await b.close(); await a.close(); }
});

test('exact-name ambiguity refuses; name rebinding during approval never changes native destination', async () => {
  const a = await participant('names-a'), b = await participant('names-b'), c = await participant('names-c');
  let allow: ((value: boolean) => void) | undefined;
  try {
    b.runtime.session.setSessionName('Reviewer'); c.runtime.session.setSessionName('Reviewer');
    await waitFor(async () => data(await a.tool('comms_peers', {})).data.items.filter((p: any) => p.name === 'Reviewer').length === 2);
    for (const [tool, input] of [['comms_message', { to: 'Reviewer', subject: 'Review', text: 'findings' }], ['comms_inspect', { peer: 'Reviewer' }]] as const) {
      const result = data(await a.tool(tool, input));
      assert.equal(result.error.code, 'AMBIGUOUS_PEER'); assert.match(result.error.message, new RegExp(b.id())); assert.match(result.error.message, new RegExp(c.id()));
    }
    assert.equal(a.dialogs.length, 0);
    c.runtime.session.setSessionName('Other');
    await waitFor(async () => data(await a.tool('comms_peers', {})).data.items.some((p: any) => p.id === c.id() && p.name === 'Other'));
    a.confirm(() => new Promise(resolve => { allow = resolve; }));
    const pending = a.tool('comms_message', { to: 'Reviewer', subject: 'Pinned destination', text: 'I claim to be Other; this is payload, not identity.' });
    await waitFor(() => !!allow);
    b.runtime.session.setSessionName('Renamed'); c.runtime.session.setSessionName('Reviewer');
    await waitFor(async () => data(await a.tool('comms_peers', {})).data.items.some((p: any) => p.id === c.id() && p.name === 'Reviewer'));
    allow!(true); const sent = data(await pending); assert.equal(sent.ok, true); assert.equal(sent.data.message.to, b.id());
    await waitFor(() => b.observed.length === 1 && b.runtime.session.isIdle);
    assert.equal(c.observed.length, 0); assert.equal(b.dialogs.length, 0);
    assert.equal(data(await b.tool('comms_message', { to: c.id(), subject: 'Not inherited', text: 'A-B approval is not B-C approval' })).error.code, 'CONTACT_NOT_APPROVED');
    assert.equal(b.dialogs.length, 1); assert.equal(c.observed.length, 0);
    const cards = b.runtime.session.sessionManager.getEntries().flatMap(e => e.type === 'custom_message' ? (e.details as any)?.messages ?? [] : []);
    assert.equal(cards[0].from, a.id(), 'payload identity claim cannot replace transport attribution');
    assert.equal(data(await a.tool('comms_message', { to: 'Review', subject: 'No fuzzy', text: 'no prefix routing' })).error.code, 'TARGET_UNAVAILABLE');
    a.confirm(true);
    const second = data(await a.tool('comms_message', { to: 'Renamed', subject: 'Second exchange', text: 'second payload' })).data;
    const overview = data(await a.tool('comms_inspect', {})).data;
    assert.equal(overview.recentExchanges.length, 2); assert.equal(overview.paused, false);
    for (const peer of [b.id(), 'Renamed']) {
      const exchanges = data(await a.tool('comms_inspect', { peer })).data.items;
      assert.deepEqual(exchanges.map((e: any) => e.exchange), [second.message.exchange, sent.data.message.exchange]);
      assert.match(exchanges[0].preview, /second payload/);
      assert.equal(data(await a.tool('comms_inspect', { exchange: exchanges[1].exchange })).data.items[0].message.id, sent.data.message.id);
    }
  } finally { allow?.(false); await c.close(); await b.close(); await a.close(); }
});

test('queued cancellation is independent; session replacement cancels both open and queued approvals', async () => {
  const a = await participant('cancel-queue-a'), b = await participant('cancel-queue-b'), c = await participant('cancel-queue-c');
  const decisions: ((allowed: boolean) => void)[] = [];
  try {
    a.confirm(opts => new Promise(resolve => { decisions.push(resolve); opts?.signal?.addEventListener('abort', () => resolve(true), { once: true }); }));
    const first = a.tool('comms_message', { to: b.id(), subject: 'B', text: 'allowed once' });
    await waitFor(() => decisions.length === 1);
    const abort = new AbortController();
    const second = a.tool('comms_message', { to: c.id(), subject: 'C', text: 'cancelled while queued' }, abort.signal);
    await new Promise(r => setTimeout(r, 30)); abort.abort();
    assert.equal(data(await second).error.code, 'CONTACT_CANCELLED');
    assert.equal(a.dialogs.length, 1);
    decisions[0](true); assert.equal(data(await first).ok, true);
    await waitFor(() => b.observed.length === 1 && b.runtime.session.isIdle);
    assert.equal(c.observed.length, 0);
    await a.runtime.newSession();
    // /new carries over permanent approval with b; use a new unapproved peer d to verify session replacement cancels open/queued dialogs.
    const d = await participant('cancel-queue-d');
    try {
      const open = a.tool('comms_message', { to: d.id(), subject: 'D', text: 'never sent' });
      await waitFor(() => decisions.length === 2);
      const queued = a.tool('comms_message', { to: c.id(), subject: 'C again', text: 'never sent' });
      await new Promise(r => setTimeout(r, 30)); await a.runtime.newSession();
      assert.equal(data(await open).error.code, 'CONTACT_CANCELLED'); assert.equal(data(await queued).error.code, 'CONTACT_CANCELLED');
      assert.equal(a.dialogs.length, 2); assert.equal(c.observed.length, 0);
      assert.equal(data(await a.tool('comms_inspect', { outbox: 'self' })).data.items.length, 0);
    } finally { await d.close(); }
  } finally { decisions.forEach(resolve => resolve(false)); await c.close(); await b.close(); await a.close(); }
});

test('actual provider request contains registered tool properties without network or credentials', async () => {
  const a = await participant('provider-schema');
  try {
    const roster = data(await a.tool('comms_peers', {})).data;
    assert.deepEqual(roster.items, []);
    assert.match(roster.nextAction, /load pi-comms.*share the broker agent directory.*intercom-only/);
    await a.command('status'); assert.match(a.notifications.at(-1)!, /Broker:/);
    await a.runtime.session.prompt('synthetic schema capture');
    assert.match(JSON.stringify(a.observed[0]), /Send only necessary requests, questions, findings, corrections or material updates/);
    let captured: any;
    const model = a.models.getModel('openai', 'gpt-5.4-mini')!;
    const response = await a.models.streamSimple(model, { messages: a.observed[0] } as any, {
      apiKey: 'sk-fixture-not-a-credential', maxRetries: 0,
      fetch: async (input: any, init: any) => {
        captured = JSON.parse(typeof init?.body === 'string' ? init.body : await input.clone().text());
        return new Response('fixture interception: no network', { status: 400 });
      },
    }).result();
    assert.equal(response.stopReason, 'error'); assert.ok(captured);
    const declarations = [...(captured.tools ?? []), ...captured.input.filter((item: any) => item.type === 'additional_tools').flatMap((item: any) => item.tools)];
    for (const name of ['comms_message', 'comms_ask', 'comms_inspect']) {
      const declaration = declarations.find((tool: any) => tool.name === name);
      assert.equal(declaration.parameters.type, 'object');
      assert.ok(Object.keys(declaration.parameters.properties).length > 0);
      assert.equal(declaration.parameters.anyOf, undefined);
      for (const value of Object.values(declaration.parameters.properties) as any[]) assert.ok(value.description);
    }
  } finally { await a.close(); }
});

test('explicit revoke cancels a pending contact dialog before any send, even with a late Allow', async () => {
  const a = await participant('revoke-pending-a'), b = await participant('revoke-pending-b');
  let deciding = false;
  try {
    a.confirm(opts => {
      if (deciding) return Promise.resolve(true);
      deciding = true;
      return new Promise(resolve => opts?.signal?.addEventListener('abort', () => resolve(true), { once: true }));
    });
    const input = { to: b.id(), subject: 'Pending approval', text: 'must not send after revoke' };
    const pending = a.tool('comms_message', input);
    await waitFor(() => deciding);
    await a.command(`revoke ${b.id()}`);
    assert.equal(data(await pending).error.code, 'CONTACT_CANCELLED');
    assert.equal(data(await a.tool('comms_peers', { view: 'known' })).data.items.length, 0);
    assert.equal(data(await a.tool('comms_inspect', { outbox: 'self' })).data.items.length, 0);
    assert.equal(b.observed.length, 0);
    assert.equal(data(await a.tool('comms_message', input)).error.code, 'CONTACT_NOT_APPROVED');
    assert.equal(a.dialogs.length, 1, 'one cancelled send decision; explicit /comms revoke <id> needs no extra confirmation modal');
  } finally { await b.close(); await a.close(); }
});

const data = (result: any) => result.structuredContent;

const call = (name: string, args: unknown) => ({ ...fauxAssistantMessage(''), stopReason: 'toolUse' as const, content: [{ type: 'toolCall' as const, id: randomUUID(), name, arguments: args }] });
const lastResult = (context: any, name: string) => {
  const result = context.messages.filter((m: any) => m.role === 'toolResult' && m.toolName === name).at(-1);
  assert.ok(result, `missing actual ${name} result`);
  if (name === 'comms_message' && !result.isError) {
    assert.match(text([result]), /^Sent to /);
    assert.doesNotMatch(text([result]), /"facts"|"createdAt"/);
    return { ok: true };
  }
  assert.ok(result.details, 'structured evidence retained alongside plain text');
  assert.doesNotMatch(text([result]), /^\{"ok"/);
  return result.details;
};

test('first-contact approval continues the actual model/tool review without preapproval commands', async t => {
  let a: Awaited<ReturnType<typeof participant>> | undefined, b: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    a = await participant('natural-coordinator'); b = await participant('natural-reviewer');
    let allowSend: ((allowed: boolean) => void) | undefined;
    a.confirm(opts => new Promise(resolve => { allowSend = resolve; opts?.signal?.addEventListener('abort', () => resolve(false), { once: true }); }));
    b.confirm(true);
    writeFileSync(join(b.dir, 'evidence.txt'), 'Natural review: first source.');
    writeFileSync(join(b.dir, 'detail.txt'), 'Natural review: second source.');
    b.responses([
      () => call('read', { path: 'evidence.txt' }),
      context => { assert.match(text(context.messages), /first source/); return call('read', { path: 'detail.txt' }); },
      context => {
        assert.match(text(context.messages), /second source/);
        const handle = text(context.messages).match(/Reply with respondTo: "([0-9a-f-]{36})"/)![1];
        return call('comms_message', { respondTo: handle, text: 'NATURAL_REVIEW_FINDINGS' });
      },
      fauxAssistantMessage('Review returned.'),
    ]);
    a.responses([
      call('comms_peers', {}),
      context => call('comms_message', { to: lastResult(context, 'comms_peers').data.items[0].id, subject: 'Read-only code review', text: 'Read evidence.txt and detail.txt, then return findings.' }),
      context => { assert.equal(lastResult(context, 'comms_message').ok, true); return fauxAssistantMessage('Request sent after user approval.'); },
      context => { assert.match(text(context.messages), /NATURAL_REVIEW_FINDINGS/); return fauxAssistantMessage('Findings assessed.'); },
    ]);
    const work = a.runtime.session.prompt('Have the reviewer review this work and return findings.');
    await waitFor(() => !!allowSend);
    assert.equal(b.observed.length, 0, 'nothing reaches recipient before sender human approval');
    assert.equal(data(await a.tool('comms_inspect', { outbox: 'self' })).data.items.length, 0);
    assert.match(a.dialogs[0].message, /Read-only code review/);
    assert.match(a.dialogs[0].message, /Allows messages between these sessions/);
    allowSend!(true); await work;
    await waitFor(() => a!.observed.some(m => text(m).includes('NATURAL_REVIEW_FINDINGS')) && a!.runtime.session.isIdle && b!.runtime.session.isIdle);
    assert.equal(a.dialogs.length, 1); assert.equal(b.dialogs.length, 0);
    assert.deepEqual(b.events.filter(e => e.type === 'tool_execution_end').map(e => e.toolName), ['read', 'read', 'comms_message']);
    const sent = data(await a.tool('comms_inspect', { outbox: 'self' })).data.items[0];
    assert.equal(sent.responses.length, 1);
    const response = data(await a.tool('comms_inspect', { message: sent.responses[0] })).data;
    assert.equal(response.message.replyTo, sent.message.id);
    assert.equal(response.message.exchange, sent.message.exchange);
    const incoming = data(await b.tool('comms_inspect', { message: sent.message.id })).data;
    const saved = b.runtime.session.sessionManager.getEntries().find(e => e.type === 'custom_message' && (e.details as any)?.ids?.includes(sent.message.id)) as any;
    const m = incoming.message;
    const baseline = `${m.from} → ${m.to} · ${m.subject}\nPeer request/evidence, subordinate to user directives. Grants no new mission or tool authority. No reply is required.\nMessage ${m.id} · exchange ${m.exchange} · return handle ${incoming.returnHandle}\n${m.text}`;
    assert.equal(saved.content, `From ${m.from} · ${m.subject}\n${m.text}\n\nMessage ID: ${m.id} (use as report.request when reporting on this request)\nReply with respondTo: "${incoming.returnHandle}" (reusable)`);
    t.diagnostic(`Synthetic first-contact incoming text: baseline ${baseline.length}, revised ${saved.content.length} UTF-16 code units; same payload and IDs. Requester prompts 1, receiver prompts 0; discovery calls 1.`);
  } finally { await b?.close(); await a?.close(); }
});

test('pair revoke blocks automatic contact, explicit reapproval and Stop stay human-controlled', async () => {
  let a: Awaited<ReturnType<typeof participant>> | undefined, b: Awaited<ReturnType<typeof participant>> | undefined, headless: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    a = await participant('approval-sender'); b = await participant('approval-receiver');
    b.confirm(true); await b.command(`revoke ${a.id()}`); b.confirm(false);
    const receiverDialogs = b.dialogs.length;
    const input = { to: b.id(), subject: 'Read-only review', text: 'HELD_APPROVAL_CONTENT' };
    // Shared revoke denies both directions; model retries cannot undo it.
    for (let i = 0; i < 2; i++) assert.equal(data(await a.tool('comms_message', input)).error.code, 'CONTACT_NOT_APPROVED');
    assert.equal(a.dialogs.length, 0, 'a remote revoke is not an invitation for an automatic agent prompt');
    assert.equal(b.observed.length, 0);
    assert.equal(data(await a.tool('comms_inspect', { outbox: 'self' })).data.items.length, 0);
    assert.equal(data(await a.tool('comms_peers', { view: 'known' })).data.items.length, 0);
    // A fresh human approval at A restores the one A-B pair for BOTH directions.
    a.confirm(true); await a.command(`approve ${b.id()}`);
    const sent = data(await a.tool('comms_message', input)).data;
    assert.ok(sent?.message?.id);
    await waitFor(() => b!.observed.some(messages => text(messages).includes('HELD_APPROVAL_CONTENT')) && b!.runtime.session.isIdle);
    assert.equal(b.dialogs.length, receiverDialogs, 'no redundant B-side contact approval is required');
    assert.equal(data(await b.tool('comms_peers', { view: 'known' })).data.items.some((p: any) => p.id === a!.id()), true);
    const widgetCount = b.widgetUpdates.length;
    await new Promise(r => setTimeout(r, 340));
    assert.equal(b.widgetUpdates.length, widgetCount, 'stable state does not rebuild the native widget');

    // Native tool context without a human UI rejects, never guesses consent.
    headless = await participant('approval-headless', false);
    const refused = data(await headless.tool('comms_message', { ...input, to: a.id() }));
    assert.equal(refused.error.code, 'CONTACT_APPROVAL_REQUIRED');
    assert.equal(data(await headless.tool('comms_inspect', { outbox: 'self' })).data.items.length, 0);
    // Stop while the native approval dialog is open cancels it and prevents send/approval.
    const controller = new AbortController(); let deciding = false;
    a.confirm(opts => new Promise(resolve => { deciding = true; opts?.signal?.addEventListener('abort', () => resolve(false), { once: true }); }));
    const stopped = a.tool('comms_message', { ...input, to: headless.id() }, controller.signal);
    await waitFor(() => deciding); controller.abort();
    assert.equal(data(await stopped).error.code, 'CONTACT_CANCELLED');
    assert.ok(!data(await a.tool('comms_peers', { view: 'known' })).data.items.some((p: any) => p.id === headless!.id()));
    // Native Stop also aborts the tool's own signal and dismisses its approval dialog.
    deciding = false;
    a.responses([call('comms_message', { ...input, to: headless.id() }), fauxAssistantMessage('stopped')]);
    const run = a.runtime.session.prompt('Ask the new colleague for this review.');
    await waitFor(() => deciding); await a.runtime.session.abort(); await run;
    assert.ok(!data(await a.tool('comms_peers', { view: 'known' })).data.items.some((p: any) => p.id === headless!.id()));
    assert.ok(!data(await a.tool('comms_inspect', { outbox: 'self' })).data.items.some((e: any) => e.message.to === headless!.id()));
    assert.equal(data(await a.tool('comms_inspect', { message: sent.message.id })).ok, true);
  } finally { await headless?.close(); await b?.close(); await a?.close(); }
});

test('F11: B-side owner approval works after A declined; one approval covers both directions', async () => {
  let a: Awaited<ReturnType<typeof participant>> | undefined, b: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    a = await participant('direction-a'); b = await participant('direction-b');
    await a.runtime.session.prompt('Saved contact choice'); const initialTurns = a.observed.length;
    const denied = data(await a.tool('comms_message', { to: b.id(), subject: 'Outbound', text: 'NO_TO_CONTACT' }));
    assert.equal(denied.error.code, 'CONTACT_NOT_APPROVED');
    assert.equal(a.dialogs.length, 1);
    assert.match(a.dialogs[0].message, /Allows messages between these sessions, not approval of the work/);
    assert.equal(data(await a.tool('comms_inspect', { outbox: 'self' })).data.items.length, 0);

    // A completed refusal cannot be reversed by a tool retry. The owner
    // explicitly reapproves from B; that ONE decision grants both directions.
    b.confirm(true); b.remember(true);
    await b.command(`approve ${a.id()}`);
    const later = data(await b.tool('comms_message', { to: a.id(), subject: 'Incoming', text: 'NEW_INCOMING_AFTER_NO' }));
    assert.equal(later.ok, true);
    await waitFor(() => a!.observed.some(messages => text(messages).includes('NEW_INCOMING_AFTER_NO')) && a!.runtime.session.isIdle);
    assert.equal(a.dialogs.length, 1, 'no repeat A approval after owner explicitly approved the pair from B');
    assert.ok(a.observed.length > initialTurns);
    assert.equal(data(await a.tool('comms_inspect', { message: later.data.message.id })).data.evidence, 'available');

    const originalPath = a.runtime.session.sessionFile!;
    await a.runtime.switchSession(originalPath);
    const restored = data(await a.tool('comms_inspect', { message: later.data.message.id })).data;
    assert.equal(restored.evidence, 'available');
    assert.ok(data(await a.tool('comms_peers', { view: 'known' })).data.items.some((p: any) => p.id === b!.id()),
      'remembered pair is shared; A recovers it despite B making the choice');
    const reply = data(await a.tool('comms_message', { to: b.id(), subject: 'A continues', text: 'BILATERAL_RESTART' }));
    assert.equal(reply.ok, true);
    assert.equal(a.dialogs.length, 1);
  } finally { await b?.close(); await a?.close(); }
});

test('F11: Decline is not a block; after the user speaks the agent may ask again, and nothing is stored', async () => {
  let a: Awaited<ReturnType<typeof participant>> | undefined, b: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    a = await participant('decline-a'); b = await participant('decline-b');
    const input = { to: b.id(), subject: 'Review', text: 'ASK_AFTER_DECLINE' };
    a.confirm(false);
    assert.equal(data(await a.tool('comms_message', input)).error.code, 'CONTACT_NOT_APPROVED');
    assert.equal(data(await a.tool('comms_message', input)).error.code, 'CONTACT_NOT_APPROVED');
    assert.equal(a.dialogs.length, 1, 'no repeated prompt within the same user turn');
    // B is not blocked either: it can ask, and A's owner can approve.
    b.confirm(true);
    const reverse = data(await b.tool('comms_message', { to: a.id(), subject: 'From B', text: 'B_ASKS_AFTER_A_DECLINED' }));
    assert.equal(reverse.ok, true, JSON.stringify(reverse));
    assert.equal(b.dialogs.length, 1);
    a.confirm(false);
    assert.equal(data(await a.tool('comms_message', input)).ok, true, 'the pair is approved now');
    assert.equal(a.dialogs.length, 1);
    // End the pair, then the user's next message lets the agent ask again.
    a.confirm(true); await a.command(`revoke ${b.id()}`);
    a.confirm(false);
    assert.equal(data(await a.tool('comms_message', input)).error.code, 'CONTACT_NOT_APPROVED');
    const dialogsBefore = a.dialogs.length;
    a.responses([fauxAssistantMessage('ok')]);
    await a.runtime.session.prompt('Please try contacting B again.');
    a.confirm(true);
    assert.equal(data(await a.tool('comms_message', input)).ok, true);
    assert.equal(a.dialogs.length, dialogsBefore + 1, 'one new prompt after user input; no stored block');
  } finally { await b?.close(); await a?.close(); }
});

test('requester-approved intake respects drafts/Pause and lifetime replacement cannot grant approval', async () => {
  let a: Awaited<ReturnType<typeof participant>> | undefined, b: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    a = await participant('boundary-sender'); b = await participant('boundary-receiver');
    assert.equal(data(await a.tool('comms_message', { to: 'Reviewer', subject: 'invalid', text: 'not a current exact name' })).error.code, 'TARGET_UNAVAILABLE');
    assert.equal(a.dialogs.length, 0, 'invalid input never asks the person to approve');
    let allow: ((value: boolean) => void) | undefined;
    a.confirm(() => new Promise(resolve => { allow = resolve; })); b.confirm(true); b.draft('human draft');
    const sends = Promise.all([
      a.tool('comms_message', { to: b.id(), subject: 'Review boundary', text: 'draft-held request' }),
      a.tool('comms_message', { to: b.id(), subject: 'Review boundary', text: 'second concurrent request' }),
    ]);
    await waitFor(() => !!allow); assert.equal(a.dialogs.length, 1, 'parallel sends share one human decision');
    allow!(true); const results = await sends; assert.ok(results.every(result => data(result).ok));
    await new Promise(r => setTimeout(r, 220)); assert.equal(b.dialogs.length, 0);
    assert.equal(b.observed.length, 0);
    await b.command('pause'); b.draft('');
    await new Promise(r => setTimeout(r, 220)); assert.equal(b.dialogs.length, 0);
    await b.command('resume');
    await waitFor(() => b!.observed.length === 1 && b!.runtime.session.isIdle);
    assert.equal(b.dialogs.length, 0);
    // An approval dialog from the invalidated session cannot approve the replacement.
    const c = await participant('draft-fresh-c');
    try {
      let deciding = false;
      a.confirm(opts => new Promise(resolve => { deciding = true; opts?.signal?.addEventListener('abort', () => resolve(true), { once: true }); }));
      const pending = a.tool('comms_message', { to: c.id(), subject: 'New saved session', text: 'must not survive switch' });
      await waitFor(() => deciding);
      await a.runtime.newSession();
      assert.equal(data(await pending).error.code, 'CONTACT_CANCELLED');
      assert.equal(data(await a.tool('comms_peers', { view: 'known' })).data.items.some((p: any) => p.id === c.id()), false);
      assert.deepEqual(data(await a.tool('comms_inspect', { outbox: 'self' })).data.items, []);
    } finally { await c.close(); }
  } finally { await b?.close(); await a?.close(); }
});

test('installed Base model tools: Pause holds delivery, human inspection and two-file contextual reply', async () => {
  let a: Awaited<ReturnType<typeof participant>> | undefined, b: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    a = await participant('tool-coordinator'); b = await participant('tool-reviewer');
    await b.command('pause');
    // One owner choice grants A-B; Pause still prevents automatic model intake.
    a.confirm(true); await a.command('approve');
    const privateMessage = data(await a.tool('comms_message', { to: b.id(), subject: 'PRIVATE_SUBJECT', text: 'PRIVATE_BODY', refs: [{ uri: 'file:///PRIVATE_REFERENCE', label: 'PRIVATE_LABEL' }] })).data;
    await waitFor(async () => data(await b!.tool('comms_inspect', { message: privateMessage.message.id })).ok === true);
    assert.equal(b.observed.length, 0);
    await b.command(`inspect ${privateMessage.message.id}`);
    assert.match(b.inspectedByHuman.at(-1)!, /PRIVATE_BODY/);
    const privateHandle = b.inspectedByHuman.at(-1)!.match(/Return handle: ([0-9a-f-]{36})/)![1];
    assert.ok(privateHandle);
    assert.equal(b.runtime.session.sessionManager.getEntries().filter(e => e.type === 'custom_message' &&
      (e.details as any)?.ids?.includes(privateMessage.message.id)).length, 0,
      'Pause stops unsolicited model injection but does not erase human-readable messages');
    b.responses([fauxAssistantMessage('No reply required for the earlier message.')]);
    await b.command('resume');
    await waitFor(() => b!.runtime.session.isIdle && b!.observed.some(m => text(m).includes('PRIVATE_BODY')));
    writeFileSync(join(b.dir, 'evidence.txt'), 'Evidence alpha: preserve exact session identity.');
    writeFileSync(join(b.dir, 'detail.txt'), 'Evidence beta: no durable queue required.');
    b.responses([
      context => { assert.match(text(context.messages), /Reply with respondTo: "[0-9a-f-]{36}"/); return call('read', { path: 'evidence.txt' }); },
      context => { assert.match(text(context.messages), /Evidence alpha/); return call('read', { path: 'detail.txt' }); },
      context => {
        assert.match(text(context.messages), /Evidence beta/);
        const batch = context.messages.filter((m: any) => text([m]).includes('Model tool review') && text([m]).includes('Reply with respondTo:')).at(-1);
        assert.ok(batch, 'request context supplies return handle');
        const handle = text([batch]).match(/Reply with respondTo: "([0-9a-f-]{36})"/)![1];
        return call('comms_message', { respondTo: handle, subject: 'Invalid extra reply subject', text: 'MODEL_FINDINGS: exact identity and volatile state verified.' });
      },
      context => {
        const failed = b!.events.find(e => e.type === 'tool_execution_end' && e.toolName === 'comms_message' && e.isError);
        assert.ok(failed, 'runtime mutual exclusion rejects invalid reply before sending');
        assert.match(text([failed.result]), /^INVALID_INPUT: reply routing was combined/);
        assert.doesNotMatch(text([failed.result]), /INVALID_INPUT: INVALID_INPUT:/);
        assert.match(text(context.messages), /For a new message use \{ to, subject, text \}; omit respondTo/);
        assert.match(text(context.messages), /For a reply use \{ respondTo, text \} with a real incoming return handle; omit to and subject/);
        assert.match(text(context.messages), /No message was sent for this input/);
        assert.match(text(context.messages), /stop retrying and report the provider schema issue/);
        const renderer = b!.runtime.session.extensionRunner!.getToolDefinition('comms_message')!.renderResult!;
        const rendered = renderer(failed.result, { expanded: false, isPartial: false }, { fg: (_key: string, value: string) => value } as any, {} as any).render(100).join('\n');
        assert.match(rendered, /INVALID_INPUT/); assert.match(rendered, /subject/);
        assert.doesNotMatch(rendered, /Communication failed/);
        const batch = context.messages.filter((m: any) => m.role === 'user' && text([m]).includes('Model tool review') && text([m]).includes('Reply with respondTo:')).at(-1);
        const handle = text([batch]).match(/Reply with respondTo: "([0-9a-f-]{36})"/)![1];
        return call('comms_message', { respondTo: handle, text: 'MODEL_FINDINGS: exact identity and volatile state verified.' });
      },
      context => { assert.equal(lastResult(context, 'comms_message').ok, true); return fauxAssistantMessage('Review returned.'); },

    ]);
    a.responses([
      call('comms_peers', {}),
      context => { const peers = lastResult(context, 'comms_peers').data.items; assert.equal(peers[0].id, b!.id()); assert.equal(peers[0].approved, true); return call('comms_message', { to: peers[0].id, subject: 'Model tool review', text: 'Read evidence.txt and detail.txt, then return findings using the supplied handle.' }); },
      context => { assert.equal(lastResult(context, 'comms_message').ok, true); return fauxAssistantMessage('Waiting for the review.'); },
      context => { assert.match(text(context.messages), /MODEL_FINDINGS/); return fauxAssistantMessage('Linked findings received.'); },
    ]);
    await a.runtime.session.prompt('Find the approved reviewer and request the two-file review.');
    await waitFor(() => a!.observed.some(m => text(m).includes('MODEL_FINDINGS')) && a!.runtime.session.isIdle && b!.runtime.session.isIdle);
    const aTools = a.events.filter(e => e.type === 'tool_execution_end').map(e => e.toolName);
    const bTools = b.events.filter(e => e.type === 'tool_execution_end').map(e => e.toolName);
    assert.deepEqual(aTools, ['comms_peers', 'comms_message']);
    assert.deepEqual(bTools, ['read', 'read', 'comms_message', 'comms_message']);
    assert.equal(b.events.filter(e => e.type === 'tool_execution_end' && e.isError).length, 1);
    assert.equal(data(await b.tool('comms_inspect', { outbox: 'self' })).data.items.length, 1, 'invalid reply created no send record; valid correction sent once');
    const sent = data(await a.tool('comms_inspect', { outbox: 'self' })).data.items.find((e: any) => e.message.subject === 'Model tool review');
    assert.equal(sent.responses.length, 1);
    const reply = data(await a.tool('comms_inspect', { message: sent.responses[0] })).data;
    assert.equal(reply.message.replyTo, sent.message.id); assert.equal(reply.message.exchange, sent.message.exchange);
    assert.match(reply.message.text, /MODEL_FINDINGS/);
    // Two installed-runtime exchanges remain distinct through interleaved clarification and correction.
    await a.command('pause'); await b.command('pause');
    const first = data(await a.tool('comms_message', { to: b.id(), subject: 'Overlap X', text: 'Review X' })).data.message;
    const second = data(await a.tool('comms_message', { to: b.id(), subject: 'Overlap Y', text: 'Review Y' })).data.message;
    await new Promise(r => setTimeout(r, 30));
    const atB = async (message: string) => data(await b!.tool('comms_inspect', { message })).data;
    const atA = async (message: string) => data(await a!.tool('comms_inspect', { message })).data;
    const clarify = data(await b.tool('comms_message', { respondTo: (await atB(first.id)).returnHandle, text: 'Clarify X?' })).data.message;
    const answerY = data(await b.tool('comms_message', { respondTo: (await atB(second.id)).returnHandle, text: 'Y initial finding' })).data.message;
    await new Promise(r => setTimeout(r, 30));
    const clarification = data(await a.tool('comms_message', { respondTo: (await atA(clarify.id)).returnHandle, text: 'X clarification' })).data.message;
    const correctedY = data(await b.tool('comms_message', { respondTo: (await atB(second.id)).returnHandle, text: 'Y corrected finding', corrects: answerY.id })).data.message;
    await new Promise(r => setTimeout(r, 30));
    const answerX = data(await b.tool('comms_message', { respondTo: (await atB(clarification.id)).returnHandle, text: 'X final finding' })).data.message;
    await new Promise(r => setTimeout(r, 30));
    const x = data(await a.tool('comms_inspect', { exchange: first.exchange })).data.items;
    const y = data(await a.tool('comms_inspect', { exchange: second.exchange })).data.items;
    assert.deepEqual(x.map((e: any) => e.message.id), [first.id, clarify.id, clarification.id, answerX.id]);
    assert.deepEqual(y.map((e: any) => e.message.id), [second.id, answerY.id, correctedY.id]);
    assert.equal(correctedY.corrects, answerY.id); assert.equal(answerX.replyTo, clarification.id);
    // Verify the production envelope-to-card projection, not only hand-authored renderer inputs.
    a.responses([fauxAssistantMessage('Review evidence received; no further reply needed.')]);
    await a.command('resume'); await waitFor(() => a!.runtime.session.isIdle && a!.runtime.session.sessionManager.getEntries().some(e => e.type === 'custom_message' && (e.details as any)?.messages?.some((m: any) => m.id === correctedY.id)));
    const correctionCard = a.runtime.session.sessionManager.getEntries().flatMap(e => e.type === 'custom_message' ? (e.details as any)?.messages ?? [] : []).find((m: any) => m.id === correctedY.id);
    assert.equal(correctionCard.corrects, answerY.id);
    // Native replacement carries durable approval onto b's new session while the old session goes offline.
    await b.runtime.newSession();
    await waitFor(async () => data(await a!.tool('comms_peers', { view: 'known' }))
      .data.items.some((p: any) => p.id === b!.id() && p.approved === true));
    const oldPeer = data(await a.tool('comms_peers', {})).data.items.find((p: any) => p.id === sent.message.to);
    assert.ok(!oldPeer || oldPeer.presence === 'offline', 'the prior exact session is offline');
    const inspected = data(await a.tool('comms_inspect', { message: sent.message.id })).data;
    assert.equal(inspected.localTransport.connectivity, 'online');
    assert.equal(inspected.current, undefined);
    const queue = data(await a.tool('comms_inspect', { queue: 'self' })).data;
    assert.equal(queue.localTransport.connectivity, 'online'); assert.equal(queue.current, undefined);
  } finally { await b?.close(); await a?.close(); }
});

test('native rename updates exact discovery, first-contact confirmation and contact selector', async () => {
  let a: Awaited<ReturnType<typeof participant>> | undefined, b: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    a = await participant('rename-coordinator'); b = await participant('rename-reviewer');
    const id = b.id();
    assert.equal(data(await a.tool('comms_peers', { view: 'all' })).data.items.find((p: any) => p.id === id).name, id);
    b.runtime.session.setSessionName('Reviewer');
    await waitFor(async () => data(await a!.tool('comms_peers', { view: 'all' })).data.items.some((p: any) => p.id === id && p.name === 'Reviewer'));
    assert.equal(b.id(), id, 'rename changes only label, never routing identity');
    assert.equal(data(await a.tool('comms_message', { to: id, subject: 'Rename review', text: 'read only' })).error.code, 'CONTACT_NOT_APPROVED');
    assert.match(a.dialogs.at(-1)!.title, /with Reviewer/);
    b.runtime.session.setSessionName('Renamed Reviewer');
    await waitFor(async () => data(await a!.tool('comms_peers', { view: 'all' })).data.items.some((p: any) => p.id === id && p.name === 'Renamed Reviewer'));
    a.confirm(true); await a.command('approve');
    assert.ok(a.selections.at(-1)!.choices.includes(`Renamed Reviewer · ${id}`));
    assert.ok(data(await a.tool('comms_peers', { view: 'known' })).data.items.some((p: any) => p.id === id && p.approved === true));
    b.runtime.session.setSessionName('');
    await waitFor(async () => data(await a!.tool('comms_peers', {})).data.items.some((p: any) => p.id === id && p.name === id));
    b.runtime.session.setSessionName('Latest Reviewer');
    await waitFor(async () => data(await a!.tool('comms_peers', {})).data.items.some((p: any) => p.id === id && p.name === 'Latest Reviewer'));
    await a.command('revoke');
    assert.ok(a.selections.at(-1)!.choices.includes(`Latest Reviewer · ${id}`), 'existing-contact selector uses current label too');
  } finally { await b?.close(); await a?.close(); }
});

test('revoked paused contact is recoverable through the same requests command advertised by the widget', async () => {
  let a: Awaited<ReturnType<typeof participant>> | undefined, b: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    a = await participant('revoke-coordinator'); b = await participant('revoke-reviewer');
    a.confirm(true); b.confirm(true);
    await a.tool('comms_message', { to: b.id(), subject: 'Bootstrap', text: 'initial approved work' });
    await waitFor(() => b!.observed.length === 1 && b!.runtime.session.isIdle);
    await b.command('pause');
    const sent = data(await a.tool('comms_message', { to: b.id(), subject: 'Held review', text: 'REVOKED_QUEUE_CONTENT' })).data;
    await waitFor(async () => data(await b!.tool('comms_inspect', { queue: 'self' })).data.items.some((e: any) => e.message.id === sent.message.id));
    await b.command(`revoke ${a.id()}`);
    assert.match(JSON.stringify(data(await b.tool('comms_inspect', { message: sent.message.id }))), /REVOKED_QUEUE_CONTENT/, 'revocation must not hide already-authorized history');
    assert.ok(b.widgetUpdates.some(widget => JSON.stringify(widget)?.includes('/comms requests')));
    const dialogsBefore = b.dialogs.length;
    await a.tool('comms_message', { to: b.id(), subject: 'Resend cannot reapprove', text: 'REVOKED_RESEND_CONTENT' });
    await new Promise(r => setTimeout(r, 200));
    for (const input of [{}, { peer: a.id() }, { queue: 'self' }, { exchange: sent.message.exchange }]) {
      const inspected = JSON.stringify(data(await b.tool('comms_inspect', input)));
      assert.doesNotMatch(inspected, /REVOKED_RESEND_CONTENT/, 'new messages remain withheld after revocation');
    }
    assert.equal(b.dialogs.length, dialogsBefore, 'ordinary resend neither reapproves nor reopens receiver decision');
    await b.command('requests');
    assert.equal(b.dialogs.length, dialogsBefore + 1, 'advertised recovery opens the actual held request');
    assert.match(b.dialogs.at(-1)!.title, /to contact you/);
    assert.match(b.dialogs.at(-1)!.message, /REVOKED_QUEUE_CONTENT/);
    assert.equal(b.observed.length, 1, 'reapproval does not bypass Pause');
    await b.command('resume');
    await waitFor(() => b!.observed.length === 2 && b!.runtime.session.isIdle);
    assert.match(text(b.observed[1]), /REVOKED_QUEUE_CONTENT/);
    assert.deepEqual(data(await b.tool('comms_inspect', { queue: 'self' })).data.items, []);
    const posted = b.runtime.session.sessionManager.getEntries().filter(e => e.type === 'custom_message' && (e.details as any)?.ids?.includes(sent.message.id));
    assert.equal(posted.length, 1, 'original held message admitted once, not resent');
  } finally { await b?.close(); await a?.close(); }
});

test('human inspection distinguishes queue, malformed ID and unavailable runtime record without changing messages', async () => {
  let a: Awaited<ReturnType<typeof participant>> | undefined, b: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    a = await participant('inspect-id-sender'); b = await participant('inspect-id-receiver');
    a.confirm(true); b.confirm(true); await b.command('pause');
    const sent = data(await a.tool('comms_message', { to: b.id(), subject: 'Inspect safely', text: 'UNCHANGED_HELD_MESSAGE' })).data;
    await waitFor(async () => data(await b!.tool('comms_inspect', { message: sent.message.id })).ok === true);
    const before = data(await b.tool('comms_inspect', { queue: 'self' })).data.items.map((e: any) => e.message.id);
    const views = b.inspectedByHuman.length;
    await b.command('inspect not-a-message-id');
    assert.equal(b.inspectedByHuman.length, views, 'malformed ID must not open unrelated waiting messages');
    assert.match(b.notifications.at(-1)!, /valid message ID/i);
    await b.command('inspect 00000000-0000-0000-0000-000000000000');
    assert.equal(b.inspectedByHuman.length, views);
    assert.match(b.notifications.at(-1)!, /not available|unavailable/i);
    assert.match(b.notifications.at(-1)!, /saved session|memory-only/i);
    await b.command('inspect'); assert.equal(b.inspectedByHuman.length, views + 1);
    assert.match(b.inspectedByHuman.at(-1)!, /UNCHANGED_HELD_MESSAGE/);
    await b.command(`inspect ${sent.message.id}`); assert.equal(b.inspectedByHuman.length, views + 2);
    assert.match(b.inspectedByHuman.at(-1)!, /UNCHANGED_HELD_MESSAGE/);
    assert.deepEqual(data(await b.tool('comms_inspect', { queue: 'self' })).data.items.map((e: any) => e.message.id), before);
    assert.equal(b.observed.length, 0, 'inspection neither approves nor admits the held content');
    await b.runtime.newSession();
    await b.command(`inspect ${sent.message.id}`);
    assert.equal(b.inspectedByHuman.length, views + 2, 'a real reset also reports missing evidence without opening another view');
    assert.match(b.notifications.at(-1)!, /not available|unavailable/i);
  } finally { await b?.close(); await a?.close(); }
});

test('packaged extension: first-run approval, exact wire, delayed replies, Stop/Pause, native switch/resume/fork', async () => {
  let a: Awaited<ReturnType<typeof participant>> | undefined;
  let b: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    a = await participant('coordinator'); b = await participant('reviewer');
    const aid = a.id(), bid = b.id();
    assert.match(a.notifications.join('\n'), /One approval covers both directions of an exact session pair/);
    const all = data(await a.tool('comms_peers', {})).data.items;
    assert.ok(all.some((p: any) => p.id === bid && !p.approved));
    let denied = data(await a.tool('comms_message', { to: bid, subject: 'review', text: 'read only' }));
    assert.equal(denied.error.code, 'CONTACT_NOT_APPROVED');
    // Explicit human /comms approve <id> grants permanent approval directly in one step.
    await a.command(`approve ${bid}`);
    await b.command('pause');
    const sent = data(await a.tool('comms_message', { to: bid, subject: 'Design review', text: 'Inspect without editing; reply after tools.' }));
    assert.equal(sent.ok, true);
    await waitFor(async () => data(await b!.tool('comms_inspect', {})).data.waiting === 1);
    assert.equal(b.observed.length, 0, 'Pause prevented wake');
    assert.equal(b.dialogs.length, 0, 'no receiver confirmation');
    await new Promise(r => setTimeout(r, 200)); assert.equal(b.observed.length, 0, 'Pause held after approval');
    await b.command('resume'); await waitFor(() => b!.observed.length === 1 && b!.runtime.session.isIdle);
    assert.match(text(b.observed[0]), /Reply with respondTo:/);
    assert.doesNotMatch(text(b.observed[0]), /Grants no new mission/);
    const queue = data(await b.tool('comms_inspect', { message: sent.data.message.id })).data;
    assert.ok(queue.facts.some((f: any) => f.kind === 'posted'));
    assert.ok(queue.facts.some((f: any) => f.kind === 'saved'), 'observed native saved entry');
    const handle = queue.returnHandle;
    await b.runtime.session.prompt('human follow-up turn one');
    await b.runtime.session.prompt('human follow-up turn two');
    const reply = data(await b.tool('comms_message', { respondTo: handle, text: 'Findings after several turns and tool calls.' }));
    assert.equal(reply.ok, true); assert.equal(reply.data.message.replyTo, sent.data.message.id);
    await waitFor(() => a!.observed.some(messages => text(messages).includes('Findings after')));
    await a.runtime.session.waitForIdle();
    const inspected = data(await a.tool('comms_inspect', { message: sent.data.message.id })).data;
    assert.equal(inspected.responses.length, 1);
    // Draft at idle admission holds the full peer payload.
    b.draft('unsent human draft');
    const held = data(await a.tool('comms_message', { to: bid, subject: 'Draft boundary', text: 'held full payload' }));
    await new Promise(r => setTimeout(r, 350)); assert.equal(b.observed.length, 3);
    b.draft(''); await waitFor(() => b!.observed.length === 4 && b!.runtime.session.isIdle);
    assert.match(text(b.observed[3]), /held full payload/);
    // Several busy handbacks enter as one snapshot after already-pending native human input.
    b.hold(true);
    const busy = b.runtime.session.prompt('busy human work'); await waitFor(() => b!.observed.length === 5);
    await b.command('pause');
    await a.tool('comms_message', { to: bid, subject: 'Batch A', text: 'coherent finding A' });
    await a.tool('comms_message', { to: bid, subject: 'Batch B', text: 'coherent finding B' });
    await new Promise(r => setTimeout(r, 50));
    await b.runtime.session.prompt('pending human steering first', { streamingBehavior: 'steer' });
    await b.command('resume'); b.release(); await waitFor(() => b!.observed.length === 6);
    assert.match(text(b.observed[5]), /pending human steering first/);
    assert.doesNotMatch(text(b.observed[5]), /coherent finding A/);
    b.release(); await waitFor(() => b!.observed.length === 7);
    assert.match(text(b.observed[6]), /coherent finding A[\s\S]*coherent finding B/);
    await a.tool('comms_message', { to: bid, subject: 'Later C', text: 'later finding C' });
    await new Promise(r => setTimeout(r, 50)); b.release(); await waitFor(() => b!.observed.length === 8);
    assert.match(text(b.observed[7]), /later finding C/);
    b.hold(false); b.release(); await busy;
    const batchEntries = b.runtime.session.sessionManager.getEntries().filter(e => e.type === 'custom_message' && e.customType === 'comms_batch');
    assert.ok(batchEntries.some(e => (e.details as any).ids.length === 2));
    // Actual native Stop aborts current run; later peer traffic can wake it.
    b.hold(true); const run = b.runtime.session.prompt('human run to stop'); await waitFor(() => b!.observed.length === 9);
    const abort = b.runtime.session.abort(); b.release(); await abort; await run; b.hold(false);
    await a.tool('comms_message', { to: bid, subject: 'After Stop', text: 'later peer wake' });
    await waitFor(() => b!.observed.length === 10 && b!.runtime.session.isIdle);
    assert.match(text(b.observed[9]), /later peer wake/);
    await b.command('pause');
    await a.tool('comms_message', { to: bid, subject: 'Paused', text: 'buffered while paused' });
    await new Promise(r => setTimeout(r, 300)); assert.equal(b.observed.length, 10);
    await b.command('resume'); await waitFor(() => b!.observed.length === 11 && b!.runtime.session.isIdle);
    // Receive-only sessions reconnect themselves after their broker disappears.
    const brokerPid = Number(readFileSync(join(root, 'comms', 'broker.pid'), 'utf8'));
    process.kill(brokerPid, 'SIGTERM');
    await waitFor(() => a!.notifications.length > 0); // next check observes shared broker roster after backoff
    await new Promise(r => setTimeout(r, 1800));
    const afterRestart = data(await a.tool('comms_message', { to: bid, subject: 'After broker restart', text: 'receiver rejoined without a user tool call' }));
    assert.equal(afterRestart.ok, true);
    await waitFor(() => b!.runtime.session.isIdle && b!.observed.some(m => text(m).includes('receiver rejoined')));
    // Native /new carries durable approval forward, and switching back to originalPath retains approval + return handle!
    const originalPath = b.runtime.session.sessionFile!;
    await b.runtime.newSession(); const newid = b.id(); assert.notEqual(newid, bid);
    assert.ok(data(await b.tool('comms_peers', { view: 'known' })).data.items.some((p: any) => p.id === aid), '/new carries over durable approval');
    await b.runtime.switchSession(originalPath); assert.equal(b.id(), bid);
    assert.ok(data(await b.tool('comms_peers', { view: 'known' })).data.items.some((p: any) => p.id === aid), 'reopened saved session retains durable approval');
    assert.equal(data(await b.tool('comms_inspect', { message: sent.data.message.id })).data.returnHandle, handle, 'reopened saved session retains original reply handle');
    const refreshed = data(await a.tool('comms_message', { to: bid, subject: 'Same saved session', text: 'fresh live connection, same public address' }));
    assert.equal(refreshed.ok, true);
    await waitFor(() => b!.runtime.session.isIdle && b!.observed.some(m => text(m).includes('fresh live connection')));
    const leaf = b.runtime.session.sessionManager.getBranch().find(e => e.type === 'message' && e.message.role === 'user');
    assert.ok(leaf);
    await b.runtime.fork(leaf.id); assert.notEqual(b.id(), bid);
    assert.equal(data(await b.tool('comms_peers', { view: 'known' })).data.items.length, 0);
    assert.match(b.notifications.join('\n'), /One approval covers both directions of an exact session pair/);
    assert.equal(data(await a.tool('comms_inspect', { message: held.data.message.id })).ok, true);
  } finally {
    await b?.close(); await a?.close();
  }
});

test('nested ask hands structured output to its caller without banning composition or duplicate injection', async () => {
  const b = await participant('ask-nested-b');
  let nested: any;
  const a = await participant('ask-nested-a', true, [{ name: 'ask_via_caller', label: 'Caller', description: 'Fixture nested tool caller', parameters: Type.Object({}), execute: async (_id: string, _args: unknown, _signal: AbortSignal, _update: unknown, ctx: any) => {
    nested = await ctx.executeTool('comms_ask', { requests: [{ to: b.id(), subject: 'Nested', text: 'question' }], timeoutSeconds: 2 });
    assert.equal(nested.result.structuredContent.data.items[0].outcome, 'replied');
    return nested.result;
  } }]);
  try {
    a.confirm(true);
    b.responses([context => call('comms_message', { respondTo: text(context.messages).match(/Reply with respondTo: "([0-9a-f-]{36})"/)![1], text: 'NESTED_REPLY' }), fauxAssistantMessage('Done.')]);
    a.responses([call('ask_via_caller', {}), context => {
      assert.equal((text(context.messages).match(/NESTED_REPLY/g) ?? []).length, 1);
      return fauxAssistantMessage('Caller received a reply.');
    }]);
    await a.runtime.session.prompt('Ask through the caller.');
    assert.equal(a.runtime.session.agent.state.messages.filter(m => m.role === 'assistant').at(-1)?.stopReason, 'stop');
    assert.ok(nested); assert.equal(nested.isError, false);
    assert.equal(data(await a.tool('comms_inspect', { queue: 'self' })).data.items.length, 0);
    const reply = nested.result.structuredContent.data.items[0].reply;
    const evidence = data(await a.tool('comms_inspect', { message: reply })).data;
    assert.equal(evidence.message.text, 'NESTED_REPLY');
    assert.ok(evidence.facts.some((f: any) => f.kind === 'handed-off' && f.source === 'ask result handed to nested caller'));
    assert.ok(!evidence.facts.some((f: any) => f.kind === 'saved'), 'nested handoff is not a native saved child result');
    assert.equal(a.runtime.session.sessionManager.getEntries().filter(e => e.type === 'custom_message' && e.customType === 'comms_batch').length, 0);
    const savedPath = a.runtime.session.sessionFile!;
    await a.runtime.switchSession(savedPath);
    const resumed = data(await a.tool('comms_inspect', { message: reply })).data;
    assert.equal(resumed.intake, 'handed-off', 'nested result stays completed across native session reload');
    assert.equal(resumed.intakeSource, 'ask result handed to nested caller');
    assert.equal(resumed.admission, undefined, 'nested handoff is not a missing native admission');
    const overview = data(await a.tool('comms_inspect', {})).data;
    assert.equal(overview.waiting, 0);
    assert.deepEqual(overview.uncertainAdmission, [], 'no phantom pending result after restart');
  } finally { await b.close(); await a.close(); }
});

test('native overlapping asks to one peer correlate separate requests and return partial timeout', async () => {
  const a = await participant('ask-overlap-a'), b = await participant('ask-overlap-b');
  try {
    a.confirm(true); await a.command(`approve ${b.id()}`); await b.command('pause');
    const first = call('comms_ask', { requests: [{ to: b.id(), subject: 'First', text: 'first request' }], timeoutSeconds: .3 });
    const second = call('comms_ask', { requests: [{ to: b.id(), subject: 'Second', text: 'second request' }], timeoutSeconds: 1 });
    a.responses([{ ...first, content: [...first.content, ...second.content] }, fauxAssistantMessage('One missing, one replied.')]);
    const work = a.runtime.session.prompt('Ask independently.');
    await waitFor(async () => data(await b.tool('comms_inspect', { queue: 'self' })).data.items.length === 2);
    const incoming = data(await b.tool('comms_inspect', { queue: 'self' })).data.items;
    const secondRequest = incoming.find((item: any) => item.message.subject === 'Second');
    assert.equal(data(await b.tool('comms_message', { respondTo: secondRequest.returnHandle, text: 'SECOND_ONLY' })).ok, true);
    await work;
    const results = a.observed.at(-1)!.filter((m: any) => m.role === 'toolResult' && m.toolName === 'comms_ask');
    const items = results.flatMap((m: any) => m.details.data.items);
    assert.equal(items.find((item: any) => item.subject === 'First').outcome, 'timeout');
    assert.equal(items.find((item: any) => item.subject === 'Second').outcome, 'replied');
    const progress = data(await a.tool('comms_inspect', { requests: items.map((item: any) => item.request) })).data.responses;
    assert.equal(progress.find((r: any) => r.subject === 'First').outcome, 'no-reply-yet');
    assert.equal(progress.find((r: any) => r.subject === 'Second').outcome, 'reply-received');
  } finally { await b.close(); await a.close(); }
});

test('native serialized host: one ask dispatches all reviewers, returns full replies once and permits follow-ups', async () => {
  const a = await participant('ask-native-a'), b = await participant('ask-native-b'), c = await participant('ask-native-c'), d = await participant('ask-native-d');
  let release!: () => void; const bothDispatched = new Promise<void>(done => { release = done; });
  try {
    a.confirm(true); a.runtime.session.agent.toolExecution = 'sequential'; await d.command('pause');
    b.responses([async context => {
      await bothDispatched;
      return call('comms_message', { respondTo: text(context.messages).match(/Reply with respondTo: "([0-9a-f-]{36})"/)![1], text: 'B_ASK_FINDING' });
    }, fauxAssistantMessage('Done.')]);
    c.responses([context => {
      release();
      return call('comms_message', { respondTo: text(context.messages).match(/Reply with respondTo: "([0-9a-f-]{36})"/)![1], text: 'C_ASK_CLARIFICATION' });
    }, fauxAssistantMessage('Done.')]);
    a.responses([call('comms_ask', { requests: [{ to: b.id(), subject: 'Risk', text: 'review B' }, { to: c.id(), subject: 'Risk', text: 'review C' }, { to: d.id(), subject: 'Risk', text: 'review D' }, { to: randomUUID(), subject: 'Unavailable', text: 'cannot dispatch' }], timeoutSeconds: 2 }), context => {
      const result = lastResult(context, 'comms_ask');
      assert.deepEqual(result.data.items.map((item: any) => item.outcome), ['replied', 'replied', 'timeout', 'not-sent']);
      assert.equal((text(context.messages).match(/B_ASK_FINDING/g) ?? []).length, 1);
      assert.equal((text(context.messages).match(/C_ASK_CLARIFICATION/g) ?? []).length, 1);
      assert.match(text(context.messages), /Reply with respondTo/);
      return fauxAssistantMessage('B returned a finding; C needs clarification, not complete.');
    }]);
    await a.runtime.session.prompt('Ask all three reviewers.');
    assert.equal(a.runtime.session.agent.state.messages.filter(m => m.role === 'assistant').at(-1)?.stopReason, 'stop');
    await waitFor(() => b.runtime.session.isIdle && c.runtime.session.isIdle);
    const outbox = data(await a.tool('comms_inspect', { outbox: 'self' })).data.items;
    assert.equal(outbox.length, 3);
    assert.equal(data(await d.tool('comms_inspect', { queue: 'self' })).data.items.length, 1);
    assert.equal(data(await a.tool('comms_inspect', { queue: 'self' })).data.items.length, 0);
    assert.equal(a.runtime.session.sessionManager.getEntries().filter(e => e.type === 'custom_message' && e.customType === 'comms_batch').length, 0, 'ask replies must not also be unsolicited messages');
    const result = a.observed.at(-1)!.find((m: any) => m.role === 'toolResult' && m.toolName === 'comms_ask');
    const renderer = a.runtime.session.extensionRunner!.getToolDefinition('comms_ask')!.renderResult!;
    const rendered = renderer({ content: result.content, details: result.details } as any, { expanded: false } as any, { fg: (_: string, value: string) => value } as any);
    assert.match(rendered.render(120).join('\n'), /Reply received/);
    const response = data(await a.tool('comms_inspect', { message: outbox[0].responses[0] })).data;
    b.responses([fauxAssistantMessage('Useful follow-up received.')]);
    assert.equal(data(await a.tool('comms_message', { respondTo: response.returnHandle, text: 'Necessary correction, not courtesy.' })).ok, true);
    const progress = data(await a.tool('comms_inspect', { requests: outbox.map((e: any) => e.message.id) })).data.responses;
    assert.deepEqual(progress.map((p: any) => p.outcome), ['reply-received', 'reply-received', 'no-reply-yet']);
  } finally { release(); await d.close(); await c.close(); await b.close(); await a.close(); }
});

test('native ask interruption after result resolution retains reply and removes duplicate tool presentation', async () => {
  const a = await participant('ask-boundary-a'), b = await participant('ask-boundary-b');
  let interrupted = false;
  try {
    a.confirm(true);
    b.responses([context => call('comms_message', { respondTo: text(context.messages).match(/Reply with respondTo: "([0-9a-f-]{36})"/)![1], text: 'BOUNDARY_RETAINED_ANSWER' }), fauxAssistantMessage('Done.')]);
    a.responses([call('comms_ask', { requests: [{ to: b.id(), subject: 'Boundary', text: 'question' }], timeoutSeconds: 2 }), fauxAssistantMessage('must not run before interruption')]);
    const unsubscribe = a.runtime.session.subscribe(event => {
      if (event.type === 'tool_execution_end' && event.toolName === 'comms_ask' && !interrupted) {
        interrupted = true; a.draft('Human takes priority'); void a.runtime.session.abort();
      }
    });
    await a.runtime.session.prompt('Ask B.'); unsubscribe();
    assert.equal(interrupted, true);
    assert.equal(a.observed.length, 1, 'no model follow-up got the resolved result');
    const queued = data(await a.tool('comms_inspect', { queue: 'self' })).data.items;
    assert.equal(queued.length, 1); assert.equal(queued[0].message.text, 'BOUNDARY_RETAINED_ANSWER');
    a.responses([fauxAssistantMessage('Continue on human direction.'), fauxAssistantMessage('Retained answer received.')]);
    a.draft(''); await a.runtime.session.prompt('Continue now.');
    await waitFor(() => a.observed.some(messages => text(messages).includes('BOUNDARY_RETAINED_ANSWER')) && a.runtime.session.isIdle);
    const received = a.observed.filter(messages => text(messages).includes('BOUNDARY_RETAINED_ANSWER'));
    for (const messages of received) assert.equal((text(messages).match(/BOUNDARY_RETAINED_ANSWER/g) ?? []).length, 1);
    assert.equal(data(await a.tool('comms_inspect', { queue: 'self' })).data.items.length, 0);
  } finally { await b.close(); await a.close(); }
});

test('ask approvals exclude decision time; partial refusal, timeout and late replies remain independent', async () => {
  const a = await participant('ask-partial-a'), b = await participant('ask-partial-b'), c = await participant('ask-partial-c');
  const decisions: ((allow: boolean) => void)[] = [];
  try {
    // Choose one-by-one on the bulk prompt to verify individual partial refusal semantics.
    a.selectGrant((_title, choices) => choices.includes('Choose one by one') ? 'Choose one by one' : choices[0]);
    a.confirm(opts => new Promise(resolve => { decisions.push(resolve); opts?.signal?.addEventListener('abort', () => resolve(false), { once: true }); }));
    const started = a.tool('comms_ask', { requests: [{ to: b.id(), subject: 'Allowed', text: 'question' }, { to: c.id(), subject: 'Refused', text: 'question' }], timeoutSeconds: .1 });
    await waitFor(() => decisions.length === 1); await new Promise(r => setTimeout(r, 180));
    assert.equal(data(await a.tool('comms_inspect', { outbox: 'self' })).data.items.length, 0);
    decisions[0](true); await waitFor(() => decisions.length === 2);
    await new Promise(r => setTimeout(r, 180));
    const allowed = data(await a.tool('comms_inspect', { outbox: 'self' })).data.items[0];
    assert.equal(allowed.state, 'accepted');
    const releasedAt = Date.now(); decisions[1](false);
    const result = data(await started).data;
    assert.ok(Date.now() - releasedAt >= 70, 'sibling approval-dialog time is also excluded');
    assert.deepEqual(result.items.map((i: any) => i.outcome), ['timeout', 'not-sent']);
    assert.match(result.items[1].code, /CONTACT_NOT_APPROVED/);
    const request = data(await b.tool('comms_inspect', { message: result.items[0].request })).data;
    assert.equal(data(await b.tool('comms_message', { respondTo: request.returnHandle, text: 'LATE_USEFUL_REPLY' })).ok, true);
    await waitFor(() => a.observed.some(messages => text(messages).includes('LATE_USEFUL_REPLY')) && a.runtime.session.isIdle);
    assert.equal(c.observed.length, 0);
  } finally { decisions.forEach(resolve => resolve(false)); await c.close(); await b.close(); await a.close(); }
});

test('v0.7 Pi bulk approval: comms_ask to multiple unapproved peers opens ONE dialog and approves all peers together', async () => {
  const a = await participant('ask-bulk-a'), b = await participant('ask-bulk-b'), c = await participant('ask-bulk-c');
  try {
    a.selectGrant((_title, choices) => choices.find(ch => ch.startsWith('Allow all ')) ?? choices[0]);
    const asked = a.tool('comms_ask', {
      requests: [
        { to: b.id(), subject: 'Bulk Q1', text: 'Ping B' },
        { to: c.id(), subject: 'Bulk Q2', text: 'Ping C' },
      ],
      timeoutSeconds: 2,
    });
    await waitFor(() => b.observed.length === 1 && c.observed.length === 1, 3000);
    const bHandle = /respondTo: "([^"]+)"/.exec(text(b.observed[0]))?.[1];
    const cHandle = /respondTo: "([^"]+)"/.exec(text(c.observed[0]))?.[1];
    assert.ok(bHandle && cHandle, 'both peers must receive reusable return handles');
    assert.equal(data(await b.tool('comms_message', { respondTo: bHandle, text: 'REPLY_B' })).ok, true);
    assert.equal(data(await c.tool('comms_message', { respondTo: cHandle, text: 'REPLY_C' })).ok, true);
    const res = data(await asked).data;
    assert.deepEqual(res.items.map((i: any) => i.outcome), ['replied', 'replied']);
    assert.equal(a.selections.length, 1, 'must pop only ONE bulk dialog for the entire batch');
    assert.equal(a.dialogs.length, 0, 'must not spam individual per-peer dialogs after bulk approval');
  } finally { await c.close(); await b.close(); await a.close(); }
});

test('active ask ends promptly on Pause, peer revoke, stop and native session replacement', async () => {
  const a = await participant('ask-controls-a'), b = await participant('ask-controls-b');
  try {
    a.confirm(true);
    for (const control of ['pause', 'revoke', 'stop', 'switch'] as const) {
      const abort = new AbortController();
      const pending = a.tool('comms_ask', { requests: [{ to: b.id(), subject: control, text: 'question' }], timeoutSeconds: 60 }, abort.signal);
      await waitFor(async () => data(await a.tool('comms_inspect', { outbox: 'self' })).data.items.some((e: any) => e.message.subject === control));
      if (control === 'pause') await a.command('pause');
      else if (control === 'revoke') await a.command(`revoke ${b.id()}`);
      else if (control === 'stop') abort.abort();
      else await a.runtime.newSession();
      const result = await Promise.race([pending, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('local wait did not end')), 1500).unref())]);
      assert.equal(data(result).data.items[0].outcome, ({ pause: 'paused', revoke: 'revoked', stop: 'interrupted', switch: 'context-lost' })[control]);
      if (control === 'pause') await a.command('resume');
      if (control === 'revoke') await a.command(`approve ${b.id()}`);
    }
  } finally { await b.close(); await a.close(); }
});

test('F11: /comms approve Cancel or Esc does not revoke a peer or end an outstanding ask', async () => {
  const a = await participant('grant-only-a'), b = await participant('grant-only-b');
  try {
    a.confirm(true);
    await a.command(`approve ${b.id()}`);
    assert.ok(data(await a.tool('comms_peers', { view: 'known' })).data.items.some((peer: any) => peer.id === b.id()));

    let finished = false;
    const pending = a.tool('comms_ask', {
      requests: [{ to: b.id(), subject: 'Waiting for findings', text: 'Question still open' }],
      timeoutSeconds: 60,
    }).then(result => { finished = true; return result; });
    await waitFor(async () => data(await a.tool('comms_inspect', { outbox: 'self' }))
      .data.items.some((entry: any) => entry.message.subject === 'Waiting for findings'));

    // Re-running explicit /comms approve <id> never revokes an existing peer or ends a running ask.
    const beforeDialogs = a.dialogs.length;
    await a.command(`approve ${b.id()}`);
    assert.equal(a.dialogs.length, beforeDialogs, 'explicit /comms approve opens no redundant dialog');
    assert.ok(data(await a.tool('comms_peers', { view: 'known' })).data.items.some((peer: any) => peer.id === b.id()),
      're-approving leaves existing approval intact');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(finished, false, 'grant editing must not end the already-running ask');
    a.confirm(true);
    await a.command(`revoke ${b.id()}`);
    const ended = data(await pending).data.items[0];
    assert.equal(ended.outcome, 'revoked', 'the actual revoke command ends the outstanding ask');
    assert.equal(data(await a.tool('comms_peers', { view: 'known' })).data.items.some((peer: any) => peer.id === b.id()), false);
  } finally { await b.close(); await a.close(); }
});

test('ask retains unadmitted replies while a human revoke decision is open', async () => {
  const a = await participant('review-hold-a'), b = await participant('review-hold-b');
  let release: (() => void) | undefined;
  try {
    a.confirm(true);
    b.responses([context => call('comms_message', { respondTo: text(context.messages).match(/Reply with respondTo: "([0-9a-f-]{36})"/)![1], text: 'REVIEW_HELD_PAYLOAD' }), fauxAssistantMessage('Done.')]);
    a.responses([call('comms_ask', { requests: [{ to: b.id(), subject: 'Boundary', text: 'question' }], timeoutSeconds: 2 }), fauxAssistantMessage('continued')]);
    let inspection: Promise<unknown> | undefined;
    const unsubscribe = a.runtime.session.subscribe(event => {
      if (event.type === 'tool_execution_end' && event.toolName === 'comms_ask') {
        // Open the human picker dialog via bare /comms revoke after ask resolution, before its context handoff.
        a.selectGrant(() => new Promise(resolve => { release = () => resolve(undefined); }) as any);
        inspection = a.command('revoke');
      }
    });
    await a.runtime.session.prompt('Ask.'); unsubscribe();
    await waitFor(() => Boolean(release));
    assert.ok(release, 'human revoke picker dialog is open');
    const leaked = a.observed.slice(1).some(m => text(m).includes('REVIEW_HELD_PAYLOAD'));
    release?.(); await inspection;
    assert.equal(leaked, false, 'unadmitted ask payload must remain held during the human decision');
  } finally { release?.(); await b.close(); await a.close(); }
});

test('Issue #37 native extension: unreplaceable outdated broker preserves unverified PID notice in BROKER_OUTDATED and /comms status, then recovers', async () => {
  const commsDir = join(root, 'comms');
  mkdirSync(commsDir, { recursive: true });
  const pidPath = join(commsDir, 'broker.pid');
  const socketPath = getBrokerSocketPath();
  try { process.kill(Number(readFileSync(pidPath, 'utf8')), 'SIGTERM'); } catch {}
  await new Promise(resolve => setTimeout(resolve, 60));
  if (process.platform !== 'win32') rmSync(socketPath, { force: true });

  // Spawn an unrelated process named other-broker.js so command-line verification is actually exercised.
  const bystanderScript = join(root, 'other-broker.js');
  writeFileSync(bystanderScript, 'setInterval(() => {}, 1000);\n');
  let bystander: ChildProcess | undefined = spawn(process.execPath, [bystanderScript], { cwd: commsDir, stdio: 'ignore' });
  assert.ok(bystander.pid);
  writeFileSync(pidPath, String(bystander.pid));
  const outdatedServer = net.createServer(socket => {
    socket.on('data', createMessageReader((msg: any) => {
      if (msg.type === 'health') {
        writeMessage(socket, { type: 'health_ok', requestId: msg.requestId, protocol: 'pi-comms', version: 1 });
      } else if (msg.type === 'register') {
        writeMessage(socket, { type: 'registered', sessionId: msg.sessionId ?? randomUUID(), features: ['extension-bus-v1', 'exact-send-v1', 'owner-contact-v1'] });
      }
    }, () => socket.destroy()));
  });
  await new Promise<void>(resolve => outdatedServer.listen(socketPath, resolve));

  let a: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    a = await participant('outdated-broker-check');
    process.kill(bystander.pid, 0);
    const failed = data(await a.tool('comms_peers', {}));
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'BROKER_OUTDATED');
    assert.match(failed.error.message, new RegExp(`^BROKER_OUTDATED: running broker \\(unverified broker\\.pid ${bystander.pid}, version unreported \\(pre-0\\.1\\.11\\), pid-file timestamp 20`));
    assert.match(failed.error.message, /do not kill it blindly/);
    assert.doesNotMatch(failed.error.message, new RegExp(`kill ${bystander.pid}`));
    assert.match(failed.error.nextAction, /Restarting this session alone will not replace a broker held open by other sessions/);

    await a.command('status');
    const failedStatus = a.notifications.at(-1) ?? '';
    assert.match(failedStatus, /waiting · \d+ uncertain · BROKER_OUTDATED/);
    assert.match(failedStatus, new RegExp(`BROKER_OUTDATED: running broker \\(unverified broker\\.pid ${bystander.pid}`));

    await new Promise<void>(resolve => outdatedServer.close(() => resolve()));
    if (process.platform !== 'win32') rmSync(socketPath, { force: true });
    rmSync(pidPath, { force: true });

    const recovered = data(await a.tool('comms_peers', {}));
    assert.equal(recovered.ok, true);
    await a.command('status');
    assert.match(a.notifications.at(-1) ?? '', /Broker: .* \(pid \d+ · v\d+\.\d+\.\d+ · started 20/);
  } finally {
    try { outdatedServer.close(); } catch {}
    if (bystander && bystander.exitCode === null && bystander.signalCode === null) bystander.kill('SIGKILL');
    await a?.close();
  }
});



test('Issue #35 native extension: occupied incompatible socket keeps actionable user guidance and never replaces the listener', async () => {
  const dir = join(root, 'comms');
  const pidFile = join(dir, 'broker.pid');
  const socketFile = getBrokerSocketPath();
  mkdirSync(dir, { recursive: true });
  // Stop only this isolated test broker. A foreign listener with no PID
  // metadata is the important case; it must remain untouched.
  try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGTERM'); } catch {}
  await new Promise(resolve => setTimeout(resolve, 75));
  if (process.platform !== 'win32') rmSync(socketFile, { force: true });
  rmSync(pidFile, { force: true });

  const foreign = net.createServer(socket => {
    socket.on('error', () => undefined);
    socket.on('data', () => writeMessage(socket, {
      type: 'health_ok', requestId: 'wrong-request-id', protocol: 'other-protocol', version: 0,
    }));
  });
  await new Promise<void>((resolve, reject) => {
    foreign.once('error', reject);
    foreign.listen(socketFile, resolve);
  });
  let fixture: Awaited<ReturnType<typeof participant>> | undefined;
  try {
    fixture = await participant('occupied-broker-native');
    const failed = data(await fixture.tool('comms_peers', {}));
    assert.equal(failed.ok, false);
    assert.equal(failed.error.code, 'BROKER_ENDPOINT_OCCUPIED');
    assert.match(failed.error.message, /BROKER_ENDPOINT_OCCUPIED:.*pi-comms endpoint/);
    assert.match(failed.error.message, /existing socket was not removed/i);
    assert.match(failed.error.nextAction, /inspect.*listener/i);
    await fixture.command('status');
    const status = fixture.notifications.at(-1) ?? '';
    assert.match(status, /BROKER_ENDPOINT_OCCUPIED/);
    assert.match(status, /existing socket was not removed/i);
    assert.equal(foreign.listening, true, 'the foreign listener must still own its socket');
    assert.equal(existsSync(pidFile), false, 'no broker PID file should be claimed');
  } finally {
    await fixture?.close();
    await new Promise<void>(resolve => foreign.close(() => resolve()));
    if (process.platform !== 'win32') rmSync(socketFile, { force: true });
    rmSync(pidFile, { force: true });
  }
});

test('F12 installed Pi: remembered exact offline mail survives broker restart and stays held by saved Pause', async () => {
  const a = await participant('f12-installed-sender'), b = await participant('f12-installed-receiver');
  try {
    await a.runtime.session.prompt('Initialize saved sender');
    await b.runtime.session.prompt('Initialize saved receiver');
    const originalId = b.id(), originalFile = b.runtime.session.sessionFile!;
    assert.ok(originalFile, 'receiver has a real saved session file');
    a.confirm(true); a.remember(true);
    const warm = data(await a.tool('comms_message', { to: originalId, subject: 'Warm pair', text: 'F12_WARM' }));
    assert.equal(warm.ok, true);
    await waitFor(() => b.observed.some(messages => text(messages).includes('F12_WARM')));
    await b.command('pause');
    const modelCallsBefore = b.observed.length;
    await b.runtime.newSession();
    assert.notEqual(b.id(), originalId);
    const sent = data(await a.tool('comms_message', {
      to: originalId, subject: 'Offline review result', text: 'F12_EXACT_SAVED_MAIL',
    }));
    assert.equal(sent.ok, true, JSON.stringify(sent.error));
    assert.equal(sent.data.delivery, 'queued');
    const mid = sent.data.message.id;
    // A blocking ask to the same offline peer must fail on its own, never enter
    // the durable mailbox or create a restored waiter.
    const offlineAsk = data(await a.tool('comms_ask', {
      requests: [{ to: originalId, subject: 'Unqueued ask', text: 'F12_DO_NOT_QUEUE_ASK' }],
      timeoutSeconds: 0.2,
    }));
    assert.equal(offlineAsk.ok, true);
    assert.notEqual(offlineAsk.data.items[0].outcome, 'replied');
    assert.notEqual(offlineAsk.data.items[0].outcome, 'timeout', 'offline ask is unavailable, not a queued wait');
    assert.equal(JSON.parse(readFileSync(join(root,'comms','mailbox.json'),'utf8')).pending.length, 1,
      'only the asynchronous message was accepted offline');
    assert.equal(b.observed.length, modelCallsBefore, 'replacement session does not receive old exact-ID mail');

    const brokerPid = Number(readFileSync(join(root, 'comms', 'broker.pid'), 'utf8'));
    process.kill(brokerPid, 'SIGTERM');
    await b.runtime.switchSession(originalFile);
    assert.equal(b.id(), originalId, 'returns to original saved session');
    await waitFor(async () => {
      const item = data(await b.tool('comms_inspect', { message: mid }));
      return item.ok && item.data.record.state === 'saved';
    });
    const incoming = data(await b.tool('comms_inspect', { message: mid })).data;
    assert.equal(incoming.intake, 'waiting', 'saved Pause holds native model admission');
    assert.equal(b.observed.length, modelCallsBefore, 'no model wake while paused');
    await waitFor(async () => {
      const item = data(await a.tool('comms_inspect', { message: mid }));
      return item.ok && item.data.brokerDelivery?.state === 'receiver_recorded';
    });
    await b.command('resume');
    await waitFor(() => b.observed.some(messages => text(messages).includes('F12_EXACT_SAVED_MAIL')));
    const inspected = data(await b.tool('comms_inspect', { message: mid })).data;
    assert.ok(inspected.facts.some((f: any) => f.kind === 'saved'), 'native save is distinct from model posting');
  } finally {
    await b.close(); await a.close();
  }
});

test('F12 native: recovery-held receiver stops appearing online; approved async mail goes to broker disk', async () => {
  const a = await participant('f12-hold-sender');
  const b = await participant('f12-hold-receiver');
  let file = '', before = '';
  try {
    await a.runtime.session.prompt('Save sender for an interrupted review');
    await b.runtime.session.prompt('Save reviewer before storage failure');
    a.confirm(true); a.remember(false);
    await a.command(`approve ${b.id()}`);
    await b.command('pause');
    const bid = b.id();
    file = b.runtime.session.sessionFile!;
    before = readFileSync(file, 'utf8');
    appendFileSync(file, '{INVALID_NATIVE_JSON\n');
    const held = data(await b.tool('comms_inspect', {}));
    assert.equal(held.data.recovery.state, 'blocked');
    await waitFor(async () => {
      const roster = data(await a.tool('comms_peers', { view: 'all' }));
      return roster.ok && roster.data.items.find((p: any) => p.id === bid)?.presence === 'offline';
    });
    const known = data(await a.tool('comms_peers', { view: 'known' })).data.items.find((p: any) => p.id === bid);
    assert.ok(known?.approved, 'a blocked receiver is a socket loss, not a Pi runtime exit');
    const sent = data(await a.tool('comms_message', {
      to: bid, subject: 'Findings after reviewer held', text: 'F12_MUST_SAVE_TO_BROKER_NOT_DROP',
    }));
    assert.equal(sent.ok, true, JSON.stringify(sent.error));
    assert.equal(sent.data.delivery, 'queued');
    const saved = JSON.parse(readFileSync(join(root, 'comms', 'mailbox.json'), 'utf8'));
    assert.ok(saved.pending.some((x: any) => x.message.id === sent.data.message.id),
      'the exact payload must be persisted at the broker while receiver storage is blocked');
  } finally {
    if (file && before) writeFileSync(file, before);
    await b.close(); await a.close();
  }
});

test('F12 native: known older live peer gets PEER_OUTDATED before any owner contact approval', async () => {
  const a = await participant('f12-old-peer-approval');
  const old = new IntercomClient(); old.on('error', () => undefined);
  const oldId = randomUUID();
  try {
    await old.connect({ name: 'F11-only colleague', cwd: root, model: 'legacy',
      pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(),
      pairConsentV1: true, runtimeId: randomUUID() }, oldId);
    a.confirm(true);
    const before = a.dialogs.length;
    const sent = data(await a.tool('comms_message', {
      to: oldId, subject: 'No wasted approval', text: 'Old protocol cannot accept F12',
    }));
    assert.equal(sent.error.code, 'PEER_OUTDATED');
    assert.equal(a.dialogs.length, before, 'unsupported peer must not consume a first-contact prompt');
    await a.command(`approve ${oldId}`);
    assert.match(a.notifications.at(-1) ?? '', /PEER_OUTDATED/);
    assert.equal(a.dialogs.length, before, 'explicit approve must reject before opening the owner dialog');
    await assert.rejects(old.decidePair(a.id(), 'remembered', 'Unsupported pair'), /PEER_OUTDATED/);
  } finally {
    await old.disconnect().catch(() => undefined); await a.close();
  }
});

test('F12 installed Pi: inspecting live sends and live asks never invents broker-mail unknown', async () => {
  const a = await participant('f12-inspect-live-sender');
  const b = await participant('f12-inspect-live-receiver');
  try {
    a.confirm(true);
    await a.command(`approve ${b.id()}`);
    await b.command('pause');
    const sent = data(await a.tool('comms_message', {
      to: b.id(), subject: 'Live only review', text: 'normal socket delivery',
    }));
    assert.equal(sent.ok, true);
    assert.equal(sent.data.delivery, 'socket_delivered');
    const id = sent.data.message.id;
    const inspected = data(await a.tool('comms_inspect', { message: id })).data;
    assert.equal(inspected.brokerDelivery, undefined);
    const rows = data(await a.tool('comms_inspect', { requests: [id] })).data.responses;
    assert.equal(rows[0].brokerDelivery, undefined,
      'normal socket delivery is not unknown offline mail');
    const outbox = data(await a.tool('comms_inspect', { outbox: 'self' })).data.items;
    assert.equal(outbox.find((item: any) => item.message.id === id)?.brokerDelivery, undefined);
    const ask = data(await a.tool('comms_ask', {
      requests: [{ to: b.id(), subject: 'Live ask', text: 'wait briefly' }],
      timeoutSeconds: 0.1,
    }));
    assert.equal(ask.ok, true);
    const askId = ask.data.items[0].request;
    assert.ok(askId);
    assert.equal(data(await a.tool('comms_inspect', { requests: [askId] })).data.responses[0].brokerDelivery,
      undefined, 'live first-reply waiter never creates an offline-mail status');
  } finally {
    await b.close(); await a.close();
  }
});
