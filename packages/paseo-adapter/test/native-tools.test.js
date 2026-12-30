import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { nativeTools } from '../src/native-tools.js';

test('public stateless MCP handles JSON and SSE, exact target, denial and bad replies', async () => {
  let mode = 'list', called;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(request.url, '/mcp/agents');
    assert.equal(request.headers.authorization, 'Bearer fixture-native-credential');
    assert.equal(request.headers['mcp-protocol-version'], '2025-03-26');
    if (mode === 'denied') { response.writeHead(401).end(); return; }
    if (mode === 'large') { response.writeHead(200).end('x'.repeat(256 * 1024 + 1)); return; }
    called = rpc;
    const value = { jsonrpc: '2.0', id: mode === 'wrong-id' ? 'wrong' : rpc.id,
      result: mode === 'list' ? { tools: [{ name: 'kill_agent', inputSchema: { properties: { agentId: { type: 'string' } } } }] }
        : mode === 'tool-error' ? { isError: true } : { structuredContent: { success: true } } };
    if (mode === 'list') response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    else response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(`: heartbeat\r\n\r\nevent: message\r\ndata: ${JSON.stringify(value)}\r\n\r\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const target = { url: `ws://127.0.0.1:${server.address().port}/ws` };
  const tools = nativeTools(target, 'fixture-native-credential');
  try {
    assert.equal(await tools.canClose(), true);
    mode = 'close';
    await tools.close('exact-agent');
    assert.deepEqual(called.params, { name: 'kill_agent', arguments: { agentId: 'exact-agent' } });
    for (const [condition, category] of [['denied', 'unauthorized'], ['large', 'response_limit'],
      ['wrong-id', 'invalid_response'], ['tool-error', 'native_error']]) {
      mode = condition;
      await assert.rejects(tools.close('exact-agent'), { category });
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('verified releases check the native local Agent route without enabling or querying external MCP', async () => {
  const paths = [];
  let denied = false;
  const server = http.createServer(async (request, response) => {
    paths.push(request.url);
    assert.equal(request.headers.authorization, 'Bearer fixture-native-credential');
    if (request.url !== '/_internal/mcp/agents') {
      response.writeHead(404).end();
      return;
    }
    if (denied) {
      response.writeHead(401).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const rpc = JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(rpc.method, 'tools/list');
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id: rpc.id, result: { tools: [
        { name: 'kill_agent', inputSchema: { properties: { agentId: { type: 'string' } } } },
      ] },
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const target = { url: `ws://127.0.0.1:${server.address().port}/ws` };
  try {
    for (const version of ['0.22.4', '0.23.2']) {
      const tools = nativeTools(target, 'fixture-native-credential', version);
      denied = false;
      assert.equal(await tools.canClose(), true);
      denied = true;
      await assert.rejects(tools.canClose(), { category: 'unauthorized' });
    }
    assert.deepEqual(paths, Array(4).fill('/_internal/mcp/agents'));
  } finally { await new Promise(resolve => server.close(resolve)); }
});
