import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createApp } from '../server/app.js';
import { positionAt } from '../shared/sync.js';

const LINK = 'https://youtu.be/aqz-KE-bpKQ?t=30';
const CODE = 'K7QF2M';

let app;
let port;
const clients = [];

test.before(async () => {
  app = createApp({ hostAwayMs: 150 });
  app.server.listen(0);
  await once(app.server, 'listening');
  port = app.server.address().port;
});

test.afterEach(() => {
  clients.splice(0).forEach((client) => client.socket.terminate());
  app.rooms.clear();
});

test.after(() => app.server.close());

/** A tiny client that remembers messages and can wait for the next one of a type. */
async function connect(name, code = CODE, extra = {}) {
  const socket = new WebSocket(`ws://localhost:${port}/ws`);
  const inbox = [];
  const waiting = [];
  socket.on('message', (raw) => {
    const message = JSON.parse(raw);
    const index = waiting.findIndex((wait) => wait.matches(message));
    if (index >= 0) waiting.splice(index, 1)[0].resolve(message);
    else inbox.push(message);
  });
  const client = {
    socket,
    inbox,
    send: (message) => socket.send(typeof message === 'string' ? message : JSON.stringify(message)),
    next(type, check = () => true) {
      const matches = (message) => message.type === type && check(message);
      const index = inbox.findIndex(matches);
      if (index >= 0) return Promise.resolve(inbox.splice(index, 1)[0]);
      return new Promise((resolve) => waiting.push({ matches, resolve }));
    },
  };
  clients.push(client);
  await once(socket, 'open');
  if (name !== null) client.send({ type: 'join', code, name, ...extra });
  return client;
}

test('one person loads and plays, the other gets the same video at the same time', async () => {
  const rafi = await connect('Rafi');
  await rafi.next('welcome');
  const maya = await connect('Maya');
  await maya.next('welcome');

  rafi.send({ type: 'load', link: LINK });
  const loaded = await maya.next('playback');
  assert.deepEqual(loaded.playback.source, { kind: 'youtube', id: 'aqz-KE-bpKQ', site: 'YouTube', title: null });
  assert.equal(loaded.playback.position, 30);
  assert.equal(loaded.playback.playing, false);

  maya.send({ type: 'play' });
  const forRafi = await rafi.next('playback', (message) => message.playback.playing);
  const forMaya = await maya.next('playback', (message) => message.playback.playing);
  assert.deepEqual(forRafi.playback, forMaya.playback);
});

test('someone who joins late gets the current position', async () => {
  const rafi = await connect('Rafi');
  rafi.send({ type: 'load', link: LINK });
  rafi.send({ type: 'play' });
  await rafi.next('playback', (message) => message.playback.playing);
  await new Promise((resolve) => setTimeout(resolve, 400));

  const maya = await connect('Maya');
  const { playback, serverTime } = await maya.next('welcome');
  const position = positionAt(playback, serverTime);
  assert.ok(position >= 30.35 && position < 31, `position was ${position}`);
});

