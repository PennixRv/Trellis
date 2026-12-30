import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';

const MAX_BYTES = 256 * 1024;
function failure(category) { return Object.assign(new Error(category), { category }); }

// Paseo exposes runtime-only kill_agent through its public stateless MCP endpoint.
// Use the native endpoint and credential; never inspect an agent's injected tokens.
async function callNativeTool(target, credential, route, method, params) {
  const id = randomUUID();
  const body = JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const url = target.socketPath ? new URL('http://localhost/mcp/agents') : new URL(target.url);
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:';
  url.pathname = route;
  url.search = '';
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.request(url, {
      ...(target.socketPath ? { socketPath: target.socketPath } : {}),
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': '2025-03-26',
        'Content-Length': Buffer.byteLength(body),
        ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
      },
    }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(failure(response.statusCode === 401 || response.statusCode === 403 ? 'unauthorized' : 'unsupported'));
        return;
      }
      const chunks = [];
      let bytes = 0;
      response.on('error', reject);
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > MAX_BYTES) response.destroy(failure('response_limit'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          const type = response.headers['content-type']?.split(';')[0].trim();
          const replies = type === 'application/json' ? [JSON.parse(text)]
            : type === 'text/event-stream' ? text.split(/\r?\n\r?\n/).flatMap(event => {
              const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
                .map(line => line.slice(5).replace(/^ /, '')).join('\n');
              return data ? [JSON.parse(data)] : [];
            }) : [];
          const matches = replies.filter(reply => reply.jsonrpc === '2.0' && reply.id === id);
          if (matches.length !== 1) throw failure('invalid_response');
          if (matches[0].error) throw failure('native_error');
          resolve(matches[0].result);
        } catch (error) { reject(error.category ? error : failure('invalid_response')); }
      });
    });
    request.setTimeout(60000, () => request.destroy(failure('outcome_unknown')));
    request.on('error', reject);
    request.end(body);
  });
}

export function nativeTools(target, credential, daemonVersion) {
  // 0.22.4 separates local Agent tools from the independently enabled external MCP service.
  const route = ['0.22.4', '0.23.2'].includes(daemonVersion) ? '/_internal/mcp/agents' : '/mcp/agents';
  return {
    async canClose() {
      const result = await callNativeTool(target, credential, route, 'tools/list', {});
      return Array.isArray(result?.tools) && result.tools.some(tool => tool.name === 'kill_agent'
        && tool.inputSchema?.properties?.agentId?.type === 'string');
    },
    async close(agentId) {
      const result = await callNativeTool(target, credential, route, 'tools/call',
        { name: 'kill_agent', arguments: { agentId } });
      if (result?.isError || result?.structuredContent?.success !== true) throw failure('native_error');
    },
  };
}
