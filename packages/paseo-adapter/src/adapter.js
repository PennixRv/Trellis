import { accessSync, constants, existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { spawnSync } from 'node:child_process';
import { isIP } from 'node:net';
import metadata from '../package.json' with { type: 'json' };

export const MAX_BYTES = 256 * 1024;
const operations = new Set(['capability', 'inspect', 'prepare-workspace', 'prepare-agent', 'execute', 'followup', 'observe', 'wait', 'interrupt', 'resource-preview', 'queue', 'writer-queue', 'withdraw', 'timeline', 'background', 'stop-background', 'archive-agent', 'close-agent', 'reuse-agent']);
const admissionOperations = new Set(['capability', 'prepare-workspace', 'prepare-agent', 'execute', 'followup', 'reuse-agent']);
export function refuse(category) { throw Object.assign(new Error(category), { category }); }
function identifier(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}
const validAttempt = value => identifier(value, /^[a-f0-9]{32}$/);
const validBinding = value => identifier(value, /^[a-f0-9]{64}$/);
export function encodeResponse(request, response) {
  const { operation, attempt_id, binding_revision } = request ?? {};
  const output = JSON.stringify({
    version: 1, operation: operations.has(operation) ? operation : undefined,
    attempt_id: attempt_id === null || validAttempt(attempt_id) ? attempt_id : undefined,
    binding_revision: binding_revision === null || validBinding(binding_revision) ? binding_revision : undefined,
    ...response,
  }) + '\n';
  if (Buffer.byteLength(output) > MAX_BYTES) refuse('response_limit');
  return output;
}
export function verifyLifecyclePolicy(home, policy) {
  if (policy?.schema_version !== 1 || policy.instance_policy !== 'single' || typeof policy.enabled !== 'boolean' || !isAbsolute(policy.home ?? '')) refuse('unsupported');
  let configured;
  try { configured = realpathSync(policy.home); } catch { refuse('identity_mismatch'); }
  if (!policy.enabled || configured !== home) refuse('identity_mismatch');
}
export function lifecyclePolicy(home, run = spawnSync, userHome = homedir()) {
  let executable = 'pennix';
  const launcher = join(userHome, '.local/bin/pennix');
  const data = process.env.XDG_DATA_HOME || join(userHome, '.local/share');
  if (!isAbsolute(data) || data.split(/[\\/]/).includes('..')) refuse('unsupported');
  const releases = join(data, 'pennix-lifecycle/releases');
  try {
    lstatSync(launcher);
    executable = realpathSync(launcher);
    const info = statSync(executable);
    if (basename(executable) !== 'pennix' || dirname(dirname(executable)) !== releases
        || !/^\d+\.\d+\.\d+$/.test(basename(dirname(executable)))
        || !info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022)) refuse('unsupported');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (existsSync(releases)) refuse('unsupported');
  }
  const result = run(executable, ['config', 'paseo', '--json'], { encoding: 'utf8', timeout: 15000, maxBuffer: 16384 });
  if (result.error?.code === 'ENOENT' && executable === 'pennix') return null;
  if (result.error || result.status !== 0) refuse('unsupported');
  let policy;
  try { policy = JSON.parse(result.stdout); } catch { refuse('invalid_response'); }
  verifyLifecyclePolicy(home, policy);
  return policy;
}
export function verifyDaemonInfo(info, serverId) {
  if (info?.serverId !== serverId) refuse('identity_mismatch');
  if (typeof info.version !== 'string' || !info.version) refuse('unsupported');
}
export function verifyReadyDaemonInstance(expected, actual, sameInstance) {
  if (!actual || !sameInstance(expected, actual)
      || ['serverId', 'listen', 'hostname', 'uid', 'bootId'].some(field => actual[field] !== expected[field]))
    refuse('identity_mismatch');
}
export function localOwnerEndpoint(home, instance, run = spawnSync) {
  const result = run('paseo', ['status', '--home', home, '--json'],
    { encoding: 'utf8', timeout: 15000, maxBuffer: 256 * 1024 });
  if (result.error?.code === 'ENOENT') return;
  if (result.error) refuse('unavailable');
  if (result.status !== 0) {
    let code;
    try { code = JSON.parse(result.stdout)?.error?.code; } catch {}
    refuse(['AUTH_REQUIRED', 'AUTH_FAILED', 'PAIRING_REQUIRED', 'ACCOUNT_REVOKED'].includes(code) ? 'unauthorized' : 'unavailable');
  }
  let status;
  try { status = JSON.parse(result.stdout); } catch { refuse('invalid_response'); }
  if (status.home !== home || ['pid', 'startedAt', 'serverId', 'listen', 'hostname']
    .some(key => status[key] !== instance[key])) refuse('identity_mismatch');
  if (status.localDaemon !== 'running' || status.connectedDaemon !== 'reachable') refuse('unavailable');
  if (status.ownerEndpoint === undefined) return;
  if (typeof status.ownerEndpoint !== 'string' || !isAbsolute(status.ownerEndpoint)) refuse('unsupported');
  return status.ownerEndpoint;
}
export function verifyLocalTarget(target) {
  if (target.kind !== 'socket') refuse('unsupported');
  if (target.socketPath && isAbsolute(target.socketPath)) return;
  const url = new URL(target.url);
  const host = url.hostname;
  const local = host === 'localhost' || host === '[::1]' || (isIP(host) === 4 && host.startsWith('127.'));
  if (target.socketPath || !['ws:', 'wss:'].includes(url.protocol) || !local) refuse('unsupported');
}
function text(value) { if (typeof value !== 'string' || !value || value.length > 65536 || value.includes('\0')) refuse('invalid_input'); return value; }
function keys(object, allowed) {
  if (!object || typeof object !== 'object' || Array.isArray(object) || Object.keys(object).some(k => !allowed.includes(k))) refuse('invalid_input');
}
export function validate(request) {
  keys(request, ['version', 'operation', 'attempt_id', 'binding_revision', 'daemon_selector', 'payload']);
  if (request.version !== 1 || !operations.has(request.operation)) refuse('unsupported');
  const selector = request.daemon_selector ?? {};
  keys(selector, ['home', 'server_id', 'pid', 'started_at']);
  if (selector.pid !== undefined || selector.started_at !== undefined) {
    if (!Number.isSafeInteger(selector.pid) || selector.pid <= 0 || !selector.server_id) refuse('invalid_input');
    text(selector.started_at);
  }
  if (request.operation === 'writer-queue' && request.attempt_id === null) {
    if (!validBinding(request.binding_revision) || selector.pid === undefined || !selector.home) refuse('invalid_input');
  } else if (!['capability', 'inspect', 'resource-preview'].includes(request.operation) || request.attempt_id !== undefined && request.attempt_id !== null) {
    if (!validAttempt(request.attempt_id) || !validBinding(request.binding_revision)) refuse('invalid_input');
  }
  if (request.binding_revision != null && !validBinding(request.binding_revision)) refuse('invalid_input');
  const fields = {
    capability: ['cwd'], inspect: ['target', 'workspace_id', 'agent_id', 'cursor', 'page_size', 'workspace_setup'], 'resource-preview': ['target', 'workspace_id', 'agent_id', 'cursor', 'page_size'],
    'prepare-workspace': ['target', 'branch', 'base_commit', 'title', 'target_mode', 'workspace_id', 'creation_key'],
    'prepare-agent': ['workspace_id', 'cwd', 'agent_id', 'model', 'effort', 'role', 'context', 'prompt', 'codegraph', 'codegraph_command', 'labels', 'creation_key'],
    execute: ['agent_id', 'cwd', 'prompt', 'client_message_id', 'workspace_id', 'labels'],
    followup: ['agent_id', 'cwd', 'prompt', 'client_message_id', 'workspace_id', 'labels'],
    observe: ['agent_id', 'cwd'], wait: ['agent_id', 'cwd', 'timeout_ms'], interrupt: ['agent_id', 'cwd'],
    queue: ['agent_id', 'cwd'], withdraw: ['agent_id', 'cwd', 'client_message_id'],
    'writer-queue': ['agent_id', 'cwd', 'workspace_id'],
    timeline: ['agent_id', 'cwd', 'cursor', 'direction', 'limit', 'batch_before'],
    background: ['agent_id', 'cwd'], 'stop-background': ['agent_id', 'cwd', 'item_id', 'stop_token'],
    'archive-agent': ['agent_id', 'cwd', 'workspace_id', 'labels'], 'close-agent': ['agent_id', 'cwd', 'require_idle'],
    'reuse-agent': ['agent_id', 'cwd', 'workspace_id', 'previous_attempt_id', 'previous_labels', 'previous_session_id', 'previous_timeline_endpoint', 'model', 'effort', 'labels'],
  };
  const allowedFields = fields[request.operation];
  if (request.operation !== 'prepare-agent' && allowedFields.includes('agent_id') && allowedFields.includes('cwd'))
    allowedFields.push('native_cwd');
  keys(request.payload ?? {}, allowedFields);
  for (const [key, value] of Object.entries(request.payload ?? {})) {
    if (key === 'codegraph' || key === 'require_idle' || key === 'workspace_setup' || key === 'batch_before') { if (typeof value !== 'boolean') refuse('invalid_input'); }
    else if (key === 'timeout_ms') { if (!Number.isInteger(value) || value < 1 || value > 3600000) refuse('invalid_input'); }
    else if (key === 'page_size') { if (!Number.isInteger(value) || value < 1 || value > 100) refuse('invalid_input'); }
    else if (key === 'limit') { if (!Number.isInteger(value) || value < 1 || value > 100) refuse('invalid_input'); }
    else if (key === 'previous_timeline_endpoint') {
      keys(value, ['epoch', 'seq']);
      text(value.epoch);
      if (value.seq !== null && (!Number.isSafeInteger(value.seq) || value.seq < 0)) refuse('invalid_input');
    }
    else if (key === 'cursor' && request.operation === 'timeline') {
      keys(value, ['epoch', 'seq']);
      text(value.epoch);
      if (!Number.isInteger(value.seq) || value.seq < 0) refuse('invalid_input');
    }
    else if (key === 'target_mode') { if (!['directory', 'worktree'].includes(value)) refuse('invalid_input'); }
    else if (key === 'direction') { if (!['tail', 'before', 'after'].includes(value)) refuse('invalid_input'); }
    else if ((key === 'agent_id' && request.operation === 'prepare-agent')
        || (key === 'workspace_id' && request.operation === 'prepare-workspace')) {
      if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value)) refuse('invalid_input');
    }
    else if (key === 'labels' || key === 'previous_labels') { keys(value, ['trellis.control', 'trellis.child', 'trellis.attempt']); Object.values(value).forEach(text); }
    else text(value);
  }
  for (const [key, value] of Object.entries(selector)) if (key !== 'pid') text(value);
  return request;
}
export async function backgroundInventory(ref, client) {
  const snapshot = ref.current(), info = client.getLastServerInfoMessage?.();
  // On these verified releases, close clears the provider's inventory.
  // A nonarchived snapshot still includes every daemon-owned item's summary.
  if (hasClosedEmptyInventory(snapshot, info)) {
    return { items: [], evidence: `closed_nonarchived_snapshot_v${info.version}` };
  }
  const items = await client.listAgentBackgroundWork(ref.id);
  if (!Array.isArray(items)) refuse('invalid_response');
  return { items, evidence: 'native_inventory' };
}
function hasClosedEmptyInventory(snapshot, info) {
  return ['0.19.1', '0.20.3', '0.21.1', '0.21.3', '0.22.4', '0.23.2'].includes(info?.version) && info.features?.agentBackgroundWork === true
    && snapshot?.status === 'closed' && snapshot.internal !== true && !snapshot.activeTurn && snapshot.archivedAt === null
    && snapshot.backgroundWork === undefined;
}

