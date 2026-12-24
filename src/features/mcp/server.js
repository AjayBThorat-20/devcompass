// src/features/mcp/server.js
//
// Zero-dependency Model Context Protocol (MCP) JSON-RPC 2.0 server over stdio.
// Always emits strictly framed newline-delimited JSON-RPC responses on `output`
// (saved directly before any console redirection) and accepts both newline-
// delimited JSON and Content-Length framed requests on `input`.

const path = require('path');
const packageJson = require('../../../package.json');
const { TOOL_DEFINITIONS, RESOURCE_DEFINITIONS, callTool, readResource } = require('./tools');

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'];
const DEFAULT_MAX_MESSAGE_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_MAX_HEADER_BYTES = 8 * 1024; // 8 KiB
const DEFAULT_MAX_CONCURRENT_CALLS = 4;
const DEFAULT_MAX_QUEUE_SIZE = 32;
const DEFAULT_TOOL_TIMEOUT_MS = 60_000;

function parseEnvAllowedRoots() {
  const raw = process.env.DEVCOMPASS_MCP_ALLOWED_ROOTS;
  if (!raw || !raw.trim()) return null;
  const parts = raw.split(path.delimiter).map(p => p.trim()).filter(Boolean);
  return parts.length > 0 ? parts : null;
}

let stdoutIsolationDepth = 0;
let savedStdio = null;

