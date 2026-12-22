import { element } from './people.js';

const $ = (id) => document.getElementById(id);

show('manage-or-login');

async function request(method, path, body) {
  const response = await fetch(`/api/admin${path}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  }).catch(() => null);
  if (!response) return { error: 'The server didn’t answer. Check your connection and try again.' };
  const answer = await response.json().catch(() => ({ error: 'Something went wrong. Try again.' }));
  if (answer.error === 'login') show('login');
  if (answer.error === 'off') show('off');
  return answer;
}

/** Ask the server for the list. If we are not logged in, it says so, and we show that. */
async function show(page) {
  if (page === 'manage-or-login') {
    const answer = await request('GET', '/sites');
    if (answer.added) showList(answer);
    else if (!['login', 'off'].includes(answer.error)) $('login-error').textContent = answer.error;
    return;
  }
  for (const id of ['off', 'login', 'manage']) $(id).hidden = id !== page;
  $('logout').hidden = page !== 'manage';
  if (page === 'login') $('password').focus();
}

function showList({ added, builtIn, isLasting }) {
  show('manage');
  $('not-lasting').hidden = isLasting;
  $('list-error').textContent = '';
  $('site-list').replaceChildren(...builtIn.map((site) => row(site)), ...added.map((site) => row(site, true)));
}

function row(site, canRemove = false) {
  const item = element('li');
  const about = element('div');
  const how = { embed: 'Not synced', file: 'Synced' }[site.kind] ?? 'Synced, built in';
  about.append(element('strong', '', site.name), element('span', 'hint', `${how}. ${site.example}`));
  item.append(about);
  if (canRemove) {
    const button = element('button', 'button button-quiet', 'Remove');
    button.setAttribute('aria-label', `Remove ${site.name}`);
    button.addEventListener('click', async () => {
      const answer = await request('DELETE', `/sites/${site.id}`);
      if (answer.added) showList(answer);
      else $('list-error').textContent = answer.error;
    });
    item.append(button);
  }
  return item;
}

function formValues() {
  return {
    name: $('site-name').value,
    kind: document.querySelector('[name=kind]:checked').value,
    host: $('host').value,
    page: $('page').value,
    embed: $('embed').value,
  };
}

function clearCheck() {
  $('add-error').textContent = '';
  $('verdict').textContent = '';
  $('preview').hidden = true;
  $('preview').replaceChildren(); // also stops a video that is playing in it
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('login-error').textContent = '';
  const answer = await request('POST', '/login', { password: $('password').value });
  $('password').value = '';
  if (answer.ok) show('manage-or-login');
  else $('login-error').textContent = answer.error;
});

$('logout').addEventListener('click', async () => {
  await request('POST', '/logout');
  show('login');
});

for (const choice of document.querySelectorAll('[name=kind]')) {
  choice.addEventListener('change', () => {
    const { kind } = formValues();
    $('file-fields').hidden = kind !== 'file';
    $('embed-fields').hidden = kind !== 'embed';
    clearCheck();
  });
}

$('check').addEventListener('click', async () => {
  clearCheck();
  $('verdict').textContent = 'Checking…';
  const values = formValues();
  const answer = await request('POST', '/check', { ...values, name: values.name || 'New', link: $('test-link').value });
  $('verdict').textContent = answer.message ?? answer.error;
  if (!answer.address || answer.verdict === 'no') return;

  // Show it for real, exactly as a room would.
  const preview = document.createElement(values.kind === 'file' ? 'video' : 'iframe');
  preview.src = answer.address;
  if (values.kind === 'file') preview.controls = true;
  else preview.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-presentation');
  $('preview').append(preview);
  $('preview').hidden = false;
});

$('add-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('add-error').textContent = '';
  const answer = await request('POST', '/sites', formValues());
  if (!answer.added) {
    $('add-error').textContent = answer.error;
    return;
  }
  for (const id of ['site-name', 'host', 'page', 'embed', 'test-link']) $(id).value = '';
  clearCheck();
  showList(answer);
});
