// Desktop: ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" test/rewrite-installed-host.test.mjs
// Does not boot a profile or open a socket. Its sole model adapter is in process.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { decodeSessionBuffer } from '../lib/excise.js';

const cli = process.env.DSH_INSTALL_DIR;
const desktopWithoutAsar = /[\\/]app\.asar[\\/]/i.test(cli ?? '') && !process.versions.electron;
const entry = new URL('../lib/index.js', import.meta.url).href;

async function fixture(t, { exact = false, native = false, legacyFlag = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'sk-rewrite-host-'));
  const oldHome = process.env.DSH_HOME;
  const oldInstall = process.env.DSH_INSTALL_DIR;
  process.env.DSH_HOME = home;
  if (process.versions.electron) delete process.env.DSH_INSTALL_DIR;
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    if (oldInstall !== undefined) process.env.DSH_INSTALL_DIR = oldInstall;
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(join(home, 'storages'));
  // Match Desktop's legacy-off state by default; strict routes must work there.
  if (legacyFlag !== null) writeFileSync(join(home, 'storages', 'dsh_session_kit_physical_excise.json'), JSON.stringify({ enabled: legacyFlag }));
  const host = createRequire(join(cli, 'package.json'));
  const pkg = name => host(`@deepseek-ai/${name}`);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(new URL('../lib/', import.meta.url).href) &&
          (specifier.startsWith('@deepseek-ai/') || specifier === 'zod')) {
        return next(pathToFileURL(host.resolve(specifier)).href, context);
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url !== entry) return next(url, context);
      // Expose only unexported HTTP handlers for invocation; their bodies are unchanged.
      return { format: 'module', shortCircuit: true, source: readFileSync(new URL(url), 'utf8') +
        '\nexport { handleTurnsDelTurn, handleEditRegenerateTurnsByTurn };\n' };
    },
  });
  const { handleTurnsDelTurn, handleEditRegenerateTurnsByTurn, installPhysicalExcisionService } = await import(entry);
  t.after(() => hook.deregister());
  const { Context } = pkg('cordis');
  const ctx = new Context();
  const fibers = [];
  async function mount(plugin, config) {
    const fiber = ctx.plugin(plugin, config);
    fibers.push(fiber);
    await fiber.await();
  }
  // Register root cleanup before filesystem cleanup executes.
  const disposeHost = async () => {
    for (const fiber of fibers.reverse()) await fiber.dispose();
  };
  try {
    await mount(pkg('dsh-session').SessionStore);
    await mount(pkg('dsh-session-projection').SessionProjectionRegistry);
    await mount(pkg('dsh-agent').AgentRegistry);
    await mount(pkg('dsh-system-prompt').SystemPrompt);
    await mount(pkg('dsh-llm').LlmRuntime);
    await mount(pkg('dsh-tools').ToolsService);
    await mount(pkg('dsh-tool-executor-native'));
    await mount(pkg('dsh-session-persistence-jsonl'), { root: join(home, 'sessions'), compression: 'zstd' });
    await mount(pkg('dsh-agent-loop').AgentLoop, { agents: [] });
    const routes = new Map();
    if (exact) {
      await mount({ name: 'sk-excision-fixture', inject: ['sessions', 'agents', 'sessionPersistence'],
        apply(ctx) { installPhysicalExcisionService(ctx); } });
      await mount({ name: 'http-capture-fixture', apply(ctx) {
        ctx.provide('webServer', { register({ path, handler }) {
          routes.set(path, handler);
          return () => routes.delete(path);
        } });
      } });
      await mount(await import('../../dsh-delete-turn/src/index.js'));
    }
    const id = `session-${randomUUID()}`;
    const requests = [];
    class OfflineAdapter extends (pkg('dsh-llm').LlmAdapter) {
      async *stream(options) {
        requests.push(options.messages);
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'SYNTHETIC-OFFLINE-ANSWER' };
        yield { type: 'block-end', index: 0, block: text('SYNTHETIC-OFFLINE-ANSWER')[0] };
        yield { type: 'finish', reason: 'stop' };
      }
    }
    const releaseAdapter = ctx.llm.registerAdapter(['fixture'], new OfflineAdapter());
    t.after(releaseAdapter);
    const agentOptions = { provider: 'fixture', model: 'offline' };
    let handle = await ctx.agentLoop.createAgent(ctx, {
      sessionId: id, seed: native ? undefined : history(exact), meta: { cwd: home }, agentOptions,
    });
    const reopen = async () => {
      const oldSession = handle.agent.session;
      await handle.dispose();
      handle = await ctx.agentLoop.resume(ctx, { resumeSessionId: id, agentOptions });
      assert.notEqual(handle.agent.session, oldSession);
      return handle.agent;
    };
    return { ctx, agent: handle.agent, requests, routes, reopen,
      dispose: async () => { try { await handle.dispose(); } finally { await disposeHost(); } },
      handleTurnsDelTurn, handleEditRegenerateTurnsByTurn, Session: pkg('dsh-session').Session };
  } catch (error) {
    await disposeHost();
    throw error;
  }
}

