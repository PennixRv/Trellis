import { test } from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { validate, perform, verifyDaemonInfo, verifyReadyDaemonInstance, verifyLifecyclePolicy, lifecyclePolicy, localOwnerEndpoint, backgroundInventory, encodeResponse, MAX_BYTES, verifyLocalTarget } from '../src/adapter.js';

const ATTEMPT = 'a'.repeat(32);
const nativeLabels = { 'trellis.attempt': ATTEMPT };
const request = (operation, payload) => ({ version: 1, operation, attempt_id: ATTEMPT, binding_revision: 'b'.repeat(64), daemon_selector: {}, payload });

test('native status selects only the same local owner endpoint without falling back after denial or drift', () => {
  const instance = { pid: 123, startedAt: '2026-12-30T00:00:00Z', serverId: 'server', hostname: 'host', listen: '127.0.0.1:6767' };
  const status = { ...instance, home: '/owned', localDaemon: 'running', connectedDaemon: 'reachable',
    ownerEndpoint: '/run/user/1000/paseo/owned.sock' };
  const run = (command, args) => {
    assert.equal(command, 'paseo');
    assert.deepEqual(args, ['status', '--home', '/owned', '--json']);
    return { status: 0, stdout: JSON.stringify(status) };
  };
  assert.equal(localOwnerEndpoint('/owned', instance, run), status.ownerEndpoint);
  assert.equal(localOwnerEndpoint('/owned', instance, () => ({ error: { code: 'ENOENT' } })), undefined);
  assert.throws(() => localOwnerEndpoint('/owned', instance, () => ({
    status: 1, stdout: '{"error":{"code":"PAIRING_REQUIRED"}}',
  })), { category: 'unauthorized' });
  for (const field of ['pid', 'startedAt', 'serverId', 'hostname', 'listen', 'home']) {
    const changed = { ...status, [field]: field === 'pid' ? 124 : 'different' };
    assert.throws(() => localOwnerEndpoint('/owned', instance, () => ({
      status: 0, stdout: JSON.stringify(changed),
    })), { category: 'identity_mismatch' });
  }
  delete status.ownerEndpoint;
  assert.equal(localOwnerEndpoint('/owned', instance, run), undefined);
  status.ownerEndpoint = 'wss://remote.invalid';
  assert.throws(() => localOwnerEndpoint('/owned', instance, run), { category: 'unsupported' });
});

