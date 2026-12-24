/**
 * Shared by the GitHub page script and the popup.
 *
 * Web pages cannot reliably call a local server, so every request goes
 * through the extension's background worker.
 */

/* exported reporunApi, reporunEl */

const reporunApi = (() => {
  async function send(message) {
    let reply;
    try {
      reply = await chrome.runtime.sendMessage(message);
    } catch {
      throw new Error('The extension was updated. Reload this page and try again.');
    }
    if (!reply || !reply.ok) {
      const error = new Error((reply && reply.error) || 'The request failed.');
      error.offline = Boolean(reply && reply.offline);
      throw error;
    }
    return reply.data;
  }

  const request = (method, path, body) => send({ type: 'api', method, path, body });

  /**
   * Follow a session. Chrome may pause the background worker at any time, so
   * the connection is reopened from the last event that was received.
   * @returns {Function} call it to stop following
   */
  function follow(sessionId, onEvent) {
    let port = null;
    let after = 0;
    let closed = false;
    let failures = 0;
    let retry = null;

    function connect() {
      try {
        port = chrome.runtime.connect({ name: 'progress' });
      } catch {
        onEvent({ type: 'error', message: 'The extension was updated. Reload this page to continue.' });
        return;
      }
      port.onMessage.addListener((message) => {
        if (message.gone) {
          close();
          onEvent({ type: 'stopped', message: 'This session has ended.' });
          return;
        }
        failures = 0;
        if (message.id) after = message.id;
        onEvent(message.event);
        if (message.event.type === 'stopped') close();
      });
      port.onDisconnect.addListener(() => {
        if (closed) return;
        failures += 1;
        if (failures > 5) {
          close();
          onEvent({ type: 'error', message: 'Lost the connection to the RepoRun2 server.' });
        } else {
          retry = setTimeout(connect, failures * 1000);
        }
      });
      port.postMessage({ sessionId, after });
    }

    // Messages keep the background worker awake during long builds.
    const ping = setInterval(() => { try { port.postMessage({ ping: true }); } catch { /* reconnecting */ } }, 20000);

    function close() {
      closed = true;
      clearInterval(ping);
      clearTimeout(retry);
      if (port) port.disconnect();
    }

    connect();
    return close;
  }

  return {
    getSettings: () => send({ type: 'get-settings' }),
    saveSettings: serverUrl => send({ type: 'save-settings', serverUrl }),
    health: () => request('GET', '/api/health'),
    analyze: repoUrl => request('POST', '/api/repo/analyze', { repoUrl }),
    run: (repoUrl, options = {}) => request('POST', '/api/repo/run', { repoUrl, ...options }),
    answer: (sessionId, resolutions) => request('POST', `/api/resolution/${sessionId}`, { resolutions }),
    sessions: () => request('GET', '/api/sessions'),
    stop: sessionId => request('DELETE', `/api/session/${sessionId}`),
    follow,
  };
})();

/** Create an element. Text is always inserted as text, never as HTML. */
function reporunEl(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'class') node.className = value;
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name in node) node[name] = value;
    else node.setAttribute(name, value);
  }
  node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
  return node;
}
