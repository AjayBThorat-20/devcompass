// src/shared/utils/http-client.js
//
// Shared zero-dependency HTTP client wrapping Node 20+ built-in fetch() with
// AbortSignal.timeout deadlines, query params, and JSON/stream response handling.

function buildUrl(rawUrl, params) {
  if (!params || typeof params !== 'object') return rawUrl;
  const entries = Object.entries(params).filter(([, value]) => value !== undefined && value !== null);
  if (entries.length === 0) return rawUrl;
  const parsed = new URL(rawUrl);
  for (const [key, value] of entries) {
    parsed.searchParams.set(key, String(value));
  }
  return parsed.toString();
}

function createDeadlineSignal(timeoutMs, externalSignal) {
  const timeoutSignal = typeof timeoutMs === 'number' && timeoutMs > 0
    ? AbortSignal.timeout(timeoutMs)
    : null;

  if (!timeoutSignal && !externalSignal) {
    return { signal: undefined, isUserAborted: () => false, isTimedOut: () => false, cleanup: () => {} };
  }
  if (!externalSignal) {
    return {
      signal: timeoutSignal,
      isUserAborted: () => false,
      isTimedOut: () => timeoutSignal.aborted,
      cleanup: () => {}
    };
  }
  if (!timeoutSignal) {
    return {
      signal: externalSignal,
      isUserAborted: () => externalSignal.aborted,
      isTimedOut: () => false,
      cleanup: () => {}
    };
  }

  if (typeof AbortSignal.any === 'function') {
    return {
      signal: AbortSignal.any([externalSignal, timeoutSignal]),
      isUserAborted: () => externalSignal.aborted,
      isTimedOut: () => !externalSignal.aborted && timeoutSignal.aborted,
      cleanup: () => {}
    };
  }

  const combined = new AbortController();
  const forwardExternal = () => combined.abort(externalSignal.reason);
  const forwardTimeout = () => combined.abort(timeoutSignal.reason);
  if (externalSignal.aborted) combined.abort(externalSignal.reason);
  else if (timeoutSignal.aborted) combined.abort(timeoutSignal.reason);
  else {
    externalSignal.addEventListener('abort', forwardExternal, { once: true });
    timeoutSignal.addEventListener('abort', forwardTimeout, { once: true });
  }

  return {
    signal: combined.signal,
    isUserAborted: () => externalSignal.aborted,
    isTimedOut: () => !externalSignal.aborted && timeoutSignal.aborted,
    cleanup: () => {
      externalSignal.removeEventListener('abort', forwardExternal);
      timeoutSignal.removeEventListener('abort', forwardTimeout);
    }
  };
}

function hasHeader(headers, targetLower) {
  return Object.keys(headers).some(k => k.toLowerCase() === targetLower);
}

async function request(url, options = {}) {
  const {
    method = 'GET',
    headers: rawHeaders = {},
    body,
    params,
    timeout = 10000,
    signal: externalSignal = null,
    responseType = 'json',
    redirect = 'follow',
    validateStatus = (status) => status >= 200 && status < 300
  } = options;

  const targetUrl = buildUrl(url, params);
  const headers = { ...rawHeaders };

  let requestBody;
  if (body !== undefined && body !== null) {
    if (typeof body === 'string' || Buffer.isBuffer(body) || body instanceof Uint8Array) {
      requestBody = body;
    } else {
      requestBody = JSON.stringify(body);
      if (!hasHeader(headers, 'content-type')) {
        headers['Content-Type'] = 'application/json';
      }
    }
  }

  const deadline = createDeadlineSignal(timeout, externalSignal);

  try {
    const response = await globalThis.fetch(targetUrl, {
      method,
      headers,
      body: requestBody,
      redirect,
      ...(deadline.signal ? { signal: deadline.signal } : {})
    });

    const status = typeof response.status === 'number' ? response.status : (response.ok === false ? 500 : 200);
    if (!validateStatus(status)) {
      let errorData = null;
      if (typeof response.text === 'function') {
        try {
          const text = await response.text();
          if (text) {
            try { errorData = JSON.parse(text); } catch { errorData = text; }
          }
        } catch { /* ignore error body read failure */ }
      } else if (typeof response.json === 'function') {
        try { errorData = await response.json(); } catch { /* ignore */ }
      }
      const err = new Error(`HTTP ${status} ${response.statusText || ''}`.trim());
      err.status = status;
      err.response = { status, headers: response.headers, data: errorData };
      throw err;
    }

    if (responseType === 'stream') {
      return {
        status,
        ok: response.ok ?? (status >= 200 && status < 300),
        headers: response.headers,
        data: response.body
      };
    }

    if (responseType === 'buffer' || responseType === 'arraybuffer') {
      const ab = typeof response.arrayBuffer === 'function' ? await response.arrayBuffer() : new ArrayBuffer(0);
      return { status, ok: response.ok ?? true, headers: response.headers, data: Buffer.from(ab) };
    }

    if (responseType === 'text') {
      const text = typeof response.text === 'function' ? await response.text() : '';
      return { status, ok: response.ok ?? true, headers: response.headers, data: text };
    }

    let data = null;
    if (typeof response.text === 'function') {
      const text = await response.text();
      if (text && text.trim()) {
        try {
          data = JSON.parse(text);
        } catch {
          const parseErr = new Error('Invalid JSON response');
          parseErr.status = status;
          throw parseErr;
        }
      }
    } else if (typeof response.json === 'function') {
      data = await response.json();
    }

    return { status, ok: response.ok ?? (status >= 200 && status < 300), headers: response.headers, data };
  } catch (error) {
    if (deadline.isUserAborted()) {
      const cancelErr = new Error('Request cancelled by user');
      cancelErr.name = 'CanceledError';
      cancelErr.code = 'ERR_CANCELED';
      throw cancelErr;
    }
    if (deadline.isTimedOut() || error.name === 'TimeoutError') {
      const timeoutErr = new Error(`Request timeout${typeof timeout === 'number' && timeout > 0 ? ` (${timeout}ms)` : ''}`);
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    throw error;
  } finally {
    deadline.cleanup();
  }
}

function get(url, options = {}) {
  return request(url, { ...options, method: 'GET' });
}

function post(url, data, options = {}) {
  return request(url, { ...options, method: 'POST', body: data });
}

module.exports = { request, get, post };
