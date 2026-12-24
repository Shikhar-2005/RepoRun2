/* Popup: server status, running sessions and the server address. */

(() => {
  const $ = id => document.getElementById(id);
  const el = reporunEl;
  const FINISHED = ['ready', 'completed'];
  const LABELS = {
    created: 'starting', configuring: 'planning', running: 'starting app', healing: 'fixing',
    waiting_for_input: 'needs input', completed: 'finished', error: 'failed',
  };
  let serverUrl = '';

  function setStatus(connected, text) {
    $('status-dot').className = `status-dot ${connected ? 'connected' : 'disconnected'}`;
    $('status-text').textContent = text;
    $('status-text').style.color = connected ? '#22c55e' : '#ef4444';
  }

  function applyUrl(url) {
    serverUrl = url;
    $('backend-url').value = url;
    document.querySelector('.footer-link').href = `${url}/dashboard/`;
  }

  function timeAgo(date) {
    const minutes = Math.floor((Date.now() - Date.parse(date)) / 60000);
    if (minutes < 1) return 'just now';
    return minutes < 60 ? `${minutes}m ago` : `${Math.floor(minutes / 60)}h ago`;
  }

  function card(session) {
    const { status } = session;
    const kind = FINISHED.includes(status) ? 'running' : { error: 'error', waiting_for_input: 'waiting' }[status] || 'building';
    const icon = { running: '✓', error: '✕', waiting: '!', building: '…' }[kind];
    const stop = el('button', { class: 'session-action-btn stop-btn', type: 'button', title: 'Stop', 'aria-label': `Stop ${session.repoKey}` }, '■');
    stop.addEventListener('click', async () => {
      stop.disabled = true;
      await reporunApi.stop(session.id).catch(() => {});
      refresh();
    });
    const link = (url, title, text) => el('a', { class: 'session-action-btn', href: url, target: '_blank', rel: 'noopener noreferrer', title, 'aria-label': title }, text);
    return el('div', { class: 'session-card' },
      el('div', { class: `session-status-icon ${kind}` }, icon),
      el('div', { class: 'session-info' },
        el('div', { class: 'session-repo' }, session.repoKey),
        el('div', { class: 'session-meta' }, `${LABELS[status] || status} · ${timeAgo(session.createdAt)}`)),
      el('div', { class: 'session-actions' },
        session.previewUrl && link(session.previewUrl, 'Open preview', '↗'),
        link(`${serverUrl}/dashboard/?session=${session.id}`, 'Details', '☰'),
        stop));
  }

  async function refresh() {
    let sessions = [];
    try {
      const health = await reporunApi.health();
      if (health.docker.available) setStatus(true, 'Connected');
      else setStatus(false, 'Docker is not running');
      ({ sessions } = await reporunApi.sessions());
    } catch {
      setStatus(false, 'Disconnected');
    }
    $('sessions-list').querySelectorAll('.session-card').forEach(item => item.remove());
    $('sessions-list').append(...sessions.map(card));
    $('sessions-empty').style.display = sessions.length ? 'none' : 'flex';
  }

  $('save-settings').addEventListener('click', async () => {
    $('settings-error').textContent = '';
    try {
      const saved = await reporunApi.saveSettings($('backend-url').value.trim());
      applyUrl(saved.serverUrl);
      $('save-settings').classList.add('saved');
      setTimeout(() => $('save-settings').classList.remove('saved'), 1500);
      refresh();
    } catch (err) {
      $('settings-error').textContent = err.message;
    }
  });
  $('backend-url').addEventListener('keydown', (event) => { if (event.key === 'Enter') $('save-settings').click(); });

  reporunApi.getSettings().then((settings) => {
    applyUrl(settings.serverUrl);
    $('version').textContent = `v${settings.version}`;
    refresh();
    setInterval(refresh, 10000);
  });
})();