function acquireStdoutIsolation() {
  if (stdoutIsolationDepth === 0) {
    savedStdio = {
      stdoutWrite: process.stdout.write.bind(process.stdout),
      log: console.log,
      info: console.info
    };
    const writeStderr = (chunk, encoding, cb) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString(typeof encoding === 'string' ? encoding : 'utf8') : String(chunk);
      process.stderr.write(text, typeof encoding === 'string' ? encoding : undefined, typeof encoding === 'function' ? encoding : cb);
      return true;
    };
    process.stdout.write = writeStderr;
    console.log = (...args) => console.error(...args);
    console.info = (...args) => console.error(...args);
  }
  stdoutIsolationDepth++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    stdoutIsolationDepth--;
    if (stdoutIsolationDepth === 0 && savedStdio) {
      process.stdout.write = savedStdio.stdoutWrite;
      console.log = savedStdio.log;
      console.info = savedStdio.info;
      savedStdio = null;
    }
  };
}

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
  readResourceFn = readResource,
  allowedRoots = null,
  orgPolicy = null,
  teamPolicy = null,
  maxMessageBytes = DEFAULT_MAX_MESSAGE_BYTES,
  maxHeaderBytes = DEFAULT_MAX_HEADER_BYTES,
  maxConcurrentCalls = DEFAULT_MAX_CONCURRENT_CALLS,
  maxQueueSize = DEFAULT_MAX_QUEUE_SIZE,
  toolTimeoutMs = DEFAULT_TOOL_TIMEOUT_MS,
  isolateStdout = null
} = {}) {
  // Bind output.write early so transport-level stdout redirection never blocks MCP JSON-RPC frames.
  const rawWrite = output.write.bind(output);
  const effectiveAllowedRoots = Array.isArray(allowedRoots) && allowedRoots.length > 0
    ? allowedRoots
    : (parseEnvAllowedRoots() || [process.cwd()]);
  const shouldIsolateStdout = isolateStdout === null ? output === process.stdout : Boolean(isolateStdout);
  let releaseStdoutIsolation = null;

  let buffer = Buffer.alloc(0);
  let inputEnded = false;
  let stopped = false;
  const inFlight = new Set();
  const pendingQueue = [];
  const cancelledIds = new Set();
  let resolveDone = null;

  function maybeResolveDone() {
    if (inputEnded && inFlight.size === 0 && pendingQueue.length === 0 && resolveDone) {
      resolveDone();
      resolveDone = null;
    }
  }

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

  function runWithTimeout(promiseFn, timeoutMs, toolName) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promiseFn();
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`Tool "${toolName}" timed out after ${timeoutMs}ms`);
        err.code = -32000;
        reject(err);
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    return Promise.race([
      Promise.resolve().then(promiseFn),
      timeoutPromise
    ]).finally(() => {
      if (timer) clearTimeout(timer);
    });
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

      if (method === 'notifications/cancelled') {
        if (params && params.requestId !== undefined && params.requestId !== null) {
          cancelledIds.add(params.requestId);
        }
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
          const toolArgs = params.arguments === undefined ? {} : params.arguments;
          const result = await runWithTimeout(
            () => callToolFn(params.name, toolArgs, {
              allowedRoots: effectiveAllowedRoots,
              suppressStdout: false,
              ...(orgPolicy ? { orgPolicy } : {}),
              ...(teamPolicy ? { teamPolicy } : {})
            }),
            toolTimeoutMs,
            params.name
          );
          if (!isNotification) {
            if (cancelledIds.has(id)) {
              cancelledIds.delete(id);
            } else {
              sendMessage({ jsonrpc: '2.0', id, result });
            }
          }
        } catch (toolError) {
          if (!isNotification) {
            if (cancelledIds.has(id)) {
              cancelledIds.delete(id);
            } else if (toolError.code === -32602) {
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

  function pumpQueue() {
    while (!stopped && inFlight.size < maxConcurrentCalls && pendingQueue.length > 0) {
      const parsed = pendingQueue.shift();
      const p = dispatchMessage(parsed).finally(() => {
        inFlight.delete(p);
        pumpQueue();
        maybeResolveDone();
      });
      inFlight.add(p);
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

    if (inFlight.size >= maxConcurrentCalls && pendingQueue.length >= maxQueueSize) {
      if (parsed && typeof parsed === 'object' && parsed.id !== undefined && parsed.id !== null) {
        sendMessage(createJsonRpcError(parsed.id, -32001, 'MCP server busy: concurrent request limit reached'));
      }
      return;
    }

    pendingQueue.push(parsed);
    pumpQueue();
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      const headPreview = buffer.subarray(0, Math.min(buffer.length, 64)).toString('utf8');
      if (/^\s*Content-Length:/i.test(headPreview)) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        const altEnd = headerEnd === -1 ? buffer.indexOf('\n\n') : -1;
        const sepIdx = headerEnd !== -1 ? headerEnd : altEnd;
        const sepLen = headerEnd !== -1 ? 4 : 2;
        if (sepIdx === -1) {
          if (buffer.length > maxHeaderBytes) {
            buffer = Buffer.alloc(0);
            sendMessage(createJsonRpcError(null, -32600, `MCP header exceeded limit (${maxHeaderBytes} bytes)`));
          }
          return;
        }
        if (sepIdx > maxHeaderBytes) {
          buffer = buffer.subarray(sepIdx + sepLen);
          sendMessage(createJsonRpcError(null, -32600, `MCP header exceeded limit (${maxHeaderBytes} bytes)`));
          continue;
        }

        const headerText = buffer.subarray(0, sepIdx).toString('utf8');
        const lenMatch = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!lenMatch) {
          buffer = buffer.subarray(sepIdx + sepLen);
          sendMessage(createJsonRpcError(null, -32600, 'Missing or invalid Content-Length header'));
          continue;
        }
        const bodyLen = Number.parseInt(lenMatch[1], 10);
        if (!Number.isFinite(bodyLen) || bodyLen < 0 || bodyLen > maxMessageBytes) {
          buffer = Buffer.alloc(0);
          sendMessage(createJsonRpcError(null, -32600, `MCP Content-Length (${bodyLen}) exceeds limit (${maxMessageBytes} bytes)`));
          continue;
        }
        const bodyStart = sepIdx + sepLen;
        if (buffer.length < bodyStart + bodyLen) return;
        const body = buffer.subarray(bodyStart, bodyStart + bodyLen).toString('utf8');
        buffer = buffer.subarray(bodyStart + bodyLen);
        if (body.trim()) scheduleMessage(body);
        continue;
      }

      const nlIdx = buffer.indexOf('\n');
      if (nlIdx === -1) {
        if (buffer.length > maxMessageBytes) {
          buffer = Buffer.alloc(0);
          sendMessage(createJsonRpcError(null, -32600, `MCP message exceeded limit (${maxMessageBytes} bytes)`));
        }
        return;
      }
      if (nlIdx > maxMessageBytes) {
        buffer = buffer.subarray(nlIdx + 1);
        sendMessage(createJsonRpcError(null, -32600, `MCP message exceeded limit (${maxMessageBytes} bytes)`));
        continue;
      }
      const line = buffer.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '');
      buffer = buffer.subarray(nlIdx + 1);
      if (line.trim()) scheduleMessage(line);
    }
  }

  function onData(chunk) {
    const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (buffer.length + bufChunk.length > maxMessageBytes + maxHeaderBytes + 4096) {
      buffer = Buffer.alloc(0);
      sendMessage(createJsonRpcError(null, -32600, `MCP input buffer exceeded limit (${maxMessageBytes} bytes)`));
      return;
    }
    buffer = Buffer.concat([buffer, bufChunk]);
    drainBuffer();
  }

  function onEnd() {
    if (inputEnded) return;
    if (buffer.length <= maxMessageBytes) {
      const trailing = buffer.toString('utf8').trim();
      if (trailing && !/^Content-Length:/i.test(trailing)) {
        buffer = Buffer.alloc(0);
        scheduleMessage(trailing);
      }
    } else {
      buffer = Buffer.alloc(0);
      sendMessage(createJsonRpcError(null, -32600, `MCP message exceeded limit (${maxMessageBytes} bytes)`));
    }
    inputEnded = true;
    maybeResolveDone();
  }

  function start() {
    if (shouldIsolateStdout && !releaseStdoutIsolation) {
      releaseStdoutIsolation = acquireStdoutIsolation();
    }
    return new Promise((resolve) => {
      resolveDone = () => {
        if (releaseStdoutIsolation) {
          releaseStdoutIsolation();
          releaseStdoutIsolation = null;
        }
        resolve();
      };
      input.on('data', onData);
      input.on('end', onEnd);
      input.on('close', onEnd);
      if (typeof input.resume === 'function') input.resume();
    });
  }

  function close() {
    stopped = true;
    inputEnded = true;
    pendingQueue.length = 0;
    input.off('data', onData);
    input.off('end', onEnd);
    input.off('close', onEnd);
    if (releaseStdoutIsolation) {
      releaseStdoutIsolation();
      releaseStdoutIsolation = null;
    }
    if (inFlight.size === 0 && resolveDone) {
      resolveDone();
      resolveDone = null;
    }
  }

  return {
    start,
    close,
    getStats: () => ({
      inFlight: inFlight.size,
      queued: pendingQueue.length,
      allowedRoots: [...effectiveAllowedRoots]
    })
  };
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
