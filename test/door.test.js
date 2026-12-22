import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { WebSocket } from 'ws';
import { createApp } from '../server/app.js';
import { Door } from '../server/door.js';
import { addressOf, createLimit } from '../server/limits.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CODE = 'K7QF2M';
const host = { key: null, device: 'laptop', ip: '1.1.1.1' };
const guest = { key: null, device: 'phone', ip: '2.2.2.2' };

// ---- The door by itself ----

test('a one-time code works once', () => {
  const door = new Door({ isPrivate: true });
  assert.equal(door.check(host), 'in');
  door.enter(host);
  const { pass } = door.forHost();
  assert.match(pass, /^\d{6}$/);
  assert.equal(door.check(guest), 'needs-pass');
  assert.equal(door.check(guest, pass === '000000' ? '111111' : '000000'), 'wrong-pass');
  assert.equal(door.check(guest, `${pass.slice(0, 3)} ${pass.slice(3)}`), 'in');
  assert.notEqual(door.forHost().pass, pass);
  assert.equal(door.check({ ...guest, device: 'other' }, pass), 'wrong-pass');
});

test('someone who was let in can come back without a new code', () => {
  const door = new Door({ isPrivate: true });
  door.enter(host);
  const key = door.enter(guest);
  assert.equal(door.check({ ...guest, key }), 'in');
  assert.equal(door.check({ ...guest, key: 'made-up' }), 'needs-pass');
});

test('blocking works by key, by browser and by network', () => {
  const door = new Door();
  const owner = { ...host, key: door.enter(host) };
  const troll = { ...guest, key: door.enter(guest) };
  door.block(troll, 'Troll', owner);
  assert.equal(door.check(troll), 'blocked');
  assert.equal(door.check({ key: null, device: 'phone', ip: '3.3.3.3' }), 'blocked', 'same browser, new network');
  assert.equal(door.check({ key: null, device: null, ip: '2.2.2.2' }), 'blocked', 'same network, new browser');
  assert.equal(door.check({ key: null, device: 'tablet', ip: '4.4.4.4' }), 'in');
  door.unblock(door.forHost().blocked[0].id);
  assert.equal(door.check({ ...guest, key: null }), 'in');
});

test('blocking someone at home does not lock out the host or the family', () => {
  const door = new Door();
  const owner = { ...host, key: door.enter(host) };
  const brother = { key: null, device: 'tablet', ip: host.ip };
  door.block({ ...brother, key: door.enter(brother) }, 'Brother', owner);
  assert.equal(door.check({ key: null, device: 'phone', ip: host.ip }), 'in');
  assert.equal(door.check(owner), 'in');
  assert.equal(door.check(brother), 'blocked');
});

test('limits count per key and start again later', () => {
  let time = 0;
  const allow = createLimit({ max: 2, seconds: 10, now: () => time });
  assert.deepEqual([allow('a'), allow('a'), allow('a'), allow('b')], [true, true, false, true]);
  assert.equal(allow.isUsedUp('a'), true);
  time = 10_000;
  assert.equal(allow('a'), true);
});

test('a visitor cannot fake their address', () => {
  const request = { headers: { 'x-forwarded-for': '9.9.9.9', 'cf-connecting-ip': '8.8.8.8' }, socket: { remoteAddress: '1.2.3.4' } };
  assert.equal(addressOf(request), '1.2.3.4');
  process.env.RENDER = 'true';
  assert.equal(addressOf(request), '8.8.8.8');
  delete process.env.RENDER;
});

// ---- The whole server, with real connections ----

let app;
let port;
const open = [];

test.beforeEach(async () => {
  app = createApp({ hostAwayMs: 150 });
  app.server.listen(0);
  await once(app.server, 'listening');
  port = app.server.address().port;
});

test.afterEach(() => {
  open.splice(0).forEach((client) => client.socket.terminate());
  app.server.close();
});

