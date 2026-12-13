// src/features/mcp/server.js
//
// Zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 server over stdio.
// Always emits strictly framed newline-delimited JSON-RPC responses on `output`
// (saved directly before any console redirection) and accepts both newline-
// delimited JSON and Content-Length framed requests on `input`.

const packageJson = require('../../../package.json');
const { TOOL_DEFINITIONS, RESOURCE_DEFINITIONS, callTool, readResource } = require('./tools');

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];

function createJsonRpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error: err };
}

function createMcpServer({
  input = process.stdin,
  output = process.stdout,
  serverInfo = { name: 'devcompass', version: packageJson.version },
  callToolFn = callTool,
  readResourceFn = readResource
} = {}) {
  // Bind output.write early so tool stdout suppression never blocks MCP frames.
  const rawWrite = output.write.bind(output);
  let buffer = Buffer.alloc(0);
  let inputEnded = false;
  let stopped = false;
  let inFlight = new Set();
  let resolveDone = null;

  function sendMessage(payload) {
    if (stopped || output.destroyed) return;
    rawWrite(`${JSON.stringify(payload)}\n`);
  }

  function negotiateVersion(clientVersion) {
    if (typeof clientVersion === 'string' && SUPPORTED_PROTOCOL_VERSIONS.includes(clientVersion)) {
      return clientVersion;
    }
    return SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1];
  }

  async function dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg && typeof msg === 'object' && 'id' in msg) {
        sendMessage(createJsonRpcError(msg.id, -32600, 'Invalid JSON-RPC 2.0 Request'));
      }
      return;
    }

    const isNotification = msg.id === undefined || msg.id === null;
    const { id, method, params = {} } = msg;

    try {
      if (method === 'initialize') {
        const result = {
          protocolVersion: negotiateVersion(params.protocolVersion),
          capabilities: { tools: {}, resources: {} },
          serverInfo
        };
        if (!isNotification) sendMessage({ jsonrpc: '2.0', id, result });
        return;
      }

      if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
        return;
      }

      if (method === 'ping') {
        if (!isNotification) sendMessage({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        if (!isNotification) sendMessage({ jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } });
        return;
      }

      if (method === 'tools/call') {
        if (!params || typeof params.name !== 'string') {
          if (!isNotification) sendMessage(createJsonRpcError(id, -32602, 'Invalid params: tool "name" is required'));
          return;
        }
        try {
          const result = await callToolFn(params.name, params.arguments || {});
          if (!isNotification) sendMessage({ jsonrpc: '2.0', id, result });
        } catch (toolError) {
          if (!isNotification) {
            if (toolError.code === -32602) {
              sendMessage(createJsonRpcError(id, -32602, toolError.message));
            } else {
              sendMessage({
                jsonrpc: '2.0',
                id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: toolError.message || 'Tool execution failed' }]
                }
              });
            }
          }
        }
        return;
      }

      if (method === 'resources/list') {
        if (!isNotification) sendMessage({ jsonrpc: '2.0', id, result: { resources: RESOURCE_DEFINITIONS } });
        return;
      }

      if (method === 'resources/read') {
        if (!params || typeof params.uri !== 'string') {
          if (!isNotification) sendMessage(createJsonRpcError(id, -32602, 'Invalid params: resource "uri" is required'));
          return;
        }
        const result = readResourceFn(params.uri);
        if (!isNotification) sendMessage({ jsonrpc: '2.0', id, result });
        return;
      }

      if (!isNotification) {
        sendMessage(createJsonRpcError(id, -32601, `Method not found: ${method}`));
      }
    } catch (err) {
      if (!isNotification) {
        const code = typeof err.code === 'number' ? err.code : -32603;
        sendMessage(createJsonRpcError(id, code, err.message || 'Internal error'));
      }
    }
  }

  function scheduleMessage(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      sendMessage(createJsonRpcError(null, -32700, `Parse error: ${err.message}`));
      return;
    }

    const p = dispatchMessage(parsed).finally(() => {
      inFlight.delete(p);
      if (inputEnded && inFlight.size === 0 && resolveDone) {
        resolveDone();
        resolveDone = null;
      }
    });
    inFlight.add(p);
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      const asStr = buffer.toString('utf8');
      if (/^Content-Length:/i.test(asStr.trimStart())) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const altEnd = headerEnd === -1 ? buffer.indexOf('\n\n') : -1;
        const sepIdx = headerEnd !== -1 ? headerEnd : altEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (sepIdx === -1) return;

        const headerText = buffer.slice(0, sepIdx).toString('utf8');
        const lenMatch = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) {
          buffer = buffer.slice(sepIdx + sepLen);
          sendMessage(createJsonRpcError(null, -32600, 'Missing Content-Length header'));
          continue;
        }
        const bodyLen = parseInt(lenMatch[1], 10);
        const bodyStart = sepIdx + sepLen;
        if (buffer.length < bodyStart + bodyLen) return;
        const body = buffer.slice(bodyStart, bodyStart + bodyLen).toString('utf8');
        buffer = buffer.slice(bodyStart + bodyLen);
        if (body.trim()) scheduleMessage(body);
        continue;
      }

      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) return;
      const line = buffer.slice(0, nlIdx).toString('utf8').replace(/\r$/, '');
      buffer = buffer.slice(nlIdx + 1);
      if (line.trim()) scheduleMessage(line);
    }
  }

  function onData(chunk) {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    buffer = Buffer.concat([buffer, bufChunk]);
    drainBuffer();
  }

  function onEnd() {
    if (inputEnded) return;
    const trailing = buffer.toString('utf8').trim();
    if (trailing && !/^Content-Length:/i.test(trailing)) {
      buffer = Buffer.alloc(0);
      scheduleMessage(trailing);
    }
    inputEnded = true;
    if (inFlight.size === 0 && resolveDone) {
      resolveDone();
      resolveDone = null;
    }
  }

  function start() {
    return new Promise((resolve) => {
      resolveDone = resolve;
      input.on('data', onData);
      input.on('end', onEnd);
      input.on('close', onEnd);
      if (typeof input.resume === 'function') input.resume();
    });
  }

  function close() {
    stopped = true;
    inputEnded = true;
    input.off('data', onData);
    input.off('end', onEnd);
    input.off('close', onEnd);
    if (inFlight.size === 0 && resolveDone) {
      resolveDone();
      resolveDone = null;
    }
  }

  return { start, close };
}

function buildMcpClientConfig({ command = 'npx', args = ['-y', 'devcompass', 'mcp'] } = {}) {
  return {
    mcpServers: {
      devcompass: {
        command,
        args
      }
    }
  };
}

module.exports = {
  createMcpServer,
  buildMcpClientConfig,
  SUPPORTED_PROTOCOL_VERSIONS
};
