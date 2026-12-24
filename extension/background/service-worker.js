/**
 * Background worker: the only part of the extension that talks to the
 * RepoRun2 server.
 */

const DEFAULT_URL = 'http://localhost:3333';
const ALLOWED = /^\/api\/(?:health|sessions|repo\/(?:analyze|run)|(?:resolution|session)\/[\w-]+)$/;

/** Accept only a server on this computer; return its clean address. */
function localUrl(value) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(url.hostname)) return null;
  return url.origin;
}

async function serverUrl() {
  const saved = await chrome.storage.local.get('serverUrl');
  return localUrl(saved.serverUrl) || DEFAULT_URL;
}

async function callApi({ method = 'GET', path, body }) {
  if (!ALLOWED.test(path)) return { ok: false, error: 'Unknown request.' };
  const base = await serverUrl();
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    return { ok: false, offline: true, error: `Cannot reach the RepoRun2 server at ${base}. Start it with "npm start" and try again.` };
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) return { ok: false, error: (data.error && data.error.message) || `Request failed (${response.status})` };
  return { ok: true, data };
}

async function handle(message) {
  switch (message.type) {
    case 'api':
      return callApi(message);
    case 'get-settings':
      return { ok: true, data: { serverUrl: await serverUrl(), version: chrome.runtime.getManifest().version } };
    case 'save-settings': {
      const url = localUrl(message.serverUrl);
      if (!url) return { ok: false, error: 'Use an address on this computer, such as http://localhost:3333' };
      await chrome.storage.local.set({ serverUrl: url });
      return { ok: true, data: { serverUrl: url } };
    }
    default:
      return { ok: false, error: 'Unknown message.' };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  handle(message).then(sendResponse, err => sendResponse({ ok: false, error: err.message }));
  return true; // the answer comes later
});

// ── Live progress ──

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'progress' || port.sender.id !== chrome.runtime.id) return;
  const controller = new AbortController();
  port.onDisconnect.addListener(() => controller.abort());
  port.onMessage.addListener((message) => {
    if (message.sessionId) stream(port, message, controller.signal).catch(() => {}).finally(() => port.disconnect());
  });
});

async function stream(port, { sessionId, after }, signal) {
  if (!/^[\w-]+$/.test(sessionId)) return;
  const response = await fetch(`${await serverUrl()}/api/repo/status/${sessionId}?after=${Number(after) || 0}`, { signal });
  if (response.status === 404) {
    port.postMessage({ gone: true });
    return;
  }
  if (!response.ok) return;

  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value;
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop();
    for (const block of blocks) {
      const data = block.match(/^data: (.*)$/m);
      if (!data) continue; // a keep-alive comment
      const event = JSON.parse(data[1]);
      const id = block.match(/^id: (\d+)$/m);
      port.postMessage({ id: id ? Number(id[1]) : 0, event });
      if (event.type === 'ready') showBadge();
    }
  }
}

function showBadge() {
  chrome.action.setBadgeText({ text: '✓' });
  chrome.action.setBadgeBackgroundColor({ color: '#22c55e' });
  setTimeout(() => chrome.action.setBadgeText({ text: '' }), 5000);
}
