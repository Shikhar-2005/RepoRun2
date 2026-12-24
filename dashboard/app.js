/* Dashboard: session list, live preview, logs and terminal. */

(() => {
  const $ = id => document.getElementById(id);
  const LABELS = {
    created: 'starting', cloning: 'cloning', detecting: 'detecting', configuring: 'planning', building: 'building', running: 'starting app',
    healing: 'fixing', resuming: 'resuming', waiting_for_input: 'needs input', ready: 'ready', completed: 'finished', error: 'failed', stopped: 'stopped',
  };
  const MAX_LOG_CHARS = 200000;

  let selected = null;     // id of the open session
  let events = null;
  let terminal = null;     // { term, socket, observer, containerId }
  let previewUrl = null;

  // ── Server status ──

  async function checkHealth() {
    try {
      const health = await api('/health');
      const ok = health.docker.available;
      $('server-dot').className = `server-dot ${ok ? 'connected' : 'disconnected'}`;
      $('server-text').textContent = ok ? 'Connected' : 'Docker is not running';
      $('stat-cache').querySelector('.stat-value').textContent = health.cacheStats.totalEntries;
    } catch {
      $('server-dot').className = 'server-dot disconnected';
      $('server-text').textContent = 'Disconnected';
    }
  }

  // ── Session list ──

  async function loadSessions() {
    let sessions;
    try { ({ sessions } = await api('/sessions')); } catch { return; }
    $('stat-sessions').querySelector('.stat-value').textContent = sessions.length;
    $('empty-state').style.display = sessions.length ? 'none' : 'flex';
    $('sessions-grid').style.display = sessions.length ? 'grid' : 'none';
    $('sessions-grid').replaceChildren(...sessions.map(createCard));
  }

  function badgeClass(status) {
    if (status === 'ready' || status === 'completed') return 'ready';
    if (status === 'error') return 'error';
    if (status === 'waiting_for_input') return 'waiting';
    return 'building';
  }

  function timeAgo(date) {
    const minutes = Math.floor((Date.now() - Date.parse(date)) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    return `${Math.floor(minutes / 60)}h ago`;
  }

  function createCard(session) {
    const stop = el('button', { class: 'btn-action btn-danger', type: 'button' }, session.status === 'error' || session.status === 'completed' ? 'Remove' : 'Stop');
    stop.addEventListener('click', async (event) => {
      event.stopPropagation();
      stop.disabled = true;
      stop.textContent = 'Stopping…';
      await api(`/session/${session.id}`, { method: 'DELETE' }).catch(() => {});
      loadSessions();
    });

    const open = () => openDetail(session.id);
    return el('div', { class: 'session-card', onclick: open },
      el('div', { class: 'session-card-header' },
        el('span', { class: 'session-card-repo' }, session.repoKey),
        el('span', { class: `session-card-badge ${badgeClass(session.status)}` }, LABELS[session.status] || session.status)),
      el('div', { class: 'session-card-meta' },
        el('span', {}, timeAgo(session.createdAt)),
        session.stack && el('span', {}, session.stack),
        session.ports && el('span', {}, `Port ${session.ports.host}`)),
      el('div', { class: 'session-card-actions' },
        el('button', { class: 'btn-action btn-secondary', type: 'button' }, 'Details'),
        session.previewUrl && el('a', { class: 'btn-action btn-primary', href: session.previewUrl, target: '_blank', rel: 'noopener noreferrer', onclick: event => event.stopPropagation() }, 'Open Preview'),
        stop));
  }

  // ── Session detail ──

  function openDetail(id) {
    closeConnections();
    selected = id;
    history.replaceState(null, '', `?session=${id}`);
    $('sessions-section').style.display = 'none';
    $('detail-panel').style.display = 'block';
    $('log-view').textContent = '';
    $('heal-list').replaceChildren();
    $('heal-container').hidden = true;
    $('detail-questions').replaceChildren();
    $('detail-stop-btn').disabled = false;
    refreshDetail();
    events = followSession(id, handleEvent, () => { if (selected === id) closeDetail(); });
  }

  function closeDetail() {
    closeConnections();
    selected = null;
    history.replaceState(null, '', '/dashboard/');
    $('sessions-section').style.display = 'block';
    $('detail-panel').style.display = 'none';
    loadSessions();
  }

  function closeConnections() {
    if (events) events.close();
    events = null;
    closeTerminal();
    previewUrl = null;
    $('preview-frame').removeAttribute('src');
  }

  async function refreshDetail() {
    const id = selected;
    let session;
    try { ({ session } = await api(`/session/${id}`)); } catch { return; }
    if (selected !== id) return;

    $('detail-repo').textContent = session.repoKey;
    $('detail-status').textContent = LABELS[session.status] || session.status;
    $('detail-stack').textContent = session.stack || '—';
    $('detail-created').textContent = new Date(session.createdAt).toLocaleString();

    const link = $('detail-url');
    link.textContent = session.previewUrl || '—';
    for (const node of [link, $('detail-preview-btn')]) {
      if (session.previewUrl) node.href = session.previewUrl;
      else node.removeAttribute('href');
    }
    $('detail-preview-btn').style.display = session.previewUrl ? 'inline-flex' : 'none';
    $('preview-container').style.display = session.previewUrl ? 'block' : 'none';
    if (session.previewUrl && session.previewUrl !== previewUrl) $('preview-frame').src = session.previewUrl;
    previewUrl = session.previewUrl;

    const message = session.error || session.notice;
    $('detail-message').textContent = message || '';
    $('detail-message').hidden = !message;
    $('detail-message').classList.toggle('error', Boolean(session.error));

    $('dockerfile-container').hidden = !session.dockerfile;
    $('dockerfile-view').textContent = session.dockerfile || '';

    if (session.containerId) openTerminal(session);
    else {
      closeTerminal();
      $('terminal-status').textContent = session.status === 'ready' ? 'Disconnected' : 'Available once the app is running';
    }
  }

  function appendLog(text) {
    const view = $('log-view');
    const following = view.scrollHeight - view.scrollTop - view.clientHeight < 40;
    view.append(`${text}\n`);
    if (view.childNodes.length > 2000) {
      view.normalize();
      view.textContent = view.textContent.slice(-MAX_LOG_CHARS);
    }
    if (following) view.scrollTop = view.scrollHeight;
  }

  function handleEvent(event) {
    if (event.type === 'build_log' || event.type === 'run_log') return appendLog(event.message);
    if (event.type === 'stopped') return closeDetail();
    if (event.message) appendLog(`── ${event.message}`);
    if (event.detail) appendLog(event.detail);
    if (event.type === 'heal') {
      $('heal-container').hidden = false;
      $('heal-list').append(el('div', {}, el('strong', {}, `Attempt ${event.attempt} failed while ${event.stage === 'start' ? 'starting' : 'building'}`), event.reasoning));
    }
    if (event.type === 'resolution_needed') $('detail-questions').replaceChildren(questionForm(selected, event.resolutions));
    if (['resolution_done', 'error'].includes(event.type)) $('detail-questions').replaceChildren();
    if (event.type !== 'status') refreshDetail();
    return undefined;
  }

  // ── Terminal ──

  function openTerminal(session) {
    if (terminal && terminal.containerId === session.containerId) return;
    closeTerminal();

    const term = new window.Terminal({
      theme: { background: '#1c1c22', foreground: '#e4e4e7', cursor: '#6366f1', cursorAccent: '#1c1c22', selectionBackground: 'rgba(99, 102, 241, 0.3)' },
      fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
      fontSize: 13,
      lineHeight: 1.3,
      cursorBlink: true,
    });
    const fit = new window.FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open($('terminal'));

    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const socket = new WebSocket(`${scheme}://${window.location.host}${session.terminalUrl}`);
    socket.binaryType = 'arraybuffer';
    const send = (message) => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
    const status = (text, connected) => {
      $('terminal-status').textContent = text;
      $('terminal-status').className = `terminal-status${connected ? ' connected' : ''}`;
    };

    status('Connecting…');
    socket.onopen = () => {
      status('Connected', true);
      fit.fit();
      send({ type: 'resize', cols: term.cols, rows: term.rows });
    };
    socket.onmessage = event => term.write(typeof event.data === 'string' ? event.data : new Uint8Array(event.data));
    socket.onclose = (event) => {
      if (!terminal || terminal.socket !== socket) return;
      status(event.reason || 'Disconnected');
      term.write('\r\n\x1b[31m[Terminal disconnected]\x1b[0m\r\n');
    };
    term.onData(data => send({ type: 'input', data }));
    term.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }));

    const observer = new ResizeObserver(() => { if ($('terminal').clientWidth) fit.fit(); });
    observer.observe($('terminal'));
    terminal = { term, socket, observer, containerId: session.containerId };
  }

  function closeTerminal() {
    if (!terminal) return;
    const { term, socket, observer } = terminal;
    terminal = null;
    observer.disconnect();
    socket.close();
    term.dispose();
    $('terminal').replaceChildren();
  }

  // ── Buttons ──

  $('refresh-btn').addEventListener('click', async () => {
    $('refresh-btn').classList.add('spinning');
    await Promise.all([loadSessions(), checkHealth()]);
    setTimeout(() => $('refresh-btn').classList.remove('spinning'), 800);
  });
  $('clear-cache-btn').addEventListener('click', async () => {
    await api('/cache', { method: 'DELETE' }).catch(() => {});
    checkHealth();
  });
  $('back-btn').addEventListener('click', closeDetail);
  $('preview-reload').addEventListener('click', () => { if (previewUrl) $('preview-frame').src = previewUrl; });
  $('detail-stop-btn').addEventListener('click', async () => {
    $('detail-stop-btn').disabled = true;
    try {
      await api(`/session/${selected}`, { method: 'DELETE' });
      if (selected) closeDetail();
    } catch {
      $('detail-stop-btn').disabled = false;
    }
  });

  // ── Start ──

  const linked = new URLSearchParams(window.location.search).get('session');
  checkHealth();
  loadSessions();
  if (linked) {
    api(`/session/${encodeURIComponent(linked)}`).then(({ session }) => openDetail(session.id), closeDetail);
  }
  setInterval(() => {
    checkHealth();
    loadSessions();
  }, 10000);
})();
