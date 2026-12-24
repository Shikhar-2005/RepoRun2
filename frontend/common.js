/* Helpers shared by the homepage and the dashboard. */

/** Create an element. Text is always inserted as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'class') node.className = value;
    else if (name === 'data') Object.assign(node.dataset, value);
    else if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (name in node && name !== 'list') node[name] = value;
    else node.setAttribute(name, value);
  }
  node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
  return node;
}

async function api(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error('Cannot reach the RepoRun2 server. Is it still running?');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error((data.error && data.error.message) || data.message || `Request failed (${response.status})`);
  return data;
}

/** Follow a session's progress. Reconnects by itself without repeats. */
function followSession(sessionId, onEvent, onLost = () => {}) {
  const source = new EventSource(`/api/repo/status/${sessionId}`);
  source.onmessage = message => onEvent(JSON.parse(message.data));
  source.onerror = () => { if (source.readyState === EventSource.CLOSED) onLost(); };
  return source;
}

function externalLink(url, text, className) {
  return el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: className }, text);
}

/** Build a form for a paused session's questions. */
function questionForm(sessionId, questions) {
  const error = el('p', { class: 'hint error', role: 'alert' });
  const fields = questions.map((question) => {
    if (question.options) {
      return el('fieldset', { class: 'question', style: 'border:0' },
        el('p', {}, question.description),
        question.options.map(option => el('label', { class: 'choice' },
          el('input', { type: 'radio', name: question.id, value: option.value }), option.label)));
    }
    const command = question.type === 'ambiguous_entrypoint';
    return el('div', { class: 'question' },
      el('p', {}, el('label', { for: question.id }, command ? question.description : `${question.name}: ${question.description}`), ' ',
        question.service && externalLink(question.service.url, `Get a ${question.service.service} key →`, 'env-link')),
      question.hint && el('p', { class: 'hint' }, question.hint),
      el('input', {
        id: question.id, name: question.id, class: 'text-input', type: command ? 'text' : 'password',
        value: question.suggestion || '', placeholder: question.placeholder, autocomplete: 'off', spellcheck: false,
      }));
  });
  const button = el('button', { class: 'action-btn', type: 'submit' }, 'Continue');
  const secrets = questions.some(question => question.type === 'missing_secret');

  const form = el('form', {}, fields,
    secrets && el('p', { class: 'hint' }, 'Leave a value blank to continue without it. Values stay in memory and are never saved.'),
    error, el('div', { class: 'build-run-row' }, button));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = new FormData(form);
    const resolutions = { envVars: {} };
    for (const question of questions) {
      const value = String(values.get(question.id) || '').trim();
      if (question.type === 'package_selection') resolutions.selectedPackage = value;
      else if (question.type === 'gpu_required') resolutions.gpuChoice = value;
      else if (question.type === 'ambiguous_entrypoint') resolutions.startCommand = value;
      else if (value) resolutions.envVars[question.name] = value;
    }
    button.disabled = true;
    error.textContent = '';
    try {
      await api(`/resolution/${sessionId}`, { method: 'POST', body: { resolutions } });
      form.remove();
    } catch (err) {
      error.textContent = err.message;
      button.disabled = false;
    }
  });
  return form;
}