function projectAgent(agent, info) {
  if (!agent) return null;
  const result = Object.fromEntries(['id', 'workspaceId', 'cwd', 'provider', 'model', 'status', 'archivedAt', 'backgroundWork', 'currentModeId', 'thinkingOptionId', 'effectiveThinkingOptionId', 'labels'].map(k => [k, agent[k] ?? null]));
  if (hasClosedEmptyInventory(agent, info)) result.backgroundWork = [];
  result.activeTurn = agent.activeTurn ? { id: agent.activeTurn.turnId ?? null } : null;
  result.runtimeInfo = agent.runtimeInfo ? Object.fromEntries(['provider', 'model', 'modeId', 'thinkingOptionId'].map(k => [k, agent.runtimeInfo[k] ?? null])) : null;
  const persisted = agent.persistence?.provider === agent.provider ? agent.persistence?.sessionId : null;
  const running = agent.runtimeInfo?.provider === agent.provider ? agent.runtimeInfo?.sessionId : null;
  const session = persisted ?? running;
  result.native_session_id = typeof session === 'string' && session
    && !(persisted && running && persisted !== running) ? session : null;
  return result;
}
function workspace(w) {
  if (!w) return null;
  return Object.fromEntries(['id', 'projectId', 'projectRootPath', 'workspaceDirectory', 'workspaceKind', 'setupStatus', 'status', 'branch'].map(k => [k, w[k] ?? null]));
}
function uncreated(snapshot, kind, key, id, workspaceId) {
  if (!id || snapshot?.kind !== kind || snapshot.idempotencyKey !== key
      || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 0
      || snapshot.phase !== 'failed' || snapshot.failedStage !== kind
      || snapshot.outcomeUnknown !== false || snapshot.agent
      || (kind === 'workspace' ? snapshot.workspace || snapshot.workspaceId !== id || snapshot.agentId !== null
        : snapshot.agentId !== id || snapshot.workspaceId !== workspaceId)) return null;
  return Object.fromEntries(['kind', 'idempotencyKey', 'revision', 'phase', 'workspaceId',
    'agentId', 'failedStage', 'outcomeUnknown'].map(field => [field, snapshot[field]]));
}
export async function perform(request, api, client, identity, tools = {}) {
  if (request.daemon_selector?.pid !== undefined &&
      (request.daemon_selector.pid !== identity.pid || request.daemon_selector.started_at !== identity.started_at ||
       request.daemon_selector.server_id !== identity.server_id)) refuse('identity_mismatch');
  const p = request.payload ?? {}, op = request.operation === 'resource-preview' ? 'inspect' : request.operation;
  const methods = {
    capability: [[api.providers, 'listModels'], [api.providers, 'listModes']],
    'prepare-workspace': [[api.workspaces, 'create']],
    'prepare-agent': [[api.workspaces, 'ref']],
    execute: [[api.agents, 'ref'], [client, 'sendAgentMessage']], followup: [[api.agents, 'ref'], [client, 'sendAgentMessage']],
    observe: [[api.agents, 'ref']], wait: [[api.agents, 'ref']], interrupt: [[api.agents, 'ref']],
    inspect: [[api.agents, p.agent_id ? 'ref' : 'list'], [api.config, 'get'], [api.projects, 'list']],
    queue: [[api.agents, 'ref'], [client, 'listAgentQueue']],
    'writer-queue': [[api.agents, 'ref'], [client, 'listAgentQueue']],
    withdraw: [[api.agents, 'ref'], [client, 'withdrawAgentQueueItem']],
    timeline: [[api.agents, 'ref'], [client, 'fetchAgentTimeline']],
    background: [[api.agents, 'ref'], [client, 'listAgentBackgroundWork']],
    'stop-background': [[api.agents, 'ref'], [client, 'stopAgentBackgroundWork'], [client, 'listAgentBackgroundWork']],
    'archive-agent': [[api.agents, 'ref'], [api.agents, 'list'], [client, 'archiveAgent']],
    'close-agent': [[api.agents, 'ref']],
    'reuse-agent': [[api.agents, 'ref'], [client, 'listAgentQueue'], [client, 'listAgentBackgroundWork'], [client, 'updateAgent'], [client, 'refreshAgent']],
  };
  if (op !== 'reuse-agent' && methods[op]?.some(([object, key]) => typeof object?.[key] !== 'function')) refuse('unsupported');
  async function verifyWorkspace(expectedCwd) {
    if (typeof api.workspaces?.ref !== 'function') refuse('unsupported');
    const space = api.workspaces.ref(p.workspace_id);
    await space.refresh();
    const mapping = space.current();
    try {
      if (mapping?.id !== p.workspace_id
          || realpathSync(mapping.workspaceDirectory) !== realpathSync(expectedCwd)) refuse('identity_mismatch');
    } catch { refuse('identity_mismatch'); }
  }
  async function agent() {
    const ref = api.agents.ref(text(p.agent_id));
    await ref.refresh();
    const current = ref.current();
    const expectedCwd = text(p.cwd);
    if (!current || current.id !== p.agent_id) refuse('identity_mismatch');
    const attempt = op === 'reuse-agent' ? text(p.previous_attempt_id) : request.attempt_id;
    if (op === 'writer-queue') {
      if (current.workspaceId !== text(p.workspace_id) || current.status !== 'closed' || current.activeTurn
          || current.archivedAt || projectAgent(current, client.getLastServerInfoMessage?.()).backgroundWork?.length !== 0)
        refuse('identity_mismatch');
    } else if (current.labels?.['trellis.attempt'] !== attempt) refuse('identity_mismatch');
    if (['execute', 'followup'].includes(op) && (p.workspace_id !== undefined || p.labels !== undefined)) {
      if (current.workspaceId !== p.workspace_id || ['trellis.control', 'trellis.child', 'trellis.attempt']
        .some(key => !p.labels?.[key] || current.labels?.[key] !== p.labels[key])) refuse('identity_mismatch');
      await verifyWorkspace(expectedCwd);
    }
    if (admissionOperations.has(op) || existsSync(current.cwd) || existsSync(expectedCwd)) {
      try {
        if (realpathSync(current.cwd) !== realpathSync(expectedCwd)) refuse('identity_mismatch');
      } catch { refuse('identity_mismatch'); }
    } else if (current.cwd !== (p.native_cwd ?? expectedCwd) || !isAbsolute(expectedCwd)
        || !isAbsolute(p.native_cwd ?? expectedCwd)) refuse('identity_mismatch');
    return ref;
  }
  if (op === 'capability') {
    const cwd = text(p.cwd);
    const info = client.getLastServerInfoMessage();
    return { identity, sdk_version: metadata.dependencies['@getpaseo/client'], daemon_version: info.version, protocol: 1, timeline_batch: true,
      timeline_input_sources: typeof client.fetchAgentTimeline === 'function', creation_lifecycle: info.features?.creationLifecycle === true
        && typeof api.workspaces?.create === 'function' && typeof api.workspaces?.ref === 'function'
        && typeof api.agents?.ref === 'function',
      features: { queue: info.features?.nonAgentMessageQueue === true && typeof client.sendAgentMessage === 'function',
        queue_management: info.features?.agentMessageQueue === true && typeof client.listAgentQueue === 'function'
          && typeof client.withdrawAgentQueueItem === 'function',
        background_work: info.features?.agentBackgroundWork === true && typeof client.listAgentBackgroundWork === 'function'
          && typeof client.stopAgentBackgroundWork === 'function',
        runtime_close: false },
      models: await api.providers.listModels('codex', { cwd }), modes: await api.providers.listModes('codex', { cwd }) };
  }
  if (op === 'prepare-workspace') {
    let source, title;
    try {
      const target = realpathSync(text(p.target));
      source = p.target_mode === 'directory' ? { kind: 'directory', path: target }
        : { kind: 'worktree', cwd: target, action: 'branch-off', baseBranch: text(p.base_commit), branchName: text(p.branch) };
      title = text(p.title);
    } catch {
      refuse('workspace_not_submitted');
    }
    const key = p.creation_key ?? createHash('sha256').update(JSON.stringify([request.attempt_id, request.binding_revision, source])).digest('hex');
    let latest, ref;
    try {
      ref = await api.workspaces.create({ source, title, background: true,
        ...(p.workspace_id ? { workspaceId: p.workspace_id } : {}),
        idempotencyKey: key, onEvent: snapshot => { latest = snapshot; } });
    } catch (error) {
      const failure = p.creation_key && uncreated(latest, 'workspace', key, p.workspace_id);
      if (failure) return { identity, creation_failure: failure };
      throw error;
    }
    await ref.refresh();
    return { identity, workspace: workspace(ref.current()) };
  }
  if (op === 'prepare-agent') {
    let agents, input;
    try {
      const cwd = realpathSync(text(p.cwd));
      const config = { provider: `codex/${text(p.model)}`, thinkingOptionId: text(p.effort), modeId: 'full-access', systemPrompt: text(p.role) };
      if (p.codegraph) {
        const command = text(p.codegraph_command);
        if (!isAbsolute(command) || !statSync(command).isFile()) refuse('invalid_input');
        accessSync(command, constants.X_OK);
        // The daemon may have a narrower PATH than the controller that admitted the tool.
        config.mcpServers = { codegraph: { type: 'stdio', command, args: ['serve', '--mcp', '--bound-worktree', cwd] } };
      }
      const fingerprint = JSON.stringify({ config, cwd, workspace: p.workspace_id, agent: p.agent_id, context: p.context, prompt: p.prompt, labels: p.labels });
      agents = api.workspaces.ref(text(p.workspace_id)).agents;
      if (typeof agents?.create !== 'function') refuse('unsupported');
      input = { config, env: { TRELLIS_DELEGATION_CONTEXT: text(p.context) },
        ...(p.agent_id ? { agentId: text(p.agent_id) } : {}), ...(p.prompt ? { prompt: text(p.prompt) } : {}),
        labels: p.labels, idempotencyKey: p.creation_key ?? createHash('sha256').update(request.attempt_id + request.binding_revision + fingerprint).digest('hex') };
    } catch {
      refuse('agent_not_submitted');
    }
    let latest, ref;
    try {
      ref = await agents.create({ ...input, onEvent: snapshot => { latest = snapshot; } });
    } catch (error) {
      const failure = p.creation_key && uncreated(latest, 'agent', input.idempotencyKey, p.agent_id, p.workspace_id);
      if (failure) return { identity, creation_failure: failure };
      throw error;
    }
    await ref.refresh();
    return { identity, agent: projectAgent(ref.current()) };
  }
  if (['execute', 'followup'].includes(op)) {
    const ref = await agent();
    if (client.getLastServerInfoMessage()?.features?.nonAgentMessageQueue !== true) refuse('unsupported');
    const messageId = text(p.client_message_id);
    const receipt = await client.sendAgentMessage(ref.id, text(p.prompt), { messageId, activeTurnBehavior: 'queue' });
    if (receipt?.messageId && receipt.messageId !== messageId) refuse('invalid_response');
    return { identity, send_returned: true, delivery_proven: false, agent_id: ref.id, message_id: messageId, receipt };
  }
  if (['queue', 'writer-queue', 'withdraw', 'reuse-agent'].includes(op)) {
    let reuseSubmitted = false;
    try {
      if (op === 'reuse-agent' && methods[op].some(([object, key]) => typeof object?.[key] !== 'function')) refuse('unsupported');
      const ref = await agent();
      if (client.getLastServerInfoMessage()?.features?.agentMessageQueue !== true) refuse('unsupported');
      if (op === 'withdraw') {
        const messageId = text(p.client_message_id);
        const result = await client.withdrawAgentQueueItem(ref.id, messageId);
        if (result?.withdrawn === true && result.item?.id === messageId) return { identity, message_id: messageId, withdrawn: true };
        if (result?.withdrawn === false && ['not_found', 'already_dispatching'].includes(result.reason)) return { identity, message_id: messageId, withdrawn: false, reason: result.reason };
        refuse('invalid_response');
      }
      const queue = await client.listAgentQueue(ref.id);
      if (typeof queue?.held !== 'boolean' || !Array.isArray(queue.items)) refuse('invalid_response');
      const items = queue.items.map(item => {
        if (!item || typeof item.id !== 'string' || !Number.isInteger(item.seq) || !['queued', 'dispatching'].includes(item.state) || typeof item.held !== 'boolean') refuse('invalid_response');
        return { id: item.id, seq: item.seq, state: item.state, held: item.held };
      });
      if (new Set(items.map(item => item.id)).size !== items.length) refuse('invalid_response');
      if (op === 'writer-queue') {
        await agent();
        return { identity, held: queue.held, items };
      }
      if (op === 'queue') return { identity, held: queue.held, items };
      const current = ref.current();
      if (current.status !== 'closed' || current.activeTurn || current.archivedAt || current.internal === true
          || current.workspaceId !== p.workspace_id
          || current.labels?.['trellis.attempt'] !== p.previous_attempt_id || items.length || queue.held
          || current.provider !== 'codex' || current.model !== text(p.model) || current.currentModeId !== 'full-access'
          || (current.effectiveThinkingOptionId ?? current.thinkingOptionId) !== text(p.effort)
          || (await backgroundInventory(ref, client)).items.length) refuse('identity_mismatch');
      if (p.previous_labels !== undefined || p.previous_session_id !== undefined) {
        if (!p.previous_session_id || ['trellis.control', 'trellis.child', 'trellis.attempt']
          .some(key => !p.previous_labels?.[key] || current.labels?.[key] !== p.previous_labels[key])
          || projectAgent(current).native_session_id !== p.previous_session_id) refuse('identity_mismatch');
        await verifyWorkspace(p.cwd);
      }
      async function verifyAcceptedEndpoint() {
        if (p.previous_timeline_endpoint === undefined) return;
        if (typeof client.fetchAgentTimeline !== 'function') refuse('unsupported');
        const page = await client.fetchAgentTimeline(ref.id, { direction: 'tail', limit: 1 });
        const endpoint = p.previous_timeline_endpoint;
        if (page?.error || page?.epoch !== endpoint.epoch
            || ['reset', 'staleCursor', 'gap', 'hasNewer'].some(key => page[key] !== false)
            || !Array.isArray(page.entries)
            || (endpoint.seq === null ? page.entries.length || page.hasOlder !== false || page.endCursor != null
              : page.endCursor?.epoch !== endpoint.epoch || page.endCursor?.seq !== endpoint.seq))
          refuse('identity_mismatch');
      }
      await verifyAcceptedEndpoint();
      reuseSubmitted = true;
      await client.updateAgent(ref.id, { labels: p.labels });
      await ref.refresh();
      if (['trellis.control', 'trellis.child', 'trellis.attempt'].some(key =>
        p.labels?.[key] !== undefined && ref.current()?.labels?.[key] !== p.labels[key])
          || p.previous_session_id !== undefined && projectAgent(ref.current()).native_session_id !== p.previous_session_id)
        refuse('identity_mismatch');
      await client.refreshAgent(ref.id);
      await ref.refresh();
      const refreshed = ref.current();
      if (refreshed?.workspaceId !== p.workspace_id || refreshed.archivedAt || refreshed.internal === true || refreshed.activeTurn
          || refreshed.provider !== 'codex'
          || refreshed.model !== p.model || refreshed.currentModeId !== 'full-access'
          || (refreshed.effectiveThinkingOptionId ?? refreshed.thinkingOptionId) !== p.effort
          || ['trellis.control', 'trellis.child', 'trellis.attempt'].some(key =>
            p.labels?.[key] !== undefined && refreshed.labels?.[key] !== p.labels[key])
          || p.previous_session_id !== undefined && projectAgent(refreshed).native_session_id !== p.previous_session_id)
        refuse('identity_mismatch');
      await verifyAcceptedEndpoint();
      if (p.previous_labels !== undefined) await verifyWorkspace(p.cwd);
      return { identity, agent: projectAgent(ref.current()) };
    } catch (error) {
      if (op === 'reuse-agent' && !reuseSubmitted) refuse('reuse_not_submitted');
      throw error;
    }
  }
  if (op === 'timeline') {
    const ref = await agent();
    async function projectPage(direction, cursor) {
      const page = await client.fetchAgentTimeline(ref.id, { direction, cursor, limit: p.limit ?? 100 });
      if (page?.error || !Array.isArray(page?.entries) || typeof page.epoch !== 'string'
          || ['reset', 'staleCursor', 'gap', 'hasOlder', 'hasNewer'].some(key => typeof page[key] !== 'boolean')) refuse('invalid_response');
      return { identity, epoch: page.epoch, reset: page.reset, stale_cursor: page.staleCursor, gap: page.gap,
        has_older: page.hasOlder, has_newer: page.hasNewer, start_cursor: page.startCursor, end_cursor: page.endCursor,
        entries: page.entries.map(row => {
        if (!row?.item || !Number.isInteger(row.seqStart) || !Number.isInteger(row.seqEnd)) refuse('invalid_response');
        const item = row.item;
        const prefix = item.type === 'tool_call' && typeof item.callId === 'string'
          ? ['paseo-agent-message:', 'paseo-change-request:', 'paseo-system:'].find(value => item.callId.startsWith(value)) : null;
        if (item.agentMessage && !prefix) refuse('invalid_response');
        const source = prefix === 'paseo-agent-message:' ? (item.agentMessage ? 'agent_message' : 'agent_notification')
          : prefix === 'paseo-change-request:' ? 'change_request' : 'schedule';
        const ids = prefix ? [item.callId.slice(prefix.length)]
          : item.type === 'user_message' ? [...new Set([item.clientMessageId, item.messageId].filter(id => typeof id === 'string' && id))] : [];
        if (prefix && !ids[0]) refuse('invalid_response');
        return { kind: prefix ? 'native_message' : item.type, ...(prefix ? { source_kind: source } : {}),
          turn_id: row.turnId ?? null, seq_start: row.seqStart, seq_end: row.seqEnd, message_ids: ids };
        }) };
    }
    const first = await projectPage(p.direction ?? (p.cursor ? 'after' : 'tail'), p.cursor);
    if (p.batch_before !== true) return first;
    const pages = [first];
    let bytes = Buffer.byteLength(JSON.stringify(first));
    for (let previous = first; pages.length < 8 && previous.has_older;) {
      if (previous.gap || previous.stale_cursor || !previous.start_cursor) break;
      const next = await projectPage('before', previous.start_cursor);
      const size = Buffer.byteLength(JSON.stringify(next));
      if (bytes + size > MAX_BYTES - 4096) break;
      pages.push(next);
      bytes += size;
      if (next.epoch !== first.epoch || next.reset || next.start_cursor?.seq >= previous.start_cursor.seq) break;
      previous = next;
    }
    return { identity, pages };
  }
  if (['background', 'stop-background'].includes(op)) {
    const ref = await agent();
    const { items, evidence } = await backgroundInventory(ref, client);
    if (op === 'stop-background') {
      const item = items.find(item => item.id === text(p.item_id) && item.stopToken === text(p.stop_token));
      if (!item || item.canStop !== true) refuse('identity_mismatch');
      await client.stopAgentBackgroundWork(ref.id, item);
      return { identity, item_id: item.id, stop_returned: true, writer_stop_proven: false };
    }
    return { identity, evidence, items: items.map(item => {
      if (typeof item.id !== 'string' || typeof item.kind !== 'string' || typeof item.startedAt !== 'string') refuse('invalid_response');
      return { id: item.id, kind: item.kind, started_at: item.startedAt,
        can_stop: item.canStop === true, stop_token: item.stopToken ?? null };
    }) };
  }
  if (op === 'archive-agent') {
    const ref = await agent();
    const current = ref.current();
    if (p.workspace_id && p.workspace_id !== current.workspaceId) refuse('identity_mismatch');
    if (p.labels && ['trellis.control', 'trellis.child', 'trellis.attempt']
      .some(key => !p.labels[key] || current.labels?.[key] !== p.labels[key])) refuse('identity_mismatch');
    if (current.archivedAt) return { identity, agent: projectAgent(current), writer_stop_proven: false };
    if (current.status !== 'closed' || current.activeTurn || current.backgroundWork?.length)
      refuse('identity_mismatch');
    if (typeof client.listAgentQueue !== 'function' || typeof client.listAgentBackgroundWork !== 'function') refuse('unsupported');
    const [queued, background] = await Promise.all([
      client.listAgentQueue(ref.id), backgroundInventory(ref, client),
    ]);
    if (typeof queued?.held !== 'boolean' || queued.items?.length !== 0
        || background.items.length !== 0) refuse('invalid_response');
    // Paseo's native archive cascades to its own children. A delegated row
    // authorizes only this Agent, not any children created outside Trellis.
    let cursor;
    const seen = new Set();
    do {
      const page = await api.agents.list({ cursor, limit: 100, includeArchived: false, includeBackground: true });
      if (!Array.isArray(page.entries) || !page.pageInfo || !('nextCursor' in page.pageInfo)) refuse('invalid_response');
      if (page.entries.some(({ agent, ...entry }) => (agent ?? entry).labels?.['paseo.parent-agent-id'] === ref.id))
        refuse('identity_mismatch');
      cursor = page.pageInfo.nextCursor;
      if (cursor != null && (typeof cursor !== 'string' || !cursor || seen.has(cursor))) refuse('invalid_response');
      if (cursor != null) seen.add(cursor);
    } while (cursor != null);
    await ref.refresh();
    if (ref.current()?.status !== 'closed' || ref.current()?.activeTurn
        || ref.current()?.labels?.['trellis.attempt'] !== request.attempt_id) refuse('identity_mismatch');
    await client.archiveAgent(ref.id);
    await ref.refresh();
    return { identity, agent: projectAgent(ref.current()), writer_stop_proven: false };
  }
  if (op === 'interrupt' || op === 'close-agent') {
    // Neither cancelAgent nor kill_agent can bind an expected turn at dispatch.
    await agent();
    refuse('unsupported');
  }
  if (['observe', 'wait'].includes(op)) {
    const ref = await agent();
    let waitStatus;
    if (op === 'wait' && ref.activeTurn) {
      if (!Number.isInteger(p.timeout_ms) || p.timeout_ms < 1 || p.timeout_ms > 3600000) refuse('invalid_input');
      waitStatus = (await ref.waitForFinish(p.timeout_ms)).status;
    }
    await ref.refresh();
    return { identity, agent: projectAgent(ref.current()), wait_status: waitStatus, writer_stop_proven: false };
  }
  const agents = [], workspaces = [];
  const serverInfo = client.getLastServerInfoMessage?.();
  let cursor = p.cursor, bytes = 4096;
  if (p.cursor && !p.page_size || p.agent_id && (p.cursor || p.page_size)) refuse('invalid_input');
  if (p.agent_id) {
    const ref = api.agents.ref(p.agent_id);
    await ref.refresh();
    const current = ref.current();
    if (current && current.id !== p.agent_id) refuse('identity_mismatch');
    if (current) agents.push(projectAgent(current, serverInfo));
  } else {
    const cursors = new Set(p.cursor ? [p.cursor] : []);
    do {
      const page = await api.agents.list({ cursor, limit: p.page_size ?? 100, includeArchived: true, includeBackground: true });
      if (!Array.isArray(page.entries) || !page.pageInfo || !('nextCursor' in page.pageInfo)) refuse('invalid_response');
      for (const entry of page.entries) {
        const current = entry.agent ?? entry;
        if (p.workspace_id && current.workspaceId !== p.workspace_id) continue;
        const projected = projectAgent(current, serverInfo);
        bytes += Buffer.byteLength(JSON.stringify(projected));
        if (bytes > MAX_BYTES) refuse('response_limit');
        agents.push(projected);
      }
      cursor = page.pageInfo.nextCursor;
      if (cursor != null && (typeof cursor !== 'string' || !cursor || cursors.has(cursor))) refuse('invalid_response');
      if (cursor != null) cursors.add(cursor);
      if (p.page_size) break;
    } while (cursor != null);
  }
  if (p.workspace_id) {
    const ref = api.workspaces.ref(text(p.workspace_id));
    await ref.refresh();
    workspaces.push(workspace(ref.current()));
  }
  let workspace_setup;
  if (p.workspace_setup) {
    if (!p.workspace_id || workspaces[0]?.id !== p.workspace_id) refuse('identity_mismatch');
    if (typeof client.fetchWorkspaceSetupStatus !== 'function') refuse('unsupported');
    const result = await client.fetchWorkspaceSetupStatus(p.workspace_id);
    if (result?.workspaceId !== p.workspace_id) refuse('identity_mismatch');
    const status = result.snapshot?.status;
    workspace_setup = ['running', 'completed', 'failed', 'blocked'].includes(status) ? status : null;
    if (workspace_setup === 'completed' && result.snapshot.error !== null) workspace_setup = 'failed';
  }
  const config = await api.config.get();
  // Only project lifecycle settings are projected. Provider env/keys never leave the client.
  const projects = await api.projects.list();
  const result = { identity, agents, workspaces, projects: projects.projects?.map(x => ({ id: x.projectId, path: x.projectRootPath })), lifecycle: { autoArchiveAfterMerge: config.config?.autoArchiveAfterMerge ?? null },
    ...(p.workspace_setup ? { workspace_setup } : {}),
    ...(p.page_size ? { page_info: {next_cursor:cursor ?? null,complete:cursor == null} } : {}) };
  if (Buffer.byteLength(JSON.stringify(result)) > MAX_BYTES - 4096) refuse('response_limit');
  return result;
}
export async function dispatch(input) {
  const request = validate(input);
  const { createHostClient, parseHostTarget } = await import('@getpaseo/client/node');
  const { nativeTools } = await import('./native-tools.js');
  const { createPaseoApi } = await import('@getpaseo/client');
  const { resolvePaseoHome, readDaemonInstance, waitForDaemonReady, isSameDaemonInstance, readLocalCredentialForTarget } = await import('@getpaseo/server/daemon-control');
  const home = realpathSync(request.daemon_selector?.home ?? resolvePaseoHome(process.env));
  const policy = admissionOperations.has(request.operation) ? lifecyclePolicy(home) : null;
  const original = await readDaemonInstance(home);
  if (!original) refuse('unavailable');
  const instance = await waitForDaemonReady(home, { timeoutMs: 15000, instance: original });
  if (process.env.PASEO_HOST && process.env.PASEO_HOST !== instance.listen) refuse('identity_mismatch');
  if (!isSameDaemonInstance(original, instance) || instance.hostname !== hostname() || !instance.serverId || (request.daemon_selector?.server_id && request.daemon_selector.server_id !== instance.serverId)) refuse('identity_mismatch');
  const endpoint = localOwnerEndpoint(home, instance) ?? instance.listen;
  const target = parseHostTarget(endpoint);
  verifyLocalTarget(target);
  const credential = endpoint === instance.listen ? readLocalCredentialForTarget(home, instance.listen) : undefined;
  const client = createHostClient(endpoint, { clientId: `trellis-${randomUUID()}`, clientType: 'cli', appVersion: 'trellis-adapter-v1', localCredential: () => credential, connectTimeoutMs: 15000, reconnect: { enabled: false } });
  let api;
  try {
    await client.connect();
    verifyDaemonInfo(client.getLastServerInfoMessage(), instance.serverId);
    verifyReadyDaemonInstance(instance, await readDaemonInstance(home), isSameDaemonInstance);
    api = createPaseoApi(client);
    const observations = await perform(request, api, client, { server_id: instance.serverId, home, pid: instance.pid, started_at: instance.startedAt },
      nativeTools(target, credential, client.getLastServerInfoMessage().version));
    verifyReadyDaemonInstance(instance, await readDaemonInstance(home), isSameDaemonInstance);
    return policy ? { ...observations, lifecycle_policy: policy } : observations;
  } finally { if (api) await api.dispose(); await client.close(); }
}
