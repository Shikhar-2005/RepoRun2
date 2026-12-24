/* Homepage: analyze a repository, review the plan, then build and run it. */

const $ = id => document.getElementById(id);
const SOURCES = {
  template: 'Matched by rules', ai: 'Written by AI', dockerfile: 'Project’s own Dockerfile',
  compose: 'Project’s own Compose file', custom: 'Custom Dockerfile',
};
const MAX_LOG_LINES = 1000;

let analysis = null;   // the latest /api/analyze result, plus repoUrl
let sessionId = null;
let events = null;
let aiAvailable = false;
let busy = false;

// ── Status log ──

function log(message, type = '') {
  const time = new Date().toLocaleTimeString('en-US', { hour12: false });
  const output = $('logsOutput');
  const following = output.scrollHeight - output.scrollTop - output.clientHeight < 40;
  output.append(el('span', { class: `log-entry ${type}` }, el('span', { class: 'timestamp' }, `[${time}]`), message));
  while (output.childElementCount > MAX_LOG_LINES) output.firstElementChild.remove();
  if (following) output.scrollTop = output.scrollHeight;
}

function setDot(state = '') {
  $('statusDot').className = `status-dot ${state}`;
}

function setBusy(value, button = null) {
  busy = value;
  for (const id of ['analyzeBtn', 'aiBtn', 'buildBtn']) {
    $(id).disabled = value || (id === 'aiBtn' && !aiAvailable);
    $(id).classList.toggle('loading', value && button === id);
  }
  $('packageSelect').disabled = value;
}

function show(id, visible = true) {
  $(id).hidden = !visible;
}

// ── Step 1: analyze ──

async function analyze({ mode = 'auto', selectedPackage } = {}) {
  const repoUrl = $('repoUrl').value.trim();
  if (busy) return;
  if (!repoUrl) {
    log('Please enter a repository URL.', 'error');
    $('repoUrl').focus();
    return;
  }

  if (!selectedPackage) $('reviewPanel').classList.remove('visible');
  $('resultsPanel').classList.remove('visible');
  setBusy(true, mode === 'ai' ? 'aiBtn' : 'analyzeBtn');
  setDot('active');
  log(`${mode === 'ai' ? 'Analyzing with AI' : 'Analyzing'}: ${repoUrl}${selectedPackage ? ` (${selectedPackage})` : ''}`, 'info');

  try {
    const { data } = await api('/analyze', { method: 'POST', body: { repoUrl, mode, overrides: { selectedPackage } } });
    analysis = { ...data, repoUrl, mode };
    log(`Stack detected: ${data.detected_stack}`, 'success');
    data.notices.forEach(notice => log(notice, 'warn'));
    renderReview(data);
    setDot();
  } catch (err) {
    log(err.message, 'error');
    setDot('error');
  } finally {
    setBusy(false);
  }
}