const text = text => [{ type: 'text', text }];
function history(exact) {
  const rows = [];
  const add = (type, data, surfaceOp) => rows.push({ type, data, seq: rows.length, time: 1764000000000 + rows.length,
    ...surfaceOp && { surfaceOp } });
  add('model/selection', { provider: 'fixture', model: 'offline' });
  add('agent-preset/selected', { agentPreset: 'synthetic-test-preset' });
  for (let turn = 1; turn <= 3; turn++) {
    const prompt = { role: 'user', id: `prompt-${turn}`, source: { kind: 'user' }, content: text(`SYNTHETIC-ORIGINAL-${turn}`) };
    add('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 0, inserted: [prompt] });
    add('turn/start', { turn });
    add('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] });
    add('step/start', { turn, step: 1 });
    if (turn === 1) {
      add('system/message', { turn, step: 1, message: { role: 'system', id: 'system-fixture', source: { kind: 'system-prompt' }, content: text('synthetic system') } }, 'append');
      add('request/header', { turn, step: 1, header: { config: { provider: 'fixture', model: 'offline' } }, reason: 'initial' });
    }
    add('user/message', { turn, step: 1, ...prompt }, 'append');
    if (exact && turn === 3) {
      // Standalone user surface row has no inbox lineage; deletion of an inbox-backed prompt must refuse.
      add('user/message', { turn, step: 1, role: 'user', id: 'standalone-3', source: { kind: 'user' },
        content: text('SYNTHETIC-STANDALONE-3') }, 'append');
    }
    const answer = (step, id, contents) => add('assistant/message', { turn, step, message: {
      role: 'assistant', id, source: { kind: 'model', provider: 'fixture', model: 'offline' }, content: text(contents),
    }, stream: [] }, 'append');
    if (exact && turn === 2) {
      add('assistant/attempt', { turn, step: 1, stream: [{ type: 'text-delta', index: 0, text: 'SYNTHETIC-ATTEMPT-2' }] });
    }
    answer(1, `answer-${turn}`, `SYNTHETIC-ANSWER-${turn}`);
    add('step/end', { turn, step: 1 });
    if (exact && turn === 2) {
      add('step/start', { turn, step: 2 });
      answer(2, 'answer-2-step-2', 'SYNTHETIC-SECOND-STEP-2');
      add('step/end', { turn, step: 2 });
    }
    add('turn/end', { turn, ...(exact && { reason: { kind: 'completed' } }) });
  }
  return rows;
}

async function invoke(handler, ctx, input) {
  const req = Readable.from([Buffer.from(JSON.stringify(input))]);
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  let status, body;
  await handler(ctx, req, { writeHead(code) { status = code; }, end(value) { body = value; } }, true);
  return { status, body: JSON.parse(String(body)) };
}

const installedOnly = { skip: !cli || desktopWithoutAsar ? 'Requires installed DSH runtime (Desktop: Electron in Node mode)' : false };

async function invokeDt(routes, method, path, input) {
  const url = new URL(path, 'http://localhost');
  const req = Readable.from(input ? [Buffer.from(JSON.stringify(input))] : []);
  req.method = method;
  req.url = url.pathname + url.search;
  req.headers = { host: 'localhost', 'content-type': 'application/json' };
  req.socket = { remoteAddress: '127.0.0.1' };
  let status, body;
  const handler = routes.get(url.pathname);
  assert.equal(typeof handler, 'function', `missing route ${url.pathname}`);
  await handler(req, { writeHead(code) { status = code; }, end(value) { body = value; } });
  return { status, body: JSON.parse(String(body)) };
}

for (const [mode, id, removedMarkers] of [
  ['reply', 'answer-2', ['ANSWER-2', 'ATTEMPT-2', 'SECOND-STEP-2']],
  ['step', 'answer-2', ['ANSWER-2', 'ATTEMPT-2']],
  ['message', 'standalone-3', ['STANDALONE-3']],
  ['message', 'prompt-3', ['ORIGINAL-3', 'ORIGINAL-3', 'QUEUE-CONSUME-3']],
]) {
  test(`installed host: DT physical-only ${mode} via HTTP handlers and SK exact`, installedOnly, async t => {
    const { ctx, agent, dispose, routes, Session } = await fixture(t, { exact: true });
    try {
      const session = agent.session;
      assert.equal(ctx.get('sessionPhysicalExcision')?.version, 1);
      assert.equal(await ctx.sessions.flush(session), true);
      const file = ctx.sessionPersistence.locate(session.header).path;
      const beforeBytes = readFileSync(file);
      const beforeEvents = session.snapshotEvents();
      const stateRoute = `/dsh-delete-turn/state?sessionId=${session.id}`;
      const deleteRoute = '/dsh-delete-turn/delete-physical';
      const state = await invokeDt(routes, 'GET', stateRoute);
      assert.equal(state.status, 200, JSON.stringify(state));
      assert.match(state.body.physicalRevision, /^[a-f0-9]{64}$/);
      const target = { sessionId: session.id, revision: state.body.physicalRevision,
        mode, messageId: id, seq: state.body.ids[id] };
      assert(Number.isSafeInteger(target.seq));
      const stale = await invokeDt(routes, 'POST', deleteRoute, { ...target, revision: '0'.repeat(64) });
      assert.equal(stale.status, 409, JSON.stringify(stale));
      assert.equal(stale.body.code, 'stale');
      assert.deepEqual(readFileSync(file), beforeBytes);
      assert.deepEqual(session.snapshotEvents(), beforeEvents);
      const deletion = await invokeDt(routes, 'POST', deleteRoute, target);
      assert.equal(deletion.status, 200, JSON.stringify(deletion));
      assert.equal(deletion.body.physical.ok, true);
      const { rows, header } = decodeSessionBuffer(readFileSync(file));
      assert.deepEqual(rows, session.snapshotEvents());
      const removed = new Set(removedMarkers.map(marker => `SYNTHETIC-${marker}`));
      const picked = row => [...removed].some(marker => JSON.stringify(row).includes(marker)) ||
        (id === 'prompt-3' && row.type === 'agent/inbox/spliced' && row.seq === target.seq - 2 && row.data.removedCount === 1);
      assert.equal(beforeEvents.filter(picked).length, removedMarkers.length);
      if (mode === 'reply') {
        // A reply removal takes the whole turn body (brackets, steps, its inbox
        // pair) and keeps the prompt; the writer renumbers later turns.
        assert.equal(rows.filter(row => row.type === 'turn/start').length,
          beforeEvents.filter(row => row.type === 'turn/start').length - 1);
        assert.ok(JSON.stringify(rows).includes(id === 'prompt-3' ? 'prompt-2' : 'prompt-2'));
        const joined = JSON.stringify(rows);
        for (const marker of removed) assert.ok(!joined.includes(marker), `durable JSON retained ${marker}`);
      } else {
        const expectedRows = beforeEvents.filter(row => !picked(row)).map((row, seq) => ({ ...row, seq }));
        assert.deepEqual(rows, expectedRows);
      }
      assert.deepEqual(Session.fromRestore(session.id, rows, header, 0, 'detached', []).surface.nodes, session.surface.nodes);
      assert.deepEqual(agent.phase, { kind: 'idle', lastTurn: mode === 'reply' ? 2 : 3 });
      const nextState = await invokeDt(routes, 'GET', stateRoute);
      assert.equal(nextState.status, 200, JSON.stringify(nextState));
      assert.notEqual(nextState.body.physicalRevision, target.revision);
      assert.equal(nextState.body.ids[id], undefined);
      const rewrittenBytes = readFileSync(file);
      const reuse = await invokeDt(routes, 'POST', deleteRoute, target);
      assert.equal(reuse.status, 409, JSON.stringify(reuse));
      assert.equal(reuse.body.code, 'stale');
      assert.deepEqual(readFileSync(file), rewrittenBytes);
    } finally {
      await dispose();
    }
  });
}

test('installed host: native composer prompt only, no placeholder on cold reopen', installedOnly, async t => {
  const { ctx, agent, routes, reopen, dispose, requests } = await fixture(t, { exact: true, native: true });
  const marker = 'NATIVE-FIXTURE-ONLY-REMOVE-THIS';
  const session = agent.session;
  try {
    for (const [id, input] of [['keep-before', 'NATIVE-FIXTURE-BEFORE'], ['delete-only', marker], ['keep-after', 'NATIVE-FIXTURE-AFTER']]) {
      agent.followup({ id, role: 'user', content: text(input), source: { kind: 'user', rpcId: `fixture-rpc-${id}` } });
      await agent.whenIdle();
    }
    assert.equal(requests.length, 3);
    assert.equal(await ctx.sessions.flush(session), true);
    const file = ctx.sessionPersistence.locate(session.header).path;
    const stateRoute = `/dsh-delete-turn/state?sessionId=${session.id}`;
    const state = await invokeDt(routes, 'GET', stateRoute);
    const target = { sessionId: session.id, revision: state.body.physicalRevision,
      mode: 'message', messageId: 'delete-only', seq: state.body.ids['delete-only'] };
    const before = decodeSessionBuffer(readFileSync(file)).rows;
    const insert = before.find(e => e.type === 'agent/inbox/spliced' && e.data.inserted.some(m => m.id === target.messageId));
    const consume = before.find(e => e.type === 'agent/inbox/spliced' && e.seq > insert?.seq && e.data.removedCount === 1);
    assert.equal(before[target.seq]?.type, 'user/message');
    assert.ok(insert.seq < consume.seq && consume.seq < target.seq);
    const deletion = await invokeDt(routes, 'POST', '/dsh-delete-turn/delete-physical', target);
    const exact = new Set([insert.seq, consume.seq, target.seq]);
    const expected = before.filter(e => !exact.has(e.seq)).map((e, seq) => ({ ...e, seq }));
    const stored = decodeSessionBuffer(readFileSync(file)).rows;
    assert.deepEqual(stored, expected);
    assert.equal(deletion.status, 200, JSON.stringify(deletion));
    assert.equal(expected.length, before.length - 3);
    assert.ok(!JSON.stringify(stored).includes(marker));
    const cold = await reopen();
    assert.deepEqual(cold.phase, { kind: 'idle', lastTurn: 3 });
    assert.equal(cold.inbox.hasPending, false);
    const messages = cold.session.deriveMessages().filter(m => m.role === 'user' || m.role === 'assistant');
    assert.deepEqual(messages.map(m => [m.role, m.content]), [
      ['user', text('NATIVE-FIXTURE-BEFORE')], ['assistant', text('SYNTHETIC-OFFLINE-ANSWER')],
      ['assistant', text('SYNTHETIC-OFFLINE-ANSWER')],
      ['user', text('NATIVE-FIXTURE-AFTER')], ['assistant', text('SYNTHETIC-OFFLINE-ANSWER')],
    ]);
    assert.deepEqual(cold.session.snapshotEvents().slice(0, stored.length), stored);
    assert.ok(!JSON.stringify(cold.session.snapshotEvents()).includes(marker));
    const newState = await invokeDt(routes, 'GET', stateRoute);
    assert.equal(newState.status, 200, JSON.stringify(newState));
    assert.equal(newState.body.ids[target.messageId], undefined);
  } finally {
    await dispose();
  }
});

for (const [edit, turn] of [[false, 2], [true, 2], [false, 1], [true, 1]]) {
  test(`installed host: physical-only ${edit ? 'edit and replay' : 'suffix recall'} from turn ${turn}`, { skip: !cli || desktopWithoutAsar ? 'Requires installed DSH runtime (Desktop: Electron in Node mode)' : false }, async t => {
    const { ctx, agent, requests, dispose, Session, handleTurnsDelTurn, handleEditRegenerateTurnsByTurn } = await fixture(t, { legacyFlag: null });
    try {
      const session = agent.session;
      const promptId = `prompt-${turn}`;
      const input = { sessionId: session.id, turn, promptId,
        promptSeq: session.log.find(e => e.type === 'user/message' && e.data.id === promptId).seq,
        physicalOnly: true, operationId: 'rewrite-fixture-0001', text: 'SYNTHETIC-EDITED-REPLAY' };
      assert.equal(await ctx.sessions.flush(session), true);
      const file = ctx.sessionPersistence.locate(session.header).path;
      const original = readFileSync(file);
      const handler = edit ? handleEditRegenerateTurnsByTurn : handleTurnsDelTurn;
      const stale = await invoke(handler, ctx, { ...input, promptId: 'obsolete-id' });
      assert.equal(stale.body.error.code, 'TARGET_NOT_FOUND', JSON.stringify(stale));
      assert.deepEqual(readFileSync(file), original);
      const driverErrors = [];
      t.after(ctx.on('agent/error', (...args) => driverErrors.push(args)));
      const result = await invoke(handler, ctx, input);
      assert.equal(result.status, 200, JSON.stringify(result));
      assert.equal((edit ? result.body.value.deletion : result.body.value).physical.ok, true);
      await agent.whenIdle();
      assert.equal(await ctx.sessions.flush(session), true);
      const { rows, header } = decodeSessionBuffer(readFileSync(file));
      assert.deepEqual(rows, session.snapshotEvents());
      assert.ok(rows.every((e, i) => e.seq === i));
      assert.equal(Session.fromRestore(session.id, rows, header, 0, 'detached', []).id, session.id);
      const removedText = new RegExp(`SYNTHETIC-(?:ORIGINAL|ANSWER)-[${turn === 1 ? '123' : '23'}]`);
      assert.doesNotMatch(JSON.stringify(rows), removedText);
      if (turn === 2) assert.match(JSON.stringify(rows), /SYNTHETIC-ORIGINAL-1/);
      assert.deepEqual(rows.find(e => e.type === 'model/selection')?.data, { provider: 'fixture', model: 'offline' });
      assert.deepEqual(rows.find(e => e.type === 'agent-preset/selected')?.data, { agentPreset: 'synthetic-test-preset' });
      assert.deepEqual(agent.model.current(), { provider: 'fixture', model: 'offline' });
      assert.equal(agent.phase.kind, 'idle');
      if (edit) {
        const details = driverErrors.flatMap(args => args.map(x => x?.error?.stack ?? x?.stack).filter(Boolean));
        assert.equal(agent.phase.lastTurn, turn, `${JSON.stringify(details)} rows=${JSON.stringify(rows.slice(-3))}`);
        assert.match(JSON.stringify(rows), /SYNTHETIC-EDITED-REPLAY/);
        assert.match(JSON.stringify(rows), /SYNTHETIC-OFFLINE-ANSWER/);
        assert.equal(requests.length, 1);
        assert.match(JSON.stringify(requests[0]), /SYNTHETIC-EDITED-REPLAY/);
        assert.doesNotMatch(JSON.stringify(requests[0]), removedText);
      } else {
        assert.equal(requests.length, 0);
        assert.equal(agent.phase.lastTurn, turn - 1);
      }
      assert.deepEqual(rows.filter(e => e.type === 'turn/start').map(e => e.data.turn),
        Array.from({ length: edit ? turn : turn - 1 }, (_, i) => i + 1));
    } finally {
      await dispose();
    }
  });
}
