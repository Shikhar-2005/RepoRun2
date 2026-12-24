/**
 * Adds a "Run this repo" button to GitHub repository pages, and shows the
 * whole run in a dialog: check → progress → questions → result.
 */

(() => {
  'use strict';

  const BUTTON_ID = 'reporun-run-btn';
  const MODAL_ID = 'reporun-modal';
  const NOT_OWNERS = new Set(['settings', 'notifications', 'explore', 'topics', 'trending', 'collections', 'events', 'sponsors',
    'login', 'signup', 'new', 'organizations', 'orgs', 'users', 'marketplace', 'features', 'enterprise', 'pricing', 'search',
    'about', 'apps', 'codespaces', 'issues', 'pulls', 'stars', 'security', 'customer-stories', 'readme', 'resources', 'solutions', 'team']);
  const LANGUAGES = [['node', 'Node.js'], ['python', 'Python'], ['go', 'Go'], ['rust', 'Rust'], ['java', 'Java'], ['ruby', 'Ruby'],
    ['php', 'PHP'], ['docker', 'Docker'], ['html', 'Static HTML']];
  const STEPS = [['clone', 'Cloning repository'], ['detect', 'Detecting tech stack'], ['config', 'Preparing setup'],
    ['build', 'Building container'], ['run', 'Starting app']];
  const MAX_LOG_LINES = 500;

  const el = reporunEl;
  let stopFollowing = null;
  let runNumber = 0; // tells late answers that their dialog has been closed

  // ── Page ──

  function getRepoInfo() {
    const match = window.location.pathname.match(/^\/([^/]+)\/([^/]+)(?:\/tree\/.+)?\/?$/);
    if (!match || NOT_OWNERS.has(match[1].toLowerCase())) return null;
    return { name: `${match[1]}/${match[2]}`, url: `https://github.com${window.location.pathname}` };
  }

  /** Icons are fixed drawings made here; no page text is ever parsed. */
  function icon(paths, { size = 24, fill = 'none', stroke = 'currentColor' } = {}) {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', width: size, height: size, fill, stroke, 'stroke-width': 2, 'stroke-linecap': 'round', 'aria-hidden': 'true' })) {
      svg.setAttribute(name, value);
    }
    for (const d of [].concat(paths)) {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      svg.append(path);
    }
    return svg;
  }
  const CIRCLE = 'M12 1a11 11 0 100 22 11 11 0 000-22z';
  const icons = {
    play: size => icon('M5 3l14 9-14 9z', { size, fill: 'currentColor', stroke: 'none' }),
    logo: () => icon([CIRCLE, 'M9.5 7l7.5 5-7.5 5z'], { size: 28, stroke: '#8b5cf6' }),
    check: () => icon('M5 12l5 5 9-10', { size: 18, stroke: '#22c55e' }),
    success: () => icon([CIRCLE, 'M7 12l4 4 6-8'], { size: 48, stroke: '#22c55e' }),
    fail: () => icon([CIRCLE, 'M15 9l-6 6M9 9l6 6'], { size: 48, stroke: '#ef4444' }),
    info: () => icon([CIRCLE, 'M12 8v5M12 16.5v.01'], { size: 32, stroke: '#f59e0b' }),
  };

  function addButton() {
    const info = getRepoInfo();
    const existing = document.getElementById(BUTTON_ID);
    if (!info) {
      if (existing) existing.closest('.reporun-slot').remove();
      return;
    }
    if (existing) return;

    const button = el('button', { id: BUTTON_ID, class: 'reporun-btn', type: 'button', title: 'Run this repo with RepoRun2' },
      icons.play(16), el('span', { class: 'reporun-btn-text' }, 'Run this repo'));
    button.addEventListener('click', () => startRun(getRepoInfo() || info));

    const actions = [...document.querySelectorAll('.pagehead-actions, [data-testid="repo-header-actions"]')].find(node => node.offsetWidth > 0);
    if (actions) {
      actions.prepend(el(actions.tagName === 'UL' ? 'li' : 'div', { class: 'reporun-slot' }, button));
    } else {
      button.classList.add('reporun-btn-floating');
      document.body.append(el('div', { class: 'reporun-slot' }, button));
    }
  }

  // ── Dialog ──

  function openModal() {
    closeModal();
    const body = el('div', { class: 'reporun-modal-body' });
    const close = el('button', { class: 'reporun-modal-close', type: 'button', title: 'Close', 'aria-label': 'Close', onclick: closeModal }, '×');
    const overlay = el('div', { id: MODAL_ID, class: 'reporun-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'RepoRun2' },
      el('div', { class: 'reporun-modal' },
        el('div', { class: 'reporun-modal-header' },
          el('div', { class: 'reporun-modal-logo' }, icons.logo(), el('span', { class: 'reporun-modal-title' }, 'RepoRun2')), close),
        body));
    overlay.addEventListener('click', (event) => { if (event.target === overlay) closeModal(); });
    document.body.append(overlay);
    close.focus();
    return body;
  }

  /** Closing the dialog leaves the app running; it stays in the dashboard. */
  function closeModal() {
    runNumber += 1;
    if (stopFollowing) stopFollowing();
    stopFollowing = null;
    document.getElementById(MODAL_ID)?.remove();
  }

  function showError(body, title, message, detail) {
    body.replaceChildren(el('div', { class: 'reporun-error' },
      el('div', { class: 'reporun-error-icon' }, icons.fail()),
      el('h3', { class: 'reporun-error-title' }, title),
      el('p', { class: 'reporun-error-message' }, message),
      detail && el('pre', { class: 'reporun-logs-content reporun-error-detail' }, detail),
      el('button', { class: 'reporun-action-btn reporun-action-secondary', type: 'button', onclick: closeModal }, 'Close')));
  }

  function header(kind, title, subtitle) {
    return el('div', { class: `reporun-${kind}-header` }, icons.info(),
      el('div', {}, el('h3', { class: `reporun-${kind}-title` }, title), el('p', { class: `reporun-${kind}-subtitle` }, subtitle)));
  }

  function primaryButton(text, onclick) {
    return el('button', { class: 'reporun-action-btn reporun-action-primary', type: 'button', onclick }, text);
  }

  // ── Check the repository first ──

  async function startRun(info) {
    const body = openModal();
    const run = runNumber;
    body.append(el('div', { class: 'reporun-analyzing' },
      el('div', { class: 'reporun-spinner reporun-spinner-lg' }),
      el('h3', { class: 'reporun-analyzing-title' }, 'Analyzing repository…'),
      el('p', { class: 'reporun-analyzing-subtitle' }, info.name)));

    try {
      const health = await reporunApi.health();
      if (run !== runNumber) return;
      if (!health.docker.available) {
        showError(body, 'Docker is not ready', `Start Docker Desktop and try again. (${health.docker.error})`);
        return;
      }
      const analysis = await reporunApi.analyze(info.url);
      if (run !== runNumber) return;
      if (analysis.confidence === 'high') execute(info, body);
      else if (analysis.confidence === 'medium') showConfirmation(info, body, analysis);
      else showWizard(info, body, analysis);
    } catch (err) {
      if (run === runNumber) showError(body, err.offline ? 'Server not found' : 'Could not analyze this repository', err.message);
    }
  }

  function aiButton(info, body, analysis) {
    if (!analysis.ai.available) return null;
    return el('button', { class: 'reporun-action-btn reporun-action-secondary', type: 'button', onclick: () => execute(info, body, { mode: 'ai' }) }, '✨ Deploy with AI');
  }

  function showConfirmation(info, body, analysis) {
    const { detection } = analysis;
    const command = el('input', { type: 'text', class: 'reporun-detail-input', value: detection.startCommand || '', 'aria-label': 'Start command', spellcheck: false });
    const row = (label, value, extra = '') => el('div', { class: `reporun-detail-row ${extra}` },
      el('span', { class: 'reporun-detail-label' }, label), value instanceof Node ? value : el('span', { class: 'reporun-detail-value' }, value));

    body.replaceChildren(el('div', { class: 'reporun-confirm' },
      header('confirm', 'Stack detected', 'Check these details before running.'),
      el('div', { class: 'reporun-confirm-details' },
        row('Stack', analysis.stack),
        row('Start command', command),
        row('Services', detection.services.join(', ') || 'none'),
        detection.requiresGpu && row('⚠️ GPU', 'This repository may need a GPU', 'reporun-detail-warning')),
      el('div', { class: 'reporun-confirm-actions' },
        primaryButton('Run it', () => {
          const value = command.value.trim();
          execute(info, body, { overrides: value && value !== detection.startCommand ? { startCommand: value } : {} });
        }),
        el('button', { class: 'reporun-action-btn reporun-action-secondary', type: 'button', onclick: () => showWizard(info, body, analysis) }, 'Edit setup'),
        aiButton(info, body, analysis))));
  }

  function showWizard(info, body, analysis) {
    const { detection } = analysis;
    const language = el('select', { class: 'reporun-wizard-select', id: 'reporun-language' },
      el('option', { value: '' }, 'Detect automatically'),
      LANGUAGES.map(([value, label]) => el('option', { value, selected: value === detection.language }, label)));
    const command = el('input', { class: 'reporun-wizard-input', id: 'reporun-command', type: 'text', value: detection.startCommand || '', placeholder: 'npm run dev, python app.py, go run .', spellcheck: false });
    const env = el('textarea', { class: 'reporun-wizard-textarea', id: 'reporun-env', rows: 3, placeholder: 'KEY=value\nANOTHER_KEY=value', spellcheck: false });
    const field = (label, input, hint) => el('div', { class: 'reporun-wizard-field' },
      el('label', { class: 'reporun-wizard-label', for: input.id }, label), input, hint && el('p', { class: 'reporun-wizard-hint' }, hint));

    body.replaceChildren(el('div', { class: 'reporun-wizard' },
      header('wizard', 'Manual setup', 'We could not work everything out. Fill in what you know.'),
      el('div', { class: 'reporun-wizard-fields' },
        field('Language', language),
        field('Start command', command, 'The command that starts the app'),
        field('Environment variables (optional)', env, 'One per line: KEY=value. Never saved.')),
      el('div', { class: 'reporun-confirm-actions' },
        primaryButton('Run with this setup', () => {
          const envVars = {};
          for (const line of env.value.split('\n')) {
            const at = line.indexOf('=');
            if (at > 0) envVars[line.slice(0, at).trim()] = line.slice(at + 1).trim();
          }
          execute(info, body, { overrides: { language: language.value || undefined, startCommand: command.value.trim() || undefined, envVars } });
        }),
        aiButton(info, body, analysis))));
  }

  // ── Run and follow progress ──

  function createProgress(info) {
    const rows = new Map();
    const steps = STEPS.map(([id, label]) => {
      const indicator = el('div', { class: 'reporun-step-indicator' }, el('div', { class: 'reporun-step-dot' }));
      const detail = el('span', { class: 'reporun-step-detail' });
      const row = el('div', { class: 'reporun-step' }, indicator, el('span', { class: 'reporun-step-label' }, label), detail);
      rows.set(id, { row, indicator, detail });
      return row;
    });
    const logs = el('div', { class: 'reporun-logs-content' });
    const toggle = el('button', { class: 'reporun-logs-toggle', type: 'button', 'aria-label': 'Show or hide output' }, '▼');
    toggle.addEventListener('click', () => {
      logs.hidden = !logs.hidden;
      logs.style.display = logs.hidden ? 'none' : '';
      toggle.textContent = logs.hidden ? '▶' : '▼';
    });

    return {
      node: el('div', { class: 'reporun-progress' },
        el('div', { class: 'reporun-repo-badge' }, info.name),
        el('div', { class: 'reporun-steps' }, steps),
        el('div', { class: 'reporun-logs' }, el('div', { class: 'reporun-logs-header' }, el('span', {}, 'Output'), toggle), logs)),
      step({ step, status, message }) {
        const item = rows.get(step === 'heal' ? 'build' : step);
        if (!item) return;
        const done = status === 'done' && step !== 'heal';
        item.row.dataset.status = done ? 'done' : 'running';
        item.indicator.replaceChildren(done ? icons.check() : el('div', { class: 'reporun-spinner' }));
        item.detail.textContent = done ? '' : message || '';
      },
      log(message, type = 'build') {
        logs.append(el('div', { class: `reporun-log-line reporun-log-${type}` }, message));
        while (logs.childElementCount > MAX_LOG_LINES) logs.firstElementChild.remove();
        logs.scrollTop = logs.scrollHeight;
      },
    };
  }

  async function execute(info, body, options = {}) {
    const run = runNumber;
    const progress = createProgress(info);
    body.replaceChildren(progress.node);

    let sessionId;
    try {
      ({ sessionId } = await reporunApi.run(info.url, options));
    } catch (err) {
      if (run === runNumber) showError(body, 'Could not start', err.message);
      return;
    }
    if (run !== runNumber) return;

    stopFollowing = reporunApi.follow(sessionId, (event) => {
      if (run !== runNumber) return;
      switch (event.type) {
        case 'step': progress.step(event); break;
        case 'build_log': progress.log(event.message); break;
        case 'run_log': progress.log(event.message, 'run'); break;
        case 'cache_hit':
        case 'notice': progress.log(event.message, 'run'); break;
        case 'heal': progress.log(`AI fix ${event.attempt}: ${event.reasoning}`, 'run'); break;
        case 'resolution_needed': body.replaceChildren(questions(sessionId, event.resolutions)); break;
        case 'resolution_done': body.replaceChildren(progress.node); break;
        case 'ready': showReady(info, body, sessionId, event); break;
        case 'completed': showResult(body, 'Finished', event.message, sessionId); break;
        case 'exited': showError(body, 'The app stopped', event.message); break;
        case 'error': showError(body, 'This repository could not be run', event.message, event.detail); break;
        case 'stopped': closeModal(); break;
        default:
      }
    });
  }

  function questions(sessionId, items) {
    const error = el('p', { class: 'reporun-resolution-validation', role: 'alert' });
    const fields = items.map((item) => {
      if (item.options) {
        return el('fieldset', { class: 'reporun-resolution-field' },
          el('legend', { class: 'reporun-field-label' }, item.description),
          el('div', { class: 'reporun-radio-group' }, item.options.map(option => el('label', { class: 'reporun-radio-option' },
            el('input', { type: 'radio', name: item.id, value: option.value }), el('span', {}, option.label)))));
      }
      const secret = item.type === 'missing_secret';
      return el('div', { class: 'reporun-resolution-field' },
        el('label', { class: 'reporun-field-label', for: `reporun-${item.id}` },
          el('span', { class: secret ? 'reporun-field-name' : '' }, secret ? item.name : item.description),
          item.service && el('a', { class: 'reporun-field-link', href: item.service.url, target: '_blank', rel: 'noopener noreferrer' }, `Get ${item.service.service} key →`)),
        el('p', { class: 'reporun-field-desc' }, (secret ? item.description : item.hint) || ''),
        el('input', { id: `reporun-${item.id}`, name: item.id, class: 'reporun-field-input', type: secret ? 'password' : 'text', value: item.suggestion || '', placeholder: item.placeholder || '', autocomplete: 'off', spellcheck: false }));
    });
    const submit = el('button', { class: 'reporun-action-btn reporun-action-primary reporun-submit-btn', type: 'submit' }, 'Continue →');
    const form = el('form', { class: 'reporun-resolution' },
      header('resolution', 'Almost there!', 'This repository needs a few details before it can run.'),
      el('div', { class: 'reporun-resolution-fields' }, fields,
        items.some(item => item.type === 'missing_secret') && el('p', { class: 'reporun-field-security' }, '🔒 Leave a value blank to skip it. Values stay in memory and are never saved.'),
        error),
      submit);

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const values = new FormData(form);
      const answers = { envVars: {} };
      for (const item of items) {
        const value = String(values.get(item.id) || '').trim();
        if (item.type === 'package_selection') answers.selectedPackage = value;
        else if (item.type === 'gpu_required') answers.gpuChoice = value;
        else if (item.type === 'ambiguous_entrypoint') answers.startCommand = value;
        else if (value) answers.envVars[item.name] = value;
      }
      submit.disabled = true;
      error.textContent = '';
      try {
        await reporunApi.answer(sessionId, answers);
      } catch (err) {
        error.textContent = err.message;
        submit.disabled = false;
      }
    });
    return form;
  }

  // ── Results ──

  async function openDashboard(sessionId) {
    const { serverUrl } = await reporunApi.getSettings();
    window.open(`${serverUrl}/dashboard/?session=${sessionId}`, '_blank', 'noopener');
  }

  function showResult(body, title, subtitle, sessionId, { previewUrl, ports } = {}) {
    const stop = el('button', { class: 'reporun-stop-btn', type: 'button' }, 'Stop session');
    stop.addEventListener('click', async () => {
      stop.disabled = true;
      stop.textContent = 'Stopping…';
      try {
        await reporunApi.stop(sessionId);
        closeModal();
      } catch {
        stop.disabled = false;
        stop.textContent = 'Stop session';
      }
    });
    const meta = (label, value) => el('div', { class: 'reporun-meta-item' }, el('span', { class: 'reporun-meta-label' }, label), el('span', { class: 'reporun-meta-value' }, value));

    body.replaceChildren(el('div', { class: 'reporun-ready' },
      el('div', { class: 'reporun-ready-icon' }, icons.success()),
      el('h2', { class: 'reporun-ready-title' }, title),
      el('p', { class: 'reporun-ready-subtitle' }, subtitle),
      el('div', { class: 'reporun-ready-actions' },
        previewUrl && el('a', { class: 'reporun-action-btn reporun-action-primary', href: previewUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Open preview ↗'),
        el('button', { class: 'reporun-action-btn reporun-action-secondary', type: 'button', onclick: () => openDashboard(sessionId) }, 'Logs & terminal')),
      ports && el('div', { class: 'reporun-ready-meta' }, meta('Port', ports.host), meta('Session', sessionId.slice(0, 8))),
      stop));
  }

  function showReady(info, body, sessionId, event) {
    const text = event.previewUrl ? `${info.name} is running` : `${info.name} is running, but no web page has answered yet`;
    showResult(body, 'Ready to go!', text, sessionId, event);
  }

  // ── Start ──

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && document.getElementById(MODAL_ID)) closeModal();
  });

  // GitHub redraws parts of the page as you browse, so keep checking.
  let scheduled = false;
  new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    setTimeout(() => { scheduled = false; addButton(); }, 300);
  }).observe(document.body, { childList: true, subtree: true });
  addButton();
})();