test('the page shows the name the server was given, safely', async () => {
  const named = createApp({ siteName: 'Film <Club>' });
  named.server.listen(0);
  await once(named.server, 'listening');
  for (const path of ['/', '/r/K7QF2M']) {
    const page = await (await fetch(`http://localhost:${named.server.address().port}${path}`)).text();
    assert.match(page, /<title>Film &#60;Club&#62;<\/title>/);
    assert.doesNotMatch(page, /Same Second/);
  }
  named.server.closeAllConnections();
  named.server.close();
});

test('rooms are separate', async () => {
  const rafi = await connect('Rafi', 'AAAAAA');
  const maya = await connect('Maya', 'BBBBBB');
  await maya.next('welcome');
  rafi.send({ type: 'load', link: LINK });
  await rafi.next('playback');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(maya.inbox.some((message) => message.type === 'playback'), false);
});

test('bad messages are ignored and do not break the room', async () => {
  const rafi = await connect('Rafi');
  await rafi.next('welcome');
  for (const bad of ['not json', 'null', '[]', { type: 'nope' }, { type: 'seek', position: 'x' }, { type: 'play' }]) {
    rafi.send(bad);
  }
  rafi.send({ type: 'load', link: 'https://example.com' });
  assert.match((await rafi.next('problem')).reason, /listed websites/);
  rafi.send({ type: 'chat', text: '  হ্যালো   everyone ' });
  const { entry } = await rafi.next('log', (message) => message.entry.kind === 'chat');
  assert.equal(entry.text, 'হ্যালো everyone');
});

test('nothing works before joining, and a bad code is refused', async () => {
  const stranger = await connect(null);
  stranger.send({ type: 'chat', text: 'hi' });
  stranger.send({ type: 'join', code: 'bad', name: 'X' });
  assert.match((await stranger.next('refused')).reason, /code/);
});

test('a room holds 20 people and refuses the next', async () => {
  for (let i = 0; i < 20; i += 1) await (await connect(`P${i}`)).next('welcome');
  const extra = await connect('Extra');
  assert.match((await extra.next('refused')).reason, /20 people/);
});

test('the video stops when the last person leaves', async () => {
  const rafi = await connect('Rafi');
  rafi.send({ type: 'load', link: LINK });
  rafi.send({ type: 'play' });
  await rafi.next('playback', (message) => message.playback.playing);
  rafi.socket.close();
  await once(rafi.socket, 'close');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(app.rooms.get(CODE).room.playback.playing, false);
});

test('the people list says who is in voice and who is muted', async () => {
  const rafi = await connect('Rafi');
  await rafi.next('welcome');
  rafi.send({ type: 'voice', state: 'on' });
  assert.equal((await rafi.next('people')).people[0].voice, 'on');
  rafi.send({ type: 'voice', state: 'muted' });
  assert.equal((await rafi.next('people')).people[0].voice, 'muted');
  rafi.send({ type: 'voice', state: 'shouting' });
  rafi.send({ type: 'voice', state: 'off' });
  assert.equal((await rafi.next('people')).people[0].voice, 'off');
});

test('voice holds 8 people', async () => {
  for (let i = 0; i < 8; i += 1) {
    const talker = await connect(`P${i}`);
    talker.send({ type: 'voice', state: 'on' });
    await talker.next('log', (message) => message.entry.action === 'voice-joined');
  }
  const extra = await connect('Extra');
  extra.send({ type: 'voice', state: 'on' });
  assert.match((await extra.next('voice-full')).reason, /8 people/);
});

test('one person shares at a time, and the video waits meanwhile', async () => {
  const rafi = await connect('Rafi');
  const maya = await connect('Maya');
  await maya.next('welcome');
  rafi.send({ type: 'load', link: LINK });
  rafi.send({ type: 'play' });
  await maya.next('playback', (message) => message.playback.playing);

  rafi.send({ type: 'share', on: true });
  await maya.next('playback', (message) => !message.playback.playing);
  maya.send({ type: 'share', on: true });
  assert.ok(await maya.next('share-taken'));
  maya.send({ type: 'load', link: LINK });
  assert.match((await maya.next('problem')).reason, /sharing/);
  maya.send({ type: 'share', on: false }); // only Rafi can stop it
  const { people } = await maya.next('people', (message) => message.people.some((person) => person.isSharing));
  assert.equal(people.find((person) => person.isSharing).name, 'Rafi');

  rafi.socket.close(); // leaving stops the share too
  await maya.next('people', (message) => message.people.every((person) => !person.isSharing));
  maya.send({ type: 'play' });
  await maya.next('playback', (message) => message.playback.playing);
});

test('signals reach only the person they are for, and only in the same room', async () => {
  const rafi = await connect('Rafi');
  const maya = await connect('Maya');
  const tom = await connect('Tom');
  const stranger = await connect('Stranger', 'BBBBBB');
  const { you: rafiId } = await rafi.next('welcome');
  const { you: mayaId } = await maya.next('welcome');
  await tom.next('welcome');
  await stranger.next('welcome');
  stranger.send({ type: 'signal', to: mayaId, signal: 'from outside' });
  rafi.send({ type: 'signal', to: mayaId, signal: { candidate: 'x' } });
  assert.deepEqual(await maya.next('signal'), { type: 'signal', from: rafiId, signal: { candidate: 'x' } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(tom.inbox.some((message) => message.type === 'signal'), false);
});
