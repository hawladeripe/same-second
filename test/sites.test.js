import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createApp } from '../server/app.js';
import { findArchiveVideo } from '../server/archive.js';
import { checkAddress, isInside } from '../server/check.js';
import { createFileStore, createStore, Sites } from '../server/sites.js';
import { BUILT_IN, matchLink, validateSite } from '../shared/links.js';

const FILES = { name: 'Film Club', kind: 'file', host: 'https://www.films.example.com/' };
const EMBED = { name: 'Dailymotion', kind: 'embed', page: 'https://www.dailymotion.com/video/{id}', embed: 'https://geo.dailymotion.com/player.html?video={id}' };
const PASSWORD = 'a long enough password';
const added = [FILES, EMBED].map((input, index) => ({ id: String(index), ...validateSite(input).site }));
const find = (link) => {
  const match = matchLink(link, [...BUILT_IN, ...added]);
  return match && [match.kind, match.id];
};

// ---- Recognising links ----

test('recognises links from every kind of website', () => {
  assert.deepEqual(find('https://youtu.be/aqz-KE-bpKQ'), ['youtube', 'aqz-KE-bpKQ']);
  assert.deepEqual(find('https://vimeo.com/76979871'), ['vimeo', '76979871']);
  assert.deepEqual(find('vimeo.com/channels/staffpicks/76979871?x=1'), ['vimeo', '76979871']);
  assert.deepEqual(find('https://vimeo.com/76979871/ab12cd'), ['vimeo', '76979871/ab12cd']);
  assert.deepEqual(find('https://player.vimeo.com/video/76979871?h=ab12cd'), ['vimeo', '76979871/ab12cd']);
  assert.deepEqual(find('https://archive.org/details/BigBuckBunny_124'), ['archive', 'BigBuckBunny_124']);
  assert.deepEqual(find('https://archive.org/download/item/my%20film.mp4'), ['archive', 'item/my%20film.mp4']);
  assert.deepEqual(find('https://cdn.films.example.com/a/b.mp4?token=1'), ['file', 'https://cdn.films.example.com/a/b.mp4?token=1']);
  assert.deepEqual(find('https://www.dailymotion.com/video/x8abc?playlist=1'), ['embed', 'https://geo.dailymotion.com/player.html?video=x8abc']);
});

test('refuses everything that is not listed', () => {
  const links = ['', 'https://evil.example/film.mp4', 'http://films.example.com/a.mp4', 'https://films.example.com/page.html',
    'https://notfilms.example.com.evil.io/a.mp4', 'https://evil-films.example.com.io/a.mp4', 'https://www.dailymotion.com/user/x8abc',
    'https://www.dailymotion.com/video/', 'javascript:alert(1)', 'https://vimeo.com/about', 'https://www.dailymotion.com/video/"><script>'];
  for (const link of links) assert.equal(find(link), null, link);
});

test('explains what is wrong with a new website', () => {
  assert.equal(validateSite(FILES).site.host, 'films.example.com');
  const bad = [{}, { ...FILES, name: '' }, { ...FILES, host: 'localhost' }, { ...FILES, host: '192.168.1.1' }, { ...FILES, host: 'http://' },
    { ...EMBED, page: 'https://a.com/video/' }, { ...EMBED, embed: 'http://a.com/{id}' }, { ...EMBED, embed: 'https://{id}.a.com/' },
    { ...EMBED, embed: 'https://a.com/{id}/{id}' }, { ...EMBED, embed: 'javascript:alert({id})' }, { ...EMBED, kind: 'youtube' }];
  for (const input of bad) assert.ok(validateSite(input).error, JSON.stringify(input));
});

// ---- Keeping the list ----

test('the list survives a restart, and a damaged entry does not break it', async () => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'sites-')), 'data', 'sites.json');
  const sites = new Sites(createFileStore(file));
  await sites.load();
  await sites.add(FILES);
  assert.match((await sites.add({ ...EMBED, name: 'film club' })).error, /already/);
  const again = new Sites(createFileStore(file));
  await again.load();
  assert.equal(again.added[0].name, 'Film Club');

  await writeFile(file, JSON.stringify([...JSON.parse(await readFile(file, 'utf8')), { id: 'x', name: 'Bad', kind: 'embed', page: 'x', embed: 'javascript:1' }, null]));
  await again.load();
  assert.equal(again.added.length, 1);
});

test('the online database is used when it is set up, and a failure changes nothing', async () => {
  let saved = null;
  let isDown = false;
  const fetch = async (url, { headers, body }) => {
    assert.equal(headers.Authorization, 'Bearer secret');
    if (isDown) return { ok: false, status: 500 };
    const [command, , value] = JSON.parse(body);
    if (command === 'SET') saved = value;
    return { ok: true, json: async () => ({ result: command === 'GET' ? saved : 'OK' }) };
  };
  const store = createStore({ UPSTASH_REDIS_REST_URL: 'https://db.example', UPSTASH_REDIS_REST_TOKEN: 'secret', RENDER: 'true' }, fetch);
  assert.equal(store.isLasting, true);
  assert.equal(createStore({ RENDER: 'true' }).isLasting, false);
  const sites = new Sites(store);
  await sites.load();
  await sites.add(FILES);
  assert.equal(JSON.parse(saved)[0].name, 'Film Club');
  isDown = true;
  await assert.rejects(sites.add(EMBED));
  assert.equal(sites.added.length, 1);
});

// ---- Asking other websites ----

const answer = (status, headers = {}) => ({ status, headers: new Headers(headers), body: null });
const publicly = async () => [{ address: '93.184.216.34' }];