test('installed Lifecycle policy survives a missing PATH command without weakening standalone use', () => {
  const home = mkdtempSync(join(tmpdir(), 'adapter-lifecycle-'));
  try {
    const policy = { schema_version: 1, instance_policy: 'single', enabled: true, home };
    const absent = () => ({ error: { code: 'ENOENT' } });
    assert.equal(lifecyclePolicy(home, absent, home), null);
    const release = join(home, '.local/share/pennix-lifecycle/releases/0.3.115/pennix');
    const bin = join(home, '.local/bin');
    mkdirSync(dirname(release), { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(release, '# fixture launcher\n', { mode: 0o700 });
    symlinkSync(release, join(bin, 'pennix'));
    const read = command => {
      assert.equal(command, release);
      return { status: 0, stdout: JSON.stringify(policy) };
    };
    assert.deepEqual(lifecyclePolicy(home, read, home), policy);
    assert.throws(() => lifecyclePolicy(home, absent, home), { category: 'unsupported' });
    policy.enabled = false;
    assert.throws(() => lifecyclePolicy(home, read, home), { category: 'identity_mismatch' });
    unlinkSync(join(bin, 'pennix'));
    assert.throws(() => lifecyclePolicy(home, absent, home), { category: 'unsupported' });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('Lifecycle admission consumes the owner custom XDG data layout without accepting relative paths', () => {
  const home = mkdtempSync(join(tmpdir(), 'adapter-xdg-'));
  const previous = process.env.XDG_DATA_HOME;
  try {
    const data = join(home, 'custom-data');
    process.env.XDG_DATA_HOME = data;
    const release = join(data, 'pennix-lifecycle/releases/0.3.115/pennix');
    mkdirSync(dirname(release), { recursive: true });
    mkdirSync(join(home, '.local/bin'), { recursive: true });
    writeFileSync(release, '#!/bin/sh\n', { mode: 0o700 });
    symlinkSync(release, join(home, '.local/bin/pennix'));
    const policy = { schema_version: 1, instance_policy: 'single', enabled: true, home };
    assert.deepEqual(lifecyclePolicy(home, command => {
      assert.equal(command, release);
      return { status: 0, stdout: JSON.stringify(policy) };
    }, home), policy);
    process.env.XDG_DATA_HOME = 'relative-data';
    assert.throws(() => lifecyclePolicy(home, () => { throw new Error('must not run'); }, home), { category: 'unsupported' });
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  }
});

test('distinguishes invalid local preparation from an unknown workspace creation outcome', async () => {
  let sent = 0;
  const api = { workspaces: { async create() { sent++; throw new Error('connection lost'); } } };
  const payload = { target: process.cwd(), target_mode: 'directory' };
  await assert.rejects(perform(validate(request('prepare-workspace', payload)), api, {}, {}),
    { category: 'workspace_not_submitted' });
  assert.equal(sent, 0);
  await assert.rejects(perform(validate(request('prepare-workspace', { ...payload, title: 'approved' })), api, {}, {}),
    /connection lost/);
  assert.equal(sent, 1);
});

test('refuses a stale daemon incarnation before creating a workspace', async () => {
  const input = validate({ ...request('prepare-workspace', { target: process.cwd(), target_mode: 'directory', title: 'bound' }),
    daemon_selector: { server_id: 'home', pid: 100, started_at: 'old' } });
  let created = false;
  const api = { workspaces: { async create() { created = true; } } };
  await assert.rejects(perform(input, api, {}, { server_id: 'home', pid: 100, started_at: 'new' }),
    { category: 'identity_mismatch' });
  assert.equal(created, false);
});

test('only an exact public creation terminal can prove submitted-but-uncreated resources', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-creation-proof-'));
  const workspaceId = '22222222-2222-4222-8222-222222222222';
  const agentId = '11111111-1111-4111-8111-111111111111';
  try {
    for (const kind of ['workspace', 'agent']) {
      for (const change of ['exact', 'unknown', 'key', 'identity', 'stage', 'resource', 'legacy', 'refresh']) {
        const key = `bound-${kind}`;
        const payload = kind === 'workspace'
          ? { target: cwd, target_mode: 'directory', workspace_id: workspaceId, title: 'bound', creation_key: key }
          : { cwd, workspace_id: workspaceId, agent_id: agentId, model: 'model', effort: 'high',
            role: 'role', context: '/bound-context', creation_key: key };
        if (change === 'legacy') delete payload.creation_key;
        let created = 0;
        const create = async input => {
          created++;
          const snapshot = { kind, idempotencyKey: input.idempotencyKey, revision: 2, phase: 'failed',
            workspaceId, agentId: kind === 'agent' ? agentId : null, failedStage: kind, outcomeUnknown: false,
            error: 'private startup details' };
          if (change === 'unknown') snapshot.outcomeUnknown = true;
          if (change === 'key') snapshot.idempotencyKey = 'another-key';
          if (change === 'identity') snapshot[kind === 'agent' ? 'agentId' : 'workspaceId'] = 'neighbor';
          if (change === 'stage') snapshot.failedStage = 'prompt';
          if (change === 'resource') snapshot[kind] = { id: 'registered-resource' };
          input.onEvent(snapshot);
          if (change === 'refresh') return { refresh: async () => { throw new Error('refresh unknown'); } };
          throw new Error('creation failed');
        };
        const api = { workspaces: { create, ref: () => ({ agents: { create } }) } };
        const action = validate(request(`prepare-${kind}`, payload));
        if (change === 'exact') {
          const result = await perform(action, api, {}, {});
          assert.equal(result.creation_failure.idempotencyKey, key);
          assert.equal(result.creation_failure.outcomeUnknown, false);
          assert.equal(result.creation_failure.phase, 'failed');
          assert.equal(JSON.stringify(result).includes('private startup details'), false);
          assert.equal(Object.hasOwn(result, kind), false);
        } else {
          await assert.rejects(perform(action, api, {}, {}), /creation failed|refresh unknown/);
        }
        assert.equal(created, 1, 'observing a terminal never resubmits creation');
      }
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('ready instance verification rejects process, boot, owner and endpoint drift', async () => {
  const { isSameDaemonInstance } = await import('@getpaseo/server/daemon-control');
  const ready = { pid: 123, startedAt: 'fixture:start', hostname: 'fixture:host', uid: 1000,
    serverId: 'fixture:server', listen: '/fixture/paseo.sock', bootId: 'fixture:boot' };
  assert.doesNotThrow(() => verifyReadyDaemonInstance(ready, { ...ready, heartbeat: true }, isSameDaemonInstance));
  assert.throws(() => verifyReadyDaemonInstance(ready, null, isSameDaemonInstance), { category: 'identity_mismatch' });
  for (const [field, value] of Object.entries({ pid: 124, startedAt: 'new-start', hostname: 'another-host',
    uid: 1001, serverId: 'another-server', listen: '/neighbor/paseo.sock', bootId: 'new-boot' })) {
    assert.throws(() => verifyReadyDaemonInstance(ready, { ...ready, [field]: value }, isSameDaemonInstance),
      { category: 'identity_mismatch' }, field);
  }
});
test('archive is exact, refuses outstanding activity and does not replay an archived snapshot', async () => {
  const labels = { ...nativeLabels, 'trellis.control': 'root', 'trellis.child': 'child' };
  const state = { id: 'agent', cwd: '/fixture', workspaceId: 'w', status: 'closed', labels };
  const ref = { id: state.id, current: () => state, refresh: async () => {} };
  let children = [];
  const api = { agents: { ref: () => ref, list: async () => ({ entries: children, pageInfo: { nextCursor: null } }) } };
  let archives = 0;
  let queued = [{ id: 'pending' }];
  const client = {
    listAgentQueue: async () => ({ held: false, items: queued }),
    listAgentBackgroundWork: async () => [],
    archiveAgent: async () => { archives++; state.archivedAt = '2026-12-11T00:00:00Z'; },
  };
  const action = validate(request('archive-agent', { agent_id: state.id, cwd: state.cwd, workspace_id: 'w', labels }));
  await assert.rejects(perform(action, api, client, {}), { category: 'invalid_response' });
  queued = [];
  state.labels = { ...labels, 'trellis.child': 'not-this-child' };
  await assert.rejects(perform(action, api, client, {}), { category: 'identity_mismatch' });
  state.labels = labels;
  children = [{ agent: { labels: { 'paseo.parent-agent-id': state.id } } }];
  await assert.rejects(perform(action, api, client, {}), { category: 'identity_mismatch' });
  children = [];
  assert.equal((await perform(action, api, client, {})).agent.archivedAt, '2026-12-11T00:00:00Z');
  await perform(action, api, client, {});
  assert.equal(archives, 1);
});
test('admission uses the connected daemon identity and operation capabilities', async () => {
  for (const version of ['0.15.3', '0.15.4', '0.16.0', '1.0.0']) {
    const info = { serverId: 'same-host', version };
    assert.doesNotThrow(() => verifyDaemonInfo(info, 'same-host'));
    const api = { providers: { listModels: async () => ['model'], listModes: async () => ['mode'] },
      workspaces: { create: async () => {}, ref: () => {} }, agents: { ref: () => {} } };
    const client = { getLastServerInfoMessage: () => info, fetchAgentTimeline: async () => {} };
    const result = await perform(request('capability', { cwd: '/fixture' }), api, client, { server_id: 'same-host' },
      { canClose: async () => { throw new Error('Unused close discovery must not run'); } });
    assert.equal(result.features.runtime_close, false);
    assert.equal(result.daemon_version, version);
    assert.equal(result.sdk_version, '0.19.1');
    assert.equal(result.timeline_input_sources, true);
    assert.equal(result.creation_lifecycle, false);
    const capable = await perform(request('capability', { cwd: '/fixture' }), api,
      { ...client, getLastServerInfoMessage: () => ({ ...info, features: { creationLifecycle: true } }) }, {});
    assert.equal(capable.creation_lifecycle, true);
    delete api.workspaces.create;
    const incomplete = await perform(request('capability', { cwd: '/fixture' }), api,
      { ...client, getLastServerInfoMessage: () => ({ ...info, features: { creationLifecycle: true } }) }, {});
    assert.equal(incomplete.creation_lifecycle, false);
  }
  for (const version of [undefined, null, ''])
    assert.throws(() => verifyDaemonInfo({ serverId: 'same-host', version }, 'same-host'), { category: 'unsupported' });
  for (const info of [undefined, { serverId: 'other', version: '0.15.4' }])
    assert.throws(() => verifyDaemonInfo(info, 'same-host'), { category: 'identity_mismatch' });
});
test('rejects unsafe fields and malformed write input before native calls', () => {
  for (const input of [request('execute', { prompt: 'x', providerOptions: {} }), request('prepare-agent', { labels: { secret: 'x' } }), request('wait', { timeout_ms: -1 }), { ...request('execute', {}), attempt_id: 'prefix' }]) assert.throws(() => validate(input));
});
test('SDK create uses stable role, explicit settings, per-tree MCP and attempt idempotency', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-'));
  try {
    let sent;
    const snapshot = { id: 'native-full-id', workspaceId: 'workspace', cwd, status: 'initializing', activeTurn: { turnId: 'turn', startedAt: '2026-12-04T00:00:00Z', prompt: 'private' }, runtimeInfo: { model: 'model', token: 'private' } };
    const ref = { refresh: async () => {}, current: () => snapshot };
    const api = { workspaces: { ref: () => ({ agents: { create: async (input) => { assert.equal(input.background, undefined, 'native existing-workspace creation rejects visibility intent'); sent = input; return ref; } } }) } };
    const input = request('prepare-agent', { workspace_id: 'workspace', cwd, model: 'model', effort: 'high', role: 'stable role', context: '/projection', prompt: 'prepare', codegraph: true, codegraph_command: process.execPath, labels: { 'trellis.attempt': 'attempt' } });
    const result = await perform(validate(input), api, {}, { server_id: 'same-host' });
    assert.deepEqual(result.agent.activeTurn, { id: 'turn' });
    assert.equal(sent.config.systemPrompt, 'stable role');
    assert.equal(sent.config.provider, 'codex/model');
    assert.equal(sent.config.modeId, 'full-access');
    assert.equal(sent.config.thinkingOptionId, 'high');
    assert.deepEqual(sent.config.mcpServers.codegraph.args, ['serve', '--mcp', '--bound-worktree', cwd]);
    assert.equal(sent.config.mcpServers.codegraph.command, process.execPath, 'daemon PATH must not choose the required executable');
    await assert.rejects(perform(validate(request('prepare-agent', { ...input.payload, codegraph_command: 'codegraph' })), api, {}, {}));
    assert.equal(sent.env.TRELLIS_DELEGATION_CONTEXT, '/projection');
    assert.equal(sent.idempotencyKey.length, 64);
    const firstKey = sent.idempotencyKey;
    await perform(validate(input), api, {}, { server_id: 'same-host' });
    assert.equal(sent.idempotencyKey, firstKey);
    await perform(validate(request('prepare-agent', { ...input.payload, role: 'corrected role' })), api, {}, { server_id: 'same-host' });
    assert.notEqual(sent.idempotencyKey, firstKey, 'a corrected rejected request must not collide with the native cached fingerprint');
    assert.ok(!JSON.stringify(result).includes('private'));
    assert.equal(sent.config.sandbox, undefined);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
test('native inspection includes background and archived agents for reconciliation', async () => {
  let options;
  const api = { agents: { list: async (input) => { options = input; return { entries: [{ id: 'background-agent', cwd: '/tree', labels: { 'trellis.attempt': 'attempt' } }], pageInfo: { nextCursor: null } }; } }, config: { get: async () => ({ config: { autoArchiveAfterMerge: false } }) }, projects: { list: async () => ({ projects: [] }) } };
  const result = await perform(request('inspect', {}), api, {}, {});
  assert.equal(options.includeBackground, true);
  assert.equal(options.includeArchived, true);
  assert.equal(result.agents[0].id, 'background-agent');
});
test('inspection does not erase known or unknown background work on closed agents', async () => {
  const closed = { status: 'closed', archivedAt: null };
  const api = { agents: { list: async () => ({ entries: [
    { ...closed, id: 'known-empty' },
    { ...closed, id: 'background', backgroundWork: { count: 1, runningCount: 1 } },
    { ...closed, id: 'archived', archivedAt: 'archived' },
  ], pageInfo: { nextCursor: null } }) }, config: { get: async () => ({}) },
    projects: { list: async () => ({ projects: [] }) } };
  const client = { getLastServerInfoMessage: () => ({ version: '0.21.3', features: { agentBackgroundWork: true } }) };
  const result = await perform(request('inspect', {}), api, client, {});
  assert.deepEqual(result.agents.map(agent => agent.backgroundWork), [[], { count: 1, runningCount: 1 }, null]);
});
test('inspection pages more than 1000 historical agents without hiding the last writer', async () => {
  let calls = 0;
  const api = { agents: { list: async ({cursor,limit}) => {
    calls++;
    const offset = Number(cursor ?? 0), end = Math.min(offset + limit, 1301);
    return { entries: Array.from({length:end-offset}, (_,i) => ({
      id:String(offset+i), status:offset+i===1300 ? 'running' : 'closed', labels:{}
    })), pageInfo: {nextCursor:end===1301 ? null : String(end)} };
  } }, config: {get:async()=>({config:{autoArchiveAfterMerge:false}})}, projects:{list:async()=>({projects:[]})} };
  let cursor, count = 0, last;
  do {
    const result = await perform(validate(request('inspect', { page_size:100, ...(cursor ? {cursor} : {}) })), api, {}, {});
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 256*1024);
    count += result.agents.length;
    last = result.agents.at(-1);
    cursor = result.page_info.next_cursor;
    assert.equal(result.page_info.complete, cursor === null);
  } while (cursor);
  assert.equal(count, 1301);
  assert.equal(calls, 14);
  assert.equal(last.status, 'running');
});
test('exact agent inspection does not fetch unrelated history', async () => {
  const api = { agents: {ref: id => ({refresh:async()=>{}, current:()=>({id,status:'closed',labels:{}})}) },
    config:{get:async()=>({})},projects:{list:async()=>({projects:[]})} };
  const result = await perform(validate(request('inspect',{agent_id:'exact'})),api,{},{});
  assert.equal(result.agents[0].id,'exact');
  assert.equal(result.agents.length,1);
});
test('missing inspection capability, bad pagination and excessive output stay explicit failures', {timeout:2000}, async () => {
  const api = {agents:{list:async()=>({entries:[],pageInfo:{nextCursor:'repeat'}})},
    config:{get:async()=>({})},projects:{list:async()=>({projects:[]})}};
  await assert.rejects(perform(request('inspect',{}),api,{},{}), {category:'invalid_response'});
  api.agents.list = async()=>({entries:[],pageInfo:{}});
  await assert.rejects(perform(request('inspect',{}),api,{},{}), {category:'invalid_response'});
  api.agents.list = async()=>({entries:[{id:'large',labels:{x:'x'.repeat(256*1024)}}],pageInfo:{nextCursor:null}});
  await assert.rejects(perform(request('inspect',{}),api,{},{}), {category:'response_limit'});
  await assert.rejects(perform(request('inspect',{}),{}, {}, {}), {category:'unsupported'});
});
test('unknown cwd never sends and an ID-only cancellation cannot stop a replacement turn', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-'));
  try {
    let sent = false, cancelled = false;
    const ref = { id: 'agent', status: 'idle', refresh: async () => {}, current: () => ({ id: 'agent', cwd, labels: nativeLabels, status: 'idle' }), send: async () => { sent = true; } };
    const api = { agents: { ref: () => ref } };
    await assert.rejects(perform(request('execute', { agent_id: 'wrong-id', cwd, prompt: 'execute', client_message_id: 'message' }), api,
      { sendAgentMessage: async () => { sent = true; } }, {}), { category: 'identity_mismatch' });
    assert.equal(sent, false);
    await assert.rejects(perform(request('interrupt', { agent_id: 'agent', cwd }), api,
      { cancelAgent: async () => { cancelled = true; } }, {}), { category: 'unsupported' });
    assert.equal(cancelled, false);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('exact safety observation remains usable after the source directory disappears', async () => {
  const cwd = '/missing-exact-native-checkout';
  const ref = { id: 'agent', refresh: async () => {}, current: () => ({ id: 'agent', cwd, labels: nativeLabels, status: 'closed' }) };
  const api = { agents: { ref: () => ref } };
  const result = await perform(request('observe', { agent_id: 'agent', cwd }), api, {}, {});
  assert.equal(result.agent.status, 'closed');
  assert.equal(result.writer_stop_proven, false);
  await assert.rejects(perform(request('interrupt', { agent_id: 'agent', cwd: '/another-missing-checkout' }),
    api, { cancelAgent: async () => { throw new Error('must not cancel a mismatched target'); } }, {}), { category: 'identity_mismatch' });
});

test('a historical attempt cannot stop an agent transferred to a new package', async () => {
  const cwd = '/exact-checkout';
  let cancelled = false;
  const api = { agents: { ref: () => ({
    id: 'agent', refresh: async () => {},
    current: () => ({ id: 'agent', cwd, labels: { 'trellis.attempt': 'b'.repeat(32) } }),
  }) } };
  await assert.rejects(perform(request('interrupt', { agent_id: 'agent', cwd }), api,
    { cancelAgent: async () => { cancelled = true; } }, {}), { category: 'identity_mismatch' });
  assert.equal(cancelled, false);
});

test('safety paths accept proved aliases and only the frozen native spelling after disappearance', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adapter-alias-'));
  const cwd = join(root, 'checkout'), alias = join(root, 'alias'), neighbor = join(root, 'neighbor');
  mkdirSync(cwd);
  mkdirSync(neighbor);
  symlinkSync(cwd, alias, 'dir');
  const current = { id: 'agent', cwd: alias, labels: nativeLabels };
  const api = { agents: { ref: () => ({ id: 'agent', refresh: async () => {}, current: () => current }) } };
  const inspect = payload => perform(validate(request('observe', { agent_id: 'agent', cwd, ...payload })), api, {}, {});
  try {
    await inspect({});
    renameSync(cwd, join(root, 'preserved'));
    await assert.rejects(inspect({}), { category: 'identity_mismatch' });
    await inspect({ native_cwd: alias });
    await assert.rejects(inspect({ native_cwd: join(root, 'unknown-missing') }), { category: 'identity_mismatch' });
    unlinkSync(alias);
    symlinkSync(neighbor, alias, 'dir');
    await assert.rejects(inspect({ native_cwd: alias }), { category: 'identity_mismatch' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('single-instance policy rejects missing, disabled and different homes', () => {
  const home = mkdtempSync(join(tmpdir(), 'adapter-policy-'));
  try {
    const policy = { schema_version: 1, instance_policy: 'single', home, enabled: true };
    assert.doesNotThrow(() => verifyLifecyclePolicy(home, policy));
    assert.throws(() => verifyLifecyclePolicy(home, null), { category: 'unsupported' });
    assert.throws(() => verifyLifecyclePolicy(home, { ...policy, enabled: false }), { category: 'identity_mismatch' });
    assert.throws(() => verifyLifecyclePolicy(home, { ...policy, home: `${home}/missing` }), { category: 'identity_mismatch' });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('ID-only runtime close is refused even for an idle matching Agent', async () => {
  let closed;
  const current = { id: 'agent', cwd: '/exact', labels: nativeLabels, status: 'idle' };
  const api = { agents: { ref: () => ({ id: 'agent', refresh: async () => {}, current: () => current }) } };
  const tools = { close: async id => { closed = id; current.status = 'closed'; } };
  await assert.rejects(perform(validate(request('close-agent', { agent_id: 'agent', cwd: '/exact' })), api, {}, {}, tools),
    { category: 'unsupported' });
  assert.equal(closed, undefined);
  current.status = 'running';
  closed = undefined;
  await assert.rejects(perform(validate(request('close-agent', {
    agent_id: 'agent', cwd: '/exact', require_idle: true,
  })), api, {}, {}, tools), { category: 'unsupported' });
  assert.equal(closed, undefined);
  current.labels = { 'trellis.attempt': 'another-owner' };
  closed = undefined;
  await assert.rejects(perform(request('close-agent', { agent_id: 'agent', cwd: '/exact' }), api, {}, {}, tools),
    { category: 'identity_mismatch' });
  assert.equal(closed, undefined);
});

test('workspace setup projection uses native detail and omits setup logs', async () => {
  const api = {
    agents: { list: async () => ({ entries: [], pageInfo: { nextCursor: null } }) },
    config: { get: async () => ({}) },
    projects: { list: async () => ({}) },
    workspaces: { ref: () => ({ refresh: async () => {}, current: () => ({ id: 'workspace' }) }) },
  };
  const action = validate(request('inspect', { workspace_id: 'workspace', workspace_setup: true }));
  for (const [snapshot, expected] of [
    [null, null],
    [{ status: 'running', error: null }, 'running'],
    [{ status: 'completed', detail: { log: 'private' }, error: null }, 'completed'],
    [{ status: 'completed', error: 'private' }, 'failed'],
  ]) {
    const result = await perform(action, api,
      { fetchWorkspaceSetupStatus: async () => ({ workspaceId: 'workspace', snapshot }) }, {});
    assert.equal(result.workspace_setup, expected);
    assert.ok(!JSON.stringify(result).includes('private'));
  }
});

test('the wire counts the newline and never echoes unbounded invalid identities', () => {
  const action = request('writer-queue', {});
  const encode = n => encodeResponse(action, { ok: true, observations: { text: 'x'.repeat(n) } });
  const room = MAX_BYTES - Buffer.byteLength(encode(0));
  assert.equal(Buffer.byteLength(encode(room)), MAX_BYTES);
  assert.throws(() => encode(room + 1), { category: 'response_limit' });
  const bin = new URL('../bin/adapter.js', import.meta.url).pathname;
  const roomForId = MAX_BYTES - Buffer.byteLength(JSON.stringify({ ...action, attempt_id: '' }));
  for (const identity of [{ attempt_id: 'x'.repeat(roomForId) }, { binding_revision: ['b'.repeat(64)] }]) {
    const input = JSON.stringify({ ...action, ...identity });
    assert.ok(Buffer.byteLength(input) <= MAX_BYTES);
    const result = spawnSync(process.execPath, [bin], { input });
    assert.equal(result.status, 1);
    assert.ok(result.stdout.length <= MAX_BYTES);
    const error = JSON.parse(result.stdout);
    assert.equal(error.error.category, 'invalid_input');
    assert.equal(error[Object.keys(identity)[0]], undefined);
    assert.equal(error.operation, 'writer-queue');
  }
});

test('the Python pre-admission transport reaches the real writer-queue validator without a new attempt', async () => {
  const scripts = new URL('../../cli/src/templates/trellis/scripts/', import.meta.url);
  const input = execFileSync('python3', ['-B', '-c', `
import sys
from unittest.mock import patch
sys.path.insert(0, sys.argv[1])
from common import worktree_delegation_transport as transport
def capture(*args, **kwargs):
    sys.stdout.buffer.write(kwargs["input"])
    raise SystemExit(0)
with patch.object(transport.subprocess, "run", capture):
    transport.adapter({"settings": {}, "binding": {"binding_revision": "b" * 64},
        "daemon_identity": {"home": "/local", "server_id": "home", "pid": 123, "started_at": "original"}},
        "writer-queue", {"agent_id": "old", "cwd": "/exact", "workspace_id": "workspace"})
`, scripts.pathname], { encoding: 'utf8' });
  const action = validate(JSON.parse(input));
  assert.equal(action.attempt_id, null);
  assert.deepEqual(action.daemon_selector, { home: '/local', server_id: 'home', pid: 123, started_at: 'original' });
  await assert.rejects(perform(action, {}, {}, { ...action.daemon_selector, pid: 124 }), { category: 'identity_mismatch' });
  for (const invalid of [
    { attempt_id: undefined }, { attempt_id: '' }, { binding_revision: null },
    { binding_revision: ['b'.repeat(64)] }, { operation: 'withdraw' }, { operation: 'queue' },
    { daemon_selector: { server_id: 'home' } },
  ]) assert.throws(() => validate({ ...action, ...invalid }), { category: 'invalid_input' });
});

test('writer queue inspection rechecks that the exact prior writer remains closed', async () => {
  const current = { id: 'old', cwd: '/exact', workspaceId: 'workspace', status: 'closed',
    labels: { 'trellis.attempt': 'prior-attempt' }, backgroundWork: [] };
  const api = { agents: { ref: () => ({ id: 'old', refresh: async () => {}, current: () => current }) } };
  const item = { id: 'pending', seq: 1, state: 'queued', held: false };
  const client = { getLastServerInfoMessage: () => ({ features: { agentMessageQueue: true } }),
    listAgentQueue: async () => ({ held: false, items: [item] }) };
  const action = validate(request('writer-queue', { agent_id: 'old', cwd: '/exact', workspace_id: 'workspace' }));
  assert.deepEqual((await perform(action, api, client, {})).items, [item]);
  client.listAgentQueue = async () => {
    current.activeTurn = { turnId: 'current' };
    return { held: false, items: [] };
  };
  await assert.rejects(perform(action, api, client, {}), { category: 'identity_mismatch' });
});

test('verified closed nonarchived snapshots distinguish empty state from hidden or unknown inventory', async () => {
  let current = { status: 'closed', archivedAt: null };
  let version = '0.19.1', features = { agentBackgroundWork: true }, calls = 0;
  const ref = { id: 'agent', current: () => current };
  const client = { getLastServerInfoMessage: () => ({ version, features }),
    listAgentBackgroundWork: async () => { calls++; throw new Error('native inventory unavailable'); } };
  assert.deepEqual(await backgroundInventory(ref, client),
    { items: [], evidence: 'closed_nonarchived_snapshot_v0.19.1' });
  assert.equal(calls, 0);
  for (const verifiedVersion of ['0.20.3', '0.21.1', '0.21.3', '0.22.4', '0.23.2']) {
    version = verifiedVersion;
    assert.deepEqual(await backgroundInventory(ref, client),
      { items: [], evidence: `closed_nonarchived_snapshot_v${version}` });
  }
  assert.equal(calls, 0);
  for (const change of [
    { status: 'idle' }, { internal: true }, { activeTurn: { turnId: 'active' } },
    { archivedAt: 'archived' }, { archivedAt: undefined },
    { backgroundWork: { count: 1, runningCount: 0 } },
  ]) {
    current = { status: 'closed', archivedAt: null, ...change };
    await assert.rejects(backgroundInventory(ref, client), /native inventory unavailable/);
  }
  client.listAgentBackgroundWork = async () => [{ id: 'daemon-service' }];
  assert.deepEqual(await backgroundInventory(ref, client),
    { items: [{ id: 'daemon-service' }], evidence: 'native_inventory' });
  client.listAgentBackgroundWork = async () => { throw new Error('native inventory unavailable'); };
  current = { status: 'closed', archivedAt: null };
  for (version of ['0.21.2', '0.21.5']) {
    await assert.rejects(backgroundInventory(ref, client), /native inventory unavailable/);
  }
  version = '0.19.1'; features = {};
  await assert.rejects(backgroundInventory(ref, client), /native inventory unavailable/);
});

test('directory source reuses the checkout and agent identity precedes any prompt', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-directory-'));
  try {
    const agentId = '11111111-1111-4111-8111-111111111111';
    const workspaceId = '22222222-2222-4222-8222-222222222222';
    let workspaceInput, agentInput;
    const workspace = { refresh: async () => {}, current: () => ({ id: 'workspace', workspaceDirectory: cwd }) };
    const ref = { refresh: async () => {}, current: () => ({ id: agentId, cwd, workspaceId: 'workspace' }) };
    const api = { workspaces: {
      create: async input => { workspaceInput = input; return workspace; },
      ref: () => ({ agents: { create: async input => { agentInput = input; return ref; } } }),
    } };
    await perform(validate(request('prepare-workspace', { target: cwd, target_mode: 'directory', title: 'bound', workspace_id: workspaceId })), api, {}, {});
    assert.deepEqual(workspaceInput.source, { kind: 'directory', path: cwd });
    assert.equal(workspaceInput.idempotencyKey.length, 64);
    assert.equal(workspaceInput.workspaceId, workspaceId);
    assert.throws(() => validate(request('prepare-workspace', { workspace_id: 'neighbor-prefix' })), { category: 'invalid_input' });
    await perform(validate(request('prepare-agent', { workspace_id: 'workspace', agent_id: agentId,
      cwd, model: 'model', effort: 'high', role: 'role', context: '/bound-context' })), api, {}, {});
    assert.equal(agentInput.agentId, agentId);
    assert.equal(Object.hasOwn(agentInput, 'prompt'), false);
    assert.equal(agentInput.env.TRELLIS_DELEGATION_CONTEXT, '/bound-context');
    assert.throws(() => validate(request('prepare-agent', { agent_id: 'not-a-uuid' })), { category: 'invalid_input' });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('busy sends use the public messageId and queue receipt without interrupt or false delivery', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-queue-'));
  try {
    let delivered;
    const ref = { id: 'agent', refresh: async () => {},
      current: () => ({ id: 'agent', workspaceId: 'bound-workspace', cwd, labels: nativeLabels, status: 'running', activeTurn: { id: 'previous' } }) };
    const api = { agents: { ref: () => ref } };
    const client = {
      getLastServerInfoMessage: () => ({ features: { nonAgentMessageQueue: true } }),
      sendAgentMessage: async (...args) => { delivered = args; return { deliveryStatus: 'queued', messageId: 'input-2', activeTurnBehavior: 'queue' }; },
    };
    const input = request('followup', { agent_id: 'agent', cwd, prompt: 'new authorized input', client_message_id: 'input-2' });
    const result = await perform(validate(input), api, client, {});
    assert.deepEqual(delivered, ['agent', 'new authorized input', { messageId: 'input-2', activeTurnBehavior: 'queue' }]);
    assert.equal(result.delivery_proven, false);
    assert.equal(result.receipt.deliveryStatus, 'queued');
    delivered = null;
    const wrongWorkspace = { ...input, payload: { ...input.payload, workspace_id: 'different', labels: nativeLabels } };
    await assert.rejects(perform(validate(wrongWorkspace), api, client, {}), { category: 'identity_mismatch' });
    assert.equal(delivered, null);
    client.getLastServerInfoMessage = () => ({ features: {} });
    await assert.rejects(perform(input, api, client, {}), { category: 'unsupported' });
    assert.equal(delivered, null);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('business dispatch rechecks workspace directory even when the Agent mapping is unchanged', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-workspace-'));
  const neighbor = mkdtempSync(join(tmpdir(), 'adapter-neighbor-'));
  try {
    let directory = cwd, sends = 0;
    const labels = { ...nativeLabels, 'trellis.control': 'root', 'trellis.child': 'child' };
    const ref = { id: 'agent', refresh: async () => {},
      current: () => ({ id: 'agent', workspaceId: 'workspace', cwd, labels }) };
    const api = { agents: { ref: () => ref }, workspaces: { ref: () => ({
      refresh: async () => {}, current: () => ({ id: 'workspace', workspaceDirectory: directory }),
    }) } };
    const client = {
      getLastServerInfoMessage: () => ({ features: { nonAgentMessageQueue: true } }),
      sendAgentMessage: async () => { sends++; return { messageId: 'input' }; },
    };
    const input = validate(request('execute', { agent_id: 'agent', workspace_id: 'workspace',
      cwd, labels, prompt: 'approved input', client_message_id: 'input' }));
    await perform(input, api, client, {});
    directory = neighbor;
    await assert.rejects(perform(input, api, client, {}), { category: 'identity_mismatch' });
    assert.equal(sends, 1);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(neighbor, { recursive: true, force: true });
  }
});

test('queue inventory and withdrawal retain exact outcomes without leaking message bodies', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-withdraw-'));
  try {
    const ref = { id: 'agent', refresh: async () => {}, current: () => ({ id: 'agent', cwd, labels: nativeLabels }) };
    const api = { agents: { ref: () => ref } };
    let outcome = { withdrawn: true, item: { id: 'input' } };
    const client = {
      getLastServerInfoMessage: () => ({ features: { agentMessageQueue: true } }),
      listAgentQueue: async () => ({ held: true, items: [{ id: 'input', seq: 1, state: 'queued', held: true, text: 'private body' }] }),
      withdrawAgentQueueItem: async (agentId, messageId) => {
        assert.equal(agentId, 'agent'); assert.equal(messageId, 'input'); return outcome;
      },
    };
    const payload = { agent_id: 'agent', cwd };
    const inventory = await perform(request('queue', payload), api, client, {});
    assert.deepEqual(inventory.items, [{ id: 'input', seq: 1, state: 'queued', held: true }]);
    assert.equal(JSON.stringify(inventory).includes('private body'), false);
    const input = request('withdraw', { ...payload, client_message_id: 'input' });
    assert.equal((await perform(input, api, client, {})).withdrawn, true);
    for (const reason of ['already_dispatching', 'not_found']) {
      outcome = { withdrawn: false, reason };
      assert.deepEqual(await perform(input, api, client, {}), { identity: {}, message_id: 'input', withdrawn: false, reason });
    }
    outcome = { withdrawn: true, item: { id: 'other' } };
    await assert.rejects(perform(input, api, client, {}), { category: 'invalid_response' });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('timeline projects native batch message IDs, turn IDs and gap signals, never text', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-timeline-'));
  try {
    const ref = { id: 'agent', refresh: async () => {}, current: () => ({ id: 'agent', cwd, labels: nativeLabels }) };
    let options;
    const api = { agents: { ref: () => ref } };
    const client = { fetchAgentTimeline: async (_id, input) => {
      options = input;
      return { error: null, epoch: 'epoch', reset: false, staleCursor: false, gap: false,
        hasOlder: true, hasNewer: false, startCursor: { epoch: 'epoch', seq: 4 }, endCursor: { epoch: 'epoch', seq: 5 },
        entries: ['first', 'second'].map((id, i) => ({ seqStart: i + 4, seqEnd: i + 4, turnId: 'one-turn',
          item: { type: 'user_message', clientMessageId: id, messageId: id, text: 'private prompt' } })) };
    } };
    const input = validate(request('timeline', { agent_id: 'agent', cwd, cursor: { epoch: 'epoch', seq: 3 } }));
    const result = await perform(input, api, client, {});
    assert.equal(options.direction, 'after');
    assert.deepEqual(result.entries.map(row => [row.message_ids, row.turn_id]), [[['first'], 'one-turn'], [['second'], 'one-turn']]);
    assert.equal(result.has_older, true);
    assert.equal(JSON.stringify(result).includes('private prompt'), false);
    let calls = 0;
    const batched = validate(request('timeline', { agent_id: 'agent', cwd, batch_before: true }));
    const response = await perform(batched, api, { fetchAgentTimeline: async (id, requestOptions) => {
      const page = await client.fetchAgentTimeline(id, requestOptions);
      if (++calls === 1) return page;
      assert.deepEqual(requestOptions.cursor, { epoch: 'epoch', seq: 4 });
      assert.equal(requestOptions.direction, 'before');
      return { ...page, entries: [], hasOlder: false, startCursor: { epoch: 'epoch', seq: 1 } };
    } }, {});
    assert.deepEqual(response.pages.map(page => page.start_cursor.seq), [4, 1]);
    assert.equal(calls, 2);
    assert.throws(() => validate(request('timeline', { cursor: { epoch: 'epoch', seq: -1 } })), { category: 'invalid_input' });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('timeline retains native input origins without treating ordinary tools as messages', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-native-inputs-'));
  try {
    const ref = { id: 'agent', refresh: async () => {}, current: () => ({ id: 'agent', cwd, labels: nativeLabels }) };
    const api = { agents: { ref: () => ref } };
    const items = [
      { type: 'tool_call', callId: 'paseo-agent-message:peer', agentMessage: { text: 'private peer prompt' } },
      { type: 'tool_call', callId: 'paseo-agent-message:notice', detail: { text: 'private notice' } },
      { type: 'tool_call', callId: 'paseo-change-request:change' },
      { type: 'tool_call', callId: 'paseo-system:schedule' },
      { type: 'tool_call', callId: 'normal-tool', name: 'agent_message' },
    ];
    const page = { error: null, epoch: 'epoch', reset: false, staleCursor: false, gap: false,
      hasOlder: false, hasNewer: false, startCursor: null, endCursor: null };
    const client = { fetchAgentTimeline: async () => ({ ...page,
      entries: items.map((item, i) => ({ item, turnId: 'turn', seqStart: i, seqEnd: i })) }) };
    const input = validate(request('timeline', { agent_id: 'agent', cwd }));
    const result = await perform(input, api, client, {});
    assert.deepEqual(result.entries.map(row => [row.kind, row.source_kind, row.message_ids]), [
      ['native_message', 'agent_message', ['peer']],
      ['native_message', 'agent_notification', ['notice']],
      ['native_message', 'change_request', ['change']],
      ['native_message', 'schedule', ['schedule']],
      ['tool_call', undefined, []],
    ]);
    assert.equal(JSON.stringify(result).includes('private'), false);
    items[0].callId = 'unrecognized-peer';
    await assert.rejects(perform(input, api, client, {}), { category: 'invalid_response' });
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('background work stops by exact native item/token without exposing commands', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-background-'));
  try {
    const ref = { id: 'agent', refresh: async () => {}, current: () => ({ id: 'agent', cwd, labels: nativeLabels }) };
    const api = { agents: { ref: () => ref } };
    const item = { id: 'job', kind: 'shell', startedAt: '2026-12-04T00:00:00Z',
      canStop: true, stopToken: 'exact-stop', command: 'private command', description: 'private description' };
    let stopped;
    const client = { listAgentBackgroundWork: async () => [item],
      stopAgentBackgroundWork: async (agentId, target) => { stopped = [agentId, target]; } };
    const payload = { agent_id: 'agent', cwd };
    const result = await perform(request('background', payload), api, client, {});
    assert.equal(result.items[0].id, 'job');
    assert.equal(JSON.stringify(result).includes('private'), false);
    await assert.rejects(perform(request('stop-background', { ...payload, item_id: 'job', stop_token: 'stale' }), api, client, {}),
      { category: 'identity_mismatch' });
    assert.equal(stopped, undefined);
    const stoppedResult = await perform(request('stop-background', { ...payload, item_id: 'job', stop_token: 'exact-stop' }), api, client, {});
    assert.deepEqual(stopped, ['agent', item]);
    assert.equal(stoppedResult.writer_stop_proven, false);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('reuse requires a closed matching agent with no queue or background work', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-reuse-'));
  try {
    const current = { id: 'agent', cwd, status: 'closed', workspaceId: 'workspace', provider: 'codex',
      model: 'model', currentModeId: 'full-access', effectiveThinkingOptionId: 'high',
      labels: { 'trellis.attempt': 'previous' }, activeTurn: null };
    const ref = { id: 'agent', refresh: async () => {}, current: () => current };
    const api = { agents: { ref: () => ref } };
    let queued = [], background = [], updated, reopened = false;
    const client = {
      getLastServerInfoMessage: () => ({ features: { agentMessageQueue: true } }),
      listAgentQueue: async () => ({ held: false, items: queued }),
      listAgentBackgroundWork: async () => background,
      updateAgent: async (id, patch) => { updated = [id, patch]; current.labels = patch.labels; },
      refreshAgent: async () => { reopened = true; },
    };
    const input = request('reuse-agent', { agent_id: 'agent', cwd, workspace_id: 'workspace',
      previous_attempt_id: 'previous', model: 'model', effort: 'high', labels: { 'trellis.attempt': ATTEMPT } });
    for (const condition of ['queue', 'background', 'running', 'wrong-attempt', 'wrong-model', 'wrong-mode', 'wrong-effort']) {
      queued = condition === 'queue' ? [{ id: 'input', seq: 1, state: 'queued', held: true }] : [];
      background = condition === 'background' ? [{ id: 'job' }] : [];
      current.status = condition === 'running' ? 'running' : 'closed';
      current.labels['trellis.attempt'] = condition === 'wrong-attempt' ? 'unrelated' : 'previous';
      current.model = condition === 'wrong-model' ? 'another-model' : 'model';
      current.currentModeId = condition === 'wrong-mode' ? 'read-only' : 'full-access';
      current.effectiveThinkingOptionId = condition === 'wrong-effort' ? 'low' : 'high';
      await assert.rejects(perform(input, api, client, {}), { category: 'reuse_not_submitted' });
      assert.equal(reopened, false);
      assert.equal(updated, undefined);
    }
    queued = []; background = []; current.status = 'closed'; current.labels['trellis.attempt'] = 'previous';
    current.effectiveThinkingOptionId = 'high';
    await perform(validate(input), api, client, {});
    assert.deepEqual(updated, ['agent', { labels: { 'trellis.attempt': ATTEMPT } }]);
    assert.equal(reopened, true);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('reuse binds all old labels, the accepted history endpoint and the original native session', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'adapter-reuse-proof-'));
  try {
    const oldLabels = { 'trellis.attempt': 'previous', 'trellis.control': 'root', 'trellis.child': 'old' };
    const newLabels = { 'trellis.attempt': ATTEMPT, 'trellis.control': 'root', 'trellis.child': 'new' };
    for (const condition of ['valid', 'control', 'child', 'session', 'endpoint', 'workspace', 'unknown-update',
      'rejected-update', 'unobserved-labels', 'reopened-session', 'reopened-history', 'reopened-model']) {
      const current = { id: 'agent', cwd, status: 'closed', workspaceId: 'workspace', provider: 'codex',
        model: 'model', currentModeId: 'full-access', thinkingOptionId: 'high', labels: { ...oldLabels },
        persistence: { provider: 'codex', sessionId: 'session', nativeHandle: 'private' } };
      let updates = 0, reopens = 0;
      let seq = condition === 'endpoint' ? 11 : 10;
      if (condition === 'control') current.labels['trellis.control'] = 'neighbor';
      if (condition === 'child') current.labels['trellis.child'] = 'neighbor';
      if (condition === 'session') current.persistence.sessionId = 'another-session';
      const ref = { id: 'agent', current: () => current, refresh: async () => {} };
      const api = { agents: { ref: () => ref }, workspaces: { ref: () => ({
        refresh: async () => {}, current: () => ({ id: 'workspace',
          workspaceDirectory: condition === 'workspace' ? join(cwd, 'missing') : cwd }),
      }) } };
      const client = {
        getLastServerInfoMessage: () => ({ features: { agentMessageQueue: true } }),
        listAgentQueue: async () => ({ held: false, items: [] }),
        listAgentBackgroundWork: async () => [],
        fetchAgentTimeline: async () => ({ epoch: 'epoch', reset: false, staleCursor: false, gap: false,
          hasNewer: false, hasOlder: true, entries: [{}], endCursor: { epoch: 'epoch', seq } }),
        updateAgent: async (_id, patch) => {
          updates++;
          if (condition === 'unknown-update') throw new Error('connection lost');
          // The pinned SDK throws when the public payload has accepted=false; success is void.
          if (condition === 'rejected-update') throw new Error('native update rejected');
          if (condition !== 'unobserved-labels') current.labels = patch.labels;
        },
        refreshAgent: async () => {
          reopens++;
          if (condition === 'reopened-session') current.persistence.sessionId = 'different';
          if (condition === 'reopened-history') seq = 11;
          if (condition === 'reopened-model') current.model = 'different';
        },
      };
      const input = validate(request('reuse-agent', { agent_id: 'agent', cwd, workspace_id: 'workspace',
        previous_attempt_id: 'previous', previous_labels: oldLabels, previous_session_id: 'session',
        previous_timeline_endpoint: { epoch: 'epoch', seq: 10 }, model: 'model', effort: 'high', labels: newLabels }));
      if (condition === 'valid') {
        const response = await perform(input, api, client, {});
        assert.equal(response.agent.native_session_id, 'session');
        assert.equal(JSON.stringify(response).includes('private'), false);
        assert.equal(reopens, 1);
      } else if (['control', 'child', 'session', 'endpoint', 'workspace'].includes(condition)) {
        await assert.rejects(perform(input, api, client, {}), { category: 'reuse_not_submitted' });
        assert.equal(updates, 0);
        assert.equal(reopens, 0);
      } else {
        await assert.rejects(perform(input, api, client, {}));
        assert.equal(updates, 1);
        assert.equal(reopens, condition.startsWith('reopened-') ? 1 : 0);
      }
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

test('resource-preview remains a public alias of the same complete inspection', async () => {
  const api = { agents: { list: async () => ({ entries: [], pageInfo: { nextCursor: null } }) },
    config: { get: async () => ({ config: { autoArchiveAfterMerge: false } }) },
    projects: { list: async () => ({ projects: [] }) } };
  assert.deepEqual(await perform(validate(request('resource-preview', {})), api, {}, {}),
    await perform(validate(request('inspect', {})), api, {}, {}));
});

test('only local endpoints from the pinned SDK parser can receive daemon traffic', async () => {
  const { parseHostTarget } = await import('@getpaseo/client/node');
  for (const local of ['127.0.0.1:6767', '127.20.30.40:6767', '[::1]:6767', 'localhost:6767', 'unix:///tmp/daemon.sock'])
    verifyLocalTarget(parseHostTarget(local));
  for (const remote of ['example.org:6767', 'ws://localhost.example.org:6767', '0.0.0.0:6767', '128.0.0.1:6767'])
    assert.throws(() => verifyLocalTarget(parseHostTarget(remote)), { category: 'unsupported' });
});

test('pinned public SDK exports provide queue, timeline, identity and background operations', async () => {
  const { createHostClient } = await import('@getpaseo/client/node');
  const { createPaseoApi } = await import('@getpaseo/client');
  const native = await import('@getpaseo/server/daemon-control');
  for (const name of ['resolvePaseoHome', 'readDaemonInstance', 'waitForDaemonReady', 'isSameDaemonInstance', 'readLocalCredentialForTarget'])
    assert.equal(typeof native[name], 'function', name);
  const client = createHostClient('127.0.0.1:1', { clientId: 'sdk-contract-probe', clientType: 'cli',
    appVersion: 'adapter-test', reconnect: { enabled: false } });
  let api;
  try {
    for (const name of ['listAgentQueue', 'withdrawAgentQueueItem', 'sendAgentMessage', 'fetchAgentTimeline',
      'listAgentBackgroundWork', 'stopAgentBackgroundWork', 'archiveAgent', 'refreshAgent', 'updateAgent'])
      assert.equal(typeof client[name], 'function', name);
    api = createPaseoApi(client);
    assert.equal(typeof api.workspaces.create, 'function');
    assert.equal(typeof api.workspaces.ref('workspace').agents.create, 'function');
  } finally {
    if (api) await api.dispose();
    await client.close();
  }
});