function renderReview(data) {
  $('detectedStack').textContent = data.detected_stack;
  $('sourceTag').textContent = SOURCES[data.source] || '';

  show('packageSection', data.packages.length > 1 && !['compose', 'dockerfile'].includes(data.source));
  $('packageSelect').replaceChildren(
    ...(data.selected_package ? [] : [el('option', { value: '' }, 'Choose an app…')]),
    ...data.packages.map(name => el('option', { value: name, selected: name === data.selected_package }, name)),
  );

  show('planDetails', !data.package_needed);
  show('commandSection', data.start_command_needed);
  $('startCommand').value = data.start_command || '';
  show('gpuSection', data.requires_gpu);
  $('gpuChoice').checked = false;
  renderEnvInputs(data.env_details, data.services);

  show('explanationSection', Boolean(data.build_command_explanation));
  $('buildExplanation').textContent = data.build_command_explanation;
  show('dockerfileSection', Boolean(data.dockerfile));
  $('dockerfileName').textContent = data.source === 'compose' ? 'Compose file' : 'Dockerfile';
  $('dockerfileCode').textContent = data.dockerfile;

  $('reviewPanel').classList.add('visible');
  $('reviewPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });

  if (data.package_needed) log('This repository contains several apps. Choose one below.', 'warn');
  else if (data.required_envs.length) log('Fill in the environment variables below, then click Build & Run.', 'warn');
  else log('Click Build & Run when ready.', 'info');
}

function renderEnvInputs(variables, services) {
  const row = item => el('div', { class: 'env-input-row' },
    el('label', { class: `env-input-label${item.required ? '' : ' optional'}`, for: `env-${item.name}`, title: item.description || '' }, item.name),
    el('input', {
      id: `env-${item.name}`, class: 'env-input-field', data: { env: item.name }, autocomplete: 'off', spellcheck: false,
      type: /KEY|SECRET|TOKEN|PASSWORD|CREDENTIAL/i.test(item.name) ? 'password' : 'text',
      placeholder: item.defaultValue ? `Default: ${item.defaultValue}` : item.description || `Enter ${item.name}`,
    }),
    item.service && externalLink(item.service.url, `Get key →`, 'env-link'));

  const required = variables.filter(item => item.required);
  const optional = variables.filter(item => !item.required);
  const area = $('envInputArea');
  area.replaceChildren();
  if (required.length) area.append(el('div', { class: 'env-input-group' }, required.map(row)));
  else area.append(el('span', { class: 'env-none' }, 'Nothing needs to be filled in.'));
  if (optional.length) {
    area.append(el('details', { class: 'optional-envs' },
      el('summary', {}, `${optional.length} optional variable${optional.length > 1 ? 's' : ''}`),
      el('div', { class: 'env-input-group' }, optional.map(row))));
  }
  area.append(el('p', { class: 'hint' },
    'Leave a value blank to skip it. Values go straight to the container and are never saved.',
    services.length ? ` ${services.join(' and ')} will be started for you.` : ''));
}

// ── Step 2: build and run ──

async function build() {
  if (!analysis || busy) return;
  const overrides = { envVars: {}, envVarsReviewed: true, selectedPackage: analysis.selected_package || undefined };
  document.querySelectorAll('.env-input-field').forEach((input) => {
    if (input.value.trim()) overrides.envVars[input.dataset.env] = input.value.trim();
  });

  if (analysis.start_command_needed) {
    overrides.startCommand = $('startCommand').value.trim();
    if (!overrides.startCommand) {
      log('Enter a start command first.', 'error');
      $('startCommand').focus();
      return;
    }
  }
  if (analysis.requires_gpu) {
    if (!$('gpuChoice').checked) {
      log('Confirm that you want to try this GPU project on the CPU.', 'error');
      $('gpuChoice').focus();
      return;
    }
    overrides.gpuChoice = 'cpu_fallback';
  }
  if (analysis.source === 'ai') {
    // Run exactly what was reviewed instead of asking the AI again.
    Object.assign(overrides, { dockerfile: analysis.dockerfile, source: 'ai', stack: analysis.detected_stack, explanation: analysis.build_command_explanation });
  }

  setBusy(true, 'buildBtn');
  setDot('active');
  resetResults();
  try {
    const started = await api('/repo/run', { method: 'POST', body: { repoUrl: analysis.repoUrl, overrides } });
    follow(started.sessionId);
  } catch (err) {
    log(err.message, 'error');
    setDot('error');
    setBusy(false);
  }
}

function resetResults() {
  if (events) events.close();
  sessionId = null;
  $('questionArea').replaceChildren();
  $('healTimeline').replaceChildren();
  for (const id of ['buildBanner', 'containerBanner', 'healSection', 'errorSection', 'finalDockerSection']) show(id, false);
  $('resultsPanel').classList.remove('visible');
}

function follow(id) {
  sessionId = id;
  history.replaceState(null, '', `?session=${id}`);
  events = followSession(id, handleEvent, () => {
    log('The connection to this session was lost.', 'error');
    finish('error');
  });
}

function finish(dot) {
  setBusy(false);
  setDot(dot);
}

function banner(kind, icon, text, meta = '') {
  $('buildBanner').className = `build-banner ${kind}-banner`;
  $('buildBanner').replaceChildren(el('span', { class: 'banner-icon' }, icon), el('span', {}, text), el('span', { class: 'banner-meta' }, meta));
  show('buildBanner');
  $('resultsPanel').classList.add('visible');
}

async function showFinalSetup() {
  try {
    const { session } = await api(`/session/${sessionId}`);
    $('finalDockerfile').textContent = session.dockerfile || '';
    show('finalDockerSection', Boolean(session.dockerfile));
    return session;
  } catch {
    return null;
  }
}

async function handleEvent(event) {
  switch (event.type) {
    case 'step':
      if (event.message) log(event.message, event.step === 'heal' ? 'warn' : 'info');
      break;
    case 'build_log':
    case 'run_log':
      log(event.message);
      break;
    case 'cache_hit':
      log(event.message, 'info');
      break;
    case 'notice':
      log(event.message, 'warn');
      break;
    case 'heal':
      show('healSection');
      $('resultsPanel').classList.add('visible');
      $('healTimeline').append(el('div', { class: 'heal-entry' },
        el('div', { class: 'heal-entry-header' }, `🔄 Attempt ${event.attempt} failed while ${event.stage === 'start' ? 'starting' : 'building'} → fixed by AI`),
        el('div', { class: 'heal-entry-reason' }, event.reasoning),
        el('details', { class: 'optional-envs' }, el('summary', {}, 'Error'), el('div', { class: 'error-block' }, event.errorSnippet))));
      break;
    case 'resolution_needed':
      $('questionArea').replaceChildren(questionForm(sessionId, event.resolutions));
      $('resultsPanel').classList.add('visible');
      log('A few details are needed. Answer the questions below.', 'warn');
      break;
    case 'resolution_done':
      $('questionArea').replaceChildren();
      break;
    case 'ready': {
      finish('active');
      const session = await showFinalSetup();
      const attempts = session ? session.attempts : 1;
      banner('success', '✅', 'The app is running', `${attempts} attempt${attempts > 1 ? 's' : ''}`);
      renderRunning(event);
      log(event.previewUrl ? `Running at ${event.previewUrl}` : 'The app is running.', 'success');
      $('resultsPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      break;
    }
    case 'completed':
      finish('');
      await showFinalSetup();
      banner('info', '🏁', event.message);
      log(event.message, 'success');
      break;
    case 'exited':
      show('containerBanner', false);
      banner('failed', '⏹️', event.message);
      log(event.message, 'warn');
      setDot('');
      break;
    case 'error':
      finish('error');
      $('questionArea').replaceChildren();
      banner('failed', '❌', event.message);
      $('errorBlock').textContent = event.detail || '';
      show('errorSection', Boolean(event.detail));
      log(event.message, 'error');
      await showFinalSetup();
      $('resultsPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      break;
    case 'stopped':
      events.close();
      finish('');
      show('containerBanner', false);
      banner('info', '⏹️', event.message);
      log(event.message, 'info');
      history.replaceState(null, '', '/');
      break;
    default:
  }
}

function renderRunning({ previewUrl, ports }) {
  const stop = el('button', { class: 'action-btn danger', type: 'button' }, 'Stop');
  const id = sessionId;
  stop.addEventListener('click', async () => {
    stop.disabled = true;
    stop.textContent = 'Stopping…';
    try {
      await api(`/session/${id}`, { method: 'DELETE' });
    } catch (err) {
      log(err.message, 'error');
      stop.disabled = false;
      stop.textContent = 'Stop';
    }
  });
  $('containerBanner').replaceChildren(
    el('span', { class: 'banner-icon' }, '🌐'),
    previewUrl ? externalLink(previewUrl, `Open app at localhost:${ports.host}`) : el('span', {}, 'No web page has answered yet'),
    el('span', { class: 'spacer' }),
    el('a', { href: `/dashboard/?session=${id}` }, 'Logs & terminal'),
    stop,
  );
  show('containerBanner');
}

// ── Setup ──

$('repoForm').addEventListener('submit', (event) => { event.preventDefault(); analyze(); });
$('aiBtn').addEventListener('click', () => analyze({ mode: 'ai' }));
$('buildBtn').addEventListener('click', build);
$('packageSelect').addEventListener('change', (event) => {
  if (event.target.value) analyze({ mode: analysis.mode, selectedPackage: event.target.value });
});

document.querySelectorAll('[data-copy]').forEach((button) => {
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($(button.dataset.copy).textContent);
      button.textContent = 'Copied!';
      button.classList.add('copied');
    } catch {
      button.textContent = 'Copy failed';
    }
    setTimeout(() => { button.textContent = 'Copy'; button.classList.remove('copied'); }, 2000);
  });
});

async function init() {
  log('Paste a GitHub URL and click Analyze.', 'info');
  try {
    const health = await api('/health');
    aiAvailable = health.ai.available;
    $('aiBtn').disabled = !aiAvailable;
    const hints = [];
    if (!health.docker.available) hints.push('Docker is not running. Start Docker Desktop before you build.');
    if (!aiAvailable) hints.push('AI is not set up, so “Deploy with AI” is off. Everything else works without it.');
    $('serverHint').textContent = hints.join(' ');
    $('serverHint').classList.toggle('error', !health.docker.available);
  } catch (err) {
    log(err.message, 'error');
  }

  // Pick up a running session after a page refresh.
  const previous = new URLSearchParams(location.search).get('session');
  if (previous) {
    try {
      const { session } = await api(`/session/${encodeURIComponent(previous)}`);
      $('repoUrl').value = `https://github.com/${session.repoKey}`;
      if (!['ready', 'error', 'completed'].includes(session.status)) setBusy(true, 'buildBtn');
      follow(session.id);
    } catch {
      history.replaceState(null, '', '/');
    }
  }
}

init();