async function connect(name, extra = {}, options = {}) {
  const socket = new WebSocket(`ws://localhost:${port}/ws`, options);
  const client = { socket, all: [], waiting: [] };
  socket.on('message', (raw) => {
    const message = JSON.parse(raw);
    client.all.push(message);
    client.waiting = client.waiting.filter((wait) => !wait(message));
  });
  client.send = (message) => socket.send(JSON.stringify(message));
  client.join = (more = {}) => client.send({ type: 'join', code: CODE, name, device: `${name}-device`, ...extra, ...more });
  /** The next message of this type that arrives from now on. */
  client.next = (type, check = () => true) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} never got "${type}"`)), 2000);
    client.waiting.push((message) => {
      if (message.type !== type || !check(message)) return false;
      clearTimeout(timer);
      resolve(message);
      return true;
    });
  });
  client.last = (type) => client.all.findLast((message) => message.type === type);
  open.push(client);
  await once(socket, 'open');
  return client;
}

async function enter(name, extra) {
  const client = await connect(name, extra);
  const welcome = client.next('welcome');
  client.join();
  Object.assign(client, await welcome.then(({ you, key }) => ({ id: you, key })));
  await pause(20);
  return client;
}

test('a private room lets people in one code at a time', async () => {
  const rafi = await enter('Rafi', { isPrivate: true });
  const { pass } = rafi.last('host');
  const maya = await connect('Maya');
  let answer = maya.next('needs-pass');
  maya.join();
  await answer;
  const welcome = maya.next('welcome');
  const newPass = rafi.next('host');
  maya.join({ pass });
  await welcome;
  assert.notEqual((await newPass).pass, pass);

  const tom = await connect('Tom');
  answer = tom.next('needs-pass');
  tom.join({ pass }); // Maya's code again
  assert.match((await answer).reason, /already used/);
});

test('guessing codes is cut off, even with the right one afterwards', async () => {
  const rafi = await enter('Rafi', { isPrivate: true });
  const { pass } = rafi.last('host');
  const bot = await connect('Bot');
  for (let i = 0; i < 5; i += 1) {
    const answer = bot.next('needs-pass');
    bot.join({ pass: pass === '123456' ? '654321' : '123456' });
    await answer;
  }
  const answer = bot.next('needs-pass');
  bot.join({ pass });
  assert.match((await answer).reason, /Too many/);
});

test('nobody but the host sees the code, and no key or address ever leaves the server', async () => {
  const rafi = await enter('Rafi');
  const maya = await enter('Maya');
  rafi.send({ type: 'privacy', isPrivate: true });
  await rafi.next('host', (message) => message.isPrivate);
  await pause(600);
  const { pass } = rafi.last('host');
  const seenByMaya = JSON.stringify(maya.all);
  assert.equal(maya.last('people').isPrivate, true);
  for (const secret of [pass, rafi.key, 'Rafi-device', '127.0.0.1']) assert.equal(seenByMaya.includes(secret), false, secret);
});

test('only the host can remove, unblock or change privacy', async () => {
  const rafi = await enter('Rafi');
  const maya = await enter('Maya');
  maya.send({ type: 'remove', id: rafi.id });
  maya.send({ type: 'privacy', isPrivate: true });
  maya.send({ type: 'remove', id: rafi.id, isHost: true, key: rafi.id });
  await pause(50);
  assert.equal(rafi.socket.readyState, WebSocket.OPEN);
  assert.equal(app.rooms.get(CODE).door.isPrivate, false);
});

test('a removed person is out at once and cannot come back', async () => {
  const rafi = await enter('Rafi');
  const troll = await enter('Troll');
  const refused = troll.next('refused');
  rafi.send({ type: 'remove', id: troll.id });
  // Whatever they still manage to send must change nothing, and must not crash the server.
  for (const message of [{ type: 'chat', text: 'still here' }, { type: 'voice', state: 'on' }, { type: 'share', on: true }, { type: 'status' }]) troll.send(message);
  assert.match((await refused).reason, /removed you/);
  await pause(600);
  assert.deepEqual(rafi.last('people').people.map((person) => person.name), ['Rafi']);
  assert.equal(rafi.all.some((message) => message.entry?.text === 'still here'), false);
  assert.equal(rafi.all.filter((message) => message.entry?.action === 'removed').length, 1);

  for (const disguise of [{ key: troll.key }, { name: 'Friendly', key: null }]) {
    const again = await connect('Troll', disguise);
    const answer = again.next('refused');
    again.join();
    assert.match((await answer).reason, /blocked/);
  }

  const { blocked } = rafi.last('host');
  assert.equal(blocked[0].name, 'Troll');
  rafi.send({ type: 'unblock', id: blocked[0].id });
  await rafi.next('host', (message) => message.blocked.length === 0);
  await enter('Troll');
});

test('the host stays host after a refresh', async () => {
  const rafi = await enter('Rafi');
  await enter('Maya');
  rafi.socket.close();
  await pause(50);
  const back = await enter('Rafi', { key: rafi.key });
  await pause(700);
  assert.ok(back.last('host'));
  assert.equal(back.last('people').people.find((person) => person.isHost).name, 'Rafi');
});

test('when the host stays away, the person who has been there longest takes over', async () => {
  const rafi = await enter('Rafi');
  const maya = await enter('Maya');
  await enter('Tom');
  const promoted = maya.next('host');
  rafi.socket.close();
  await promoted;
  const back = await enter('Rafi', { key: rafi.key });
  await pause(50);
  assert.equal(back.last('host'), undefined);
});

test('a private room stays private after the server forgets it', async () => {
  const first = await enter('Maya', { isPrivate: true, key: 'from-before' });
  assert.equal(first.last('host').isPrivate, true);
});

test('chat floods are stopped', async () => {
  const rafi = await enter('Rafi');
  const bot = await enter('Bot');
  for (let i = 0; i < 50; i += 1) bot.send({ type: 'chat', text: `spam ${i}` });
  await bot.next('chat-limit');
  await pause(50);
  assert.equal(rafi.all.filter((message) => message.entry?.kind === 'chat').length, 8);
});

test('one address cannot open endless connections or rooms', async () => {
  const letters = 'ABCDEFGHJKMNPQRSTUVWXYZ';
  let refusedRooms = 0;
  for (let i = 0; i < 18; i += 1) {
    const bot = await connect(`Bot${i}`, { code: `ZZZZZ${letters[i]}` });
    const answer = Promise.any([bot.next('welcome'), bot.next('refused')]);
    bot.join();
    if ((await answer).type === 'refused') refusedRooms += 1;
  }
  assert.equal(refusedRooms, 3);
  let refused = 0;
  for (let i = 0; i < 50; i += 1) {
    const bot = await connect('Bot');
    await pause(1);
    if (bot.last('refused') || bot.socket.readyState !== WebSocket.OPEN) refused += 1;
  }
  assert.ok(refused >= 5, `${refused} were refused`);
});

test('other websites cannot connect through a visitor\'s browser', async () => {
  const stranger = await connect('X', {}, { origin: 'https://evil.example' });
  await pause(30);
  assert.ok(stranger.last('refused'));
  const own = await connect('Y', {}, { origin: `http://localhost:${port}` });
  await pause(30);
  assert.equal(own.last('refused'), undefined);
});