test('picks the version of an Internet Archive film that plays everywhere', async () => {
  const files = [{ name: 'film.ogv', format: 'Ogg Video' }, { name: 'film.mp4', format: 'MPEG4', size: '900' },
    { name: 'dir/film small.mp4', format: 'h.264', size: '100' }, { name: 'locked.mp4', format: 'h.264', size: '999', private: 'true' }];
  const fetch = async () => ({ ok: true, json: async () => ({ files, metadata: { title: 'A Film' } }) });
  assert.deepEqual(await findArchiveVideo('item', fetch), { url: 'https://archive.org/download/item/dir/film%20small.mp4', title: 'A Film' });
  assert.equal((await findArchiveVideo('item/film.mp4', fetch)).url, 'https://archive.org/download/item/film.mp4');
  assert.equal(await findArchiveVideo('item/none.mp4', fetch), null);
  assert.equal(await findArchiveVideo('book', async () => ({ ok: true, json: async () => ({}) })), null);
});

test('tells an admin whether a player may be shown here', async () => {
  const verdict = async (headers, kind = 'embed', status = 200) => (await checkAddress('https://a.com/x', kind, 'https://us.example', { fetch: async () => answer(status, headers), resolve: publicly })).verdict;
  assert.equal(await verdict({}), 'yes');
  assert.equal(await verdict({ 'x-frame-options': 'SAMEORIGIN' }), 'no');
  assert.equal(await verdict({ 'content-security-policy': "default-src *; frame-ancestors 'self' https://a.com" }), 'no');
  assert.equal(await verdict({ 'content-security-policy': 'frame-ancestors https://us.example', 'x-frame-options': 'DENY' }), 'yes');
  assert.equal(await verdict({}, 'embed', 403), 'unknown');
  assert.equal(await verdict({}, 'embed', 404), 'no');
  assert.equal(await verdict({ 'content-type': 'video/mp4', 'accept-ranges': 'bytes' }, 'file', 206), 'yes');
  assert.equal(await verdict({ 'content-type': 'text/html' }, 'file'), 'no');
});

test('the check never looks inside a private network', async () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.0.1', '::1', 'fd00::1', '::ffff:127.0.0.1', '0.0.0.0', 'nonsense']) {
    assert.equal(isInside(address), true, address);
  }
  assert.equal(isInside('93.184.216.34'), false);
  let asked = 0;
  const fetch = async () => { asked += 1; return answer(302, { location: 'https://inside.example/secret' }); };
  const resolve = async (host) => [{ address: host === 'inside.example' ? '169.254.169.254' : '93.184.216.34' }];
  const result = await checkAddress('https://a.com/x', 'embed', 'https://us.example', { fetch, resolve });
  assert.equal(result.verdict, 'no');
  assert.equal(asked, 1);
});

// ---- The admin page ----

async function start(options = {}) {
  const sites = new Sites(createFileStore(path.join(await mkdtemp(path.join(tmpdir(), 'sites-')), 'sites.json')));
  const app = createApp({ sites, adminPassword: PASSWORD, ...options });
  app.server.listen(0);
  await once(app.server, 'listening');
  const origin = `http://localhost:${app.server.address().port}`;
  const ask = (method, url, body, headers = {}) => fetch(`${origin}/api/admin${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', Origin: origin, ...headers },
    body: body && JSON.stringify(body),
  });
  return { app, sites, origin, ask, stop() { app.server.closeAllConnections(); app.server.close(); } };
}

test('without a password in the settings, the admin page is off', async () => {
  for (const adminPassword of [undefined, '', 'short']) {
    const server = await start({ adminPassword });
    assert.equal((await server.ask('POST', '/login', { password: adminPassword ?? '' })).status, 503);
    assert.equal((await server.ask('GET', '/sites')).status, 503);
    server.stop();
  }
});

test('nothing works without logging in', async () => {
  const server = await start();
  for (const [method, url] of [['GET', '/sites'], ['POST', '/sites'], ['DELETE', '/sites/1'], ['POST', '/check'], ['POST', '/logout']]) {
    assert.equal((await server.ask(method, url, method === 'GET' ? undefined : FILES)).status, 401, `${method} ${url}`);
    assert.equal((await server.ask(method, url, method === 'GET' ? undefined : FILES, { Cookie: `admin=${'0'.repeat(64)}` })).status, 401);
  }
  assert.equal(server.sites.added.length, 0);
  server.stop();
});

test('an admin can log in, add, remove and log out', async () => {
  const server = await start();
  const login = await server.ask('POST', '/login', { password: PASSWORD }, { 'X-Forwarded-Proto': 'https' });
  const cookie = login.headers.get('set-cookie');
  for (const rule of ['HttpOnly', 'SameSite=Strict', 'Secure']) assert.ok(cookie.includes(rule), rule);
  const headers = { Cookie: cookie.split(';')[0] };

  // Another website using the admin's login
  assert.equal((await server.ask('POST', '/sites', FILES, { ...headers, Origin: 'https://evil.example' })).status, 403);

  let list = await (await server.ask('POST', '/sites', FILES, headers)).json();
  assert.equal(list.added[0].name, 'Film Club');
  assert.equal((await server.ask('POST', '/sites', { ...EMBED, embed: 'javascript:{id}' }, headers)).status, 400);
  list = await (await server.ask('DELETE', `/sites/${list.added[0].id}`, {}, headers)).json();
  assert.equal(list.added.length, 0);
  await server.ask('POST', '/logout', {}, headers);
  assert.equal((await server.ask('GET', '/sites', undefined, headers)).status, 401);
  server.stop();
});

test('guessing the password is cut off, even with the right one afterwards', async () => {
  const server = await start();
  for (const password of ['a', 'b', { length: 99 }, null, 'e']) assert.equal((await server.ask('POST', '/login', { password })).status, 401);
  assert.equal((await server.ask('POST', '/login', { password: PASSWORD })).status, 429);
  server.stop();
});
