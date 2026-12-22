import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { matchLink } from '../shared/links.js';
import { normalizeCode } from '../shared/sync.js';
import { createAdmin } from './admin.js';
import { findArchiveVideo } from './archive.js';
import { Door } from './door.js';
import { createIceSource } from './ice.js';
import { addressOf, createLimit } from './limits.js';
import { MAX_PEOPLE, MAX_VOICES, Room } from './room.js';
import { createFileStore, Sites } from './sites.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_NAME = 'Same Second';
const MAX_ROOMS = 500;
const MAX_CONNECTIONS = 1000;
const MAX_CONNECTIONS_PER_ADDRESS = 60; // at the same time
const MAX_MESSAGES_PER_SECOND = 100; // setting up a call sends a burst of small messages

const CONTENT_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://www.youtube.com https://player.vimeo.com",
  // Admins add websites while people are watching, so this can't list them one by one. What
  // people can load is limited by the server instead: it only accepts links to listed sites.
  'frame-src https:',
  "media-src 'self' https: blob:",
  "connect-src 'self' ws: wss:",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ');

/** Build the HTTP + WebSocket server. Tests call this too, on a random port. */
export function createApp({
  siteName = DEFAULT_NAME,
  getIceServers = createIceSource(),
  sites = new Sites(createFileStore(path.join(ROOT, 'data', 'sites.json'))),
  adminPassword,
  findArchive = findArchiveVideo,
  emptyRoomMs = 5 * 60_000,
  hostAwayMs = 2 * 60_000,
  heartbeatMs = 30_000,
} = {}) {
  const page = (file) => {
    const html = readFileSync(path.join(ROOT, 'public', file), 'utf8')
      .replaceAll(DEFAULT_NAME, () => escapeHtml(siteName));
    return (req, res) => res.type('html').send(html);
  };

  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': CONTENT_POLICY,
      'X-Content-Type-Options': 'nosniff',
      // YouTube refuses to play (error 153) if the page hides where it is embedded.
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    });
    next();
  });
  app.get(['/', '/index.html', '/r/:code'], page('index.html'));
  app.get(['/admin', '/admin.html'], page('admin.html'));
  app.use(express.static(path.join(ROOT, 'public')));
  app.use('/shared', express.static(path.join(ROOT, 'shared')));
  app.get('/health', (req, res) => res.send('ok'));
  app.use('/api/admin', createAdmin({
    password: adminPassword,
    sites,
    onChange: () => rooms.forEach((entry) => broadcast(entry, sitesMessage())),
  }));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
  // code -> { room, door, sockets (person id -> socket), visitors (person id -> visitor), timers }
  const rooms = new Map();

  // Phone networks put many people behind one address, so these are generous on purpose.
  const limits = {
    connections: createLimit({ max: 60, seconds: 60 }), // per address
    newRooms: createLimit({ max: 15, seconds: 600 }), // per address
    wrongPasses: createLimit({ max: 5, seconds: 600 }), // per address and room
    roomWrongPasses: createLimit({ max: 30, seconds: 600 }), // per room, whoever is guessing
    chat: createLimit({ max: 8, seconds: 10 }), // per person
    actions: createLimit({ max: 40, seconds: 10 }), // per person: play, jump, share and so on
  };

  function openRoom(code, isPrivate, ip) {
    let entry = rooms.get(code);
    if (!entry) {
      if (rooms.size >= MAX_ROOMS || !limits.newRooms(ip)) return null;
      entry = { room: new Room(code), door: new Door({ isPrivate }), sockets: new Map(), visitors: new Map() };
      rooms.set(code, entry);
    }
    return entry;
  }

  function closeRoomSoon(entry) {
    // Wait a while, so a refresh or a dropped connection does not lose the room.
    clearTimeout(entry.closeTimer);
    entry.closeTimer = setTimeout(() => rooms.delete(entry.room.code), emptyRoomMs);
    entry.closeTimer.unref();
  }

  wss.on('connection', (socket, request) => {
    const ip = addressOf(request);
    socket.address = ip;
    const fromHere = [...wss.clients].filter((other) => other.address === ip).length;
    const isTooMany = wss.clients.size > MAX_CONNECTIONS || fromHere > MAX_CONNECTIONS_PER_ADDRESS;
    if (isTooMany || !limits.connections(ip) || !isOurPage(request)) {
      refuse(socket, 'Too many connections from your network. Wait a minute, then refresh the page.');
      return;
    }
    // Bots like to open connections and leave them hanging.
    let joinTimer = setTimeout(() => socket.terminate(), 15_000);

    const id = randomUUID();
    let entry = null;
    let windowStart = 0;
    let messagesInWindow = 0;

    socket.isAlive = true;
    socket.on('pong', () => { socket.isAlive = true; });
    socket.on('error', () => socket.terminate());

    socket.on('message', (raw) => {
      const now = Date.now();
      if (now - windowStart >= 1000) {
        windowStart = now;
        messagesInWindow = 0;
      }
      messagesInWindow += 1;
      if (messagesInWindow > MAX_MESSAGES_PER_SECOND) return;

      const message = parseMessage(raw);
      if (!message) return;

      // Used by the browser to measure how far its clock is from ours.
      if (message.type === 'ping') {
        send(socket, { type: 'pong', sentAt: message.sentAt, serverTime: now });
        return;
      }

      if (message.type === 'join') {
        if (entry) return;
        clearTimeout(joinTimer);
        entry = joinRoom(socket, id, ip, message);
        // Not in yet means they need a code. Give them time to ask for one.
        if (!entry) joinTimer = setTimeout(() => socket.terminate(), 15 * 60_000);
        return;
      }

      if (!entry?.visitors.has(id)) return; // not in yet, or just removed
      try {
        handle(entry, id, socket, message);
      } catch (error) {
        console.error('Ignored a message that went wrong:', error); // one bad message must not stop the server
      }
    });

    socket.on('close', () => {
      clearTimeout(joinTimer);
      const visitor = entry?.visitors.get(id);
      if (!visitor) return;
      entry.sockets.delete(id);
      entry.visitors.delete(id);
      entry.room.leave(id);
      if (entry.door.isHost(visitor)) waitForHost(entry);
      broadcast(entry, { type: 'log', entry: entry.room.lastEntry });
      broadcastPeople(entry);
      if (entry.sockets.size === 0) closeRoomSoon(entry);
    });
  });

  function joinRoom(socket, id, ip, message) {
    const code = normalizeCode(message.code);
    if (!code) return refuse(socket, 'That room code isn’t valid.');

    // An app restart forgets every room. The first person back says whether theirs was private.
    const entry = openRoom(code, message.isPrivate === true, ip);
    if (!entry) return refuse(socket, 'The server is busy. Try again in a few minutes.');

    const { room, door } = entry;
    if (room.people.size >= MAX_PEOPLE) return refuse(socket, `This room already has ${MAX_PEOPLE} people in it.`);
    const visitor = { key: asText(message.key), device: asText(message.device), ip };
    if (!letIn(entry, socket, visitor, message.pass)) return null;
    room.join(id, message.name);

    clearTimeout(entry.closeTimer);
    visitor.key = door.enter(visitor);
    entry.sockets.set(id, socket);
    entry.visitors.set(id, visitor);
    send(socket, {
      type: 'welcome',
      you: id,
      key: visitor.key,
      playback: room.playback,
      sites: sitesMessage().sites,
      log: room.log,
      serverTime: Date.now(),
    });
    broadcast(entry, { type: 'log', entry: room.lastEntry }, id);
    getIceServers().then((iceServers) => send(socket, { type: 'ice', iceServers }));
    if (door.isHost(visitor)) {
      clearTimeout(entry.hostTimer);
      entry.hostTimer = null;
    } else if (!hostId(entry) && !entry.hostTimer) {
      waitForHost(entry);
    }
    tellHost(entry); // a code may have been used up
    broadcastPeople(entry);
    return entry;
  }

  /** Ask the door. If the answer is no, tell the visitor why. */
  function letIn({ room, door }, socket, visitor, pass) {
    const guesser = `${room.code} ${visitor.ip}`;
    if (pass && (limits.wrongPasses.isUsedUp(guesser) || limits.roomWrongPasses.isUsedUp(room.code))) {
      send(socket, { type: 'needs-pass', reason: 'Too many wrong codes. Wait 10 minutes, then ask for a new one.' });
      return false;
    }
    const answer = door.check(visitor, pass);
    if (answer === 'in') return true;
    if (answer === 'blocked') {
      refuse(socket, 'The host has blocked you from this room.');
      return false;
    }
    if (answer === 'wrong-pass') {
      limits.wrongPasses(guesser);
      limits.roomWrongPasses(room.code);
    }
    send(socket, {
      type: 'needs-pass',
      reason: answer === 'wrong-pass' ? 'That code is wrong or was already used. Ask the host for the current one.' : null,
    });
    return false;
  }

  /** What people can choose from. The page needs the details to recognise links as you paste. */
  function sitesMessage() {
    return { type: 'sites', sites: sites.all() };
  }

  /** Someone pasted a link. Work out what it is, and put it on everyone's screen. */
  async function loadLink(entry, id, socket, link) {
    const { room } = entry;
    const problem = (reason) => send(socket, { type: 'problem', reason });
    if (room.sharerId) return problem('Someone is sharing a tab. Load a video after they stop.');
    const match = matchLink(link, sites.all());
    if (!match) return problem('That link isn’t a video from one of the listed websites.');

    const source = { kind: match.kind, id: match.id, site: match.site.name, title: null };
    if (match.kind === 'archive') {
      try {
        const video = await findArchive(match.id);
        if (!video) return problem('There is no video on that Internet Archive page that browsers can play.');
        Object.assign(source, { kind: 'file', id: video.url, title: video.title?.slice(0, 120) ?? null });
      } catch {
        return problem('The Internet Archive didn’t answer. Try again in a minute.');
      }
      // That took a moment. They may have left, or someone may have started sharing.
      if (!entry.visitors.has(id) || room.sharerId) return undefined;
    }
    room.load(id, source, match.start);
    broadcast(entry, { type: 'playback', playback: room.playback });
    broadcast(entry, { type: 'log', entry: room.lastEntry });
    return undefined;
  }

  // ---- The host ----

  function hostId({ visitors, door }) {
    return [...visitors].find(([, visitor]) => door.isHost(visitor))?.[0] ?? null;
  }

  function tellHost(entry) {
    const id = hostId(entry);
    if (id) send(entry.sockets.get(id), { type: 'host', ...entry.door.forHost() });
  }

  /** The host is gone. They may just be refreshing the page, so wait before passing it on. */
  function waitForHost(entry) {
    clearTimeout(entry.hostTimer);
    entry.hostTimer = setTimeout(() => {
      entry.hostTimer = null;
      const [nextId] = entry.visitors.keys(); // whoever has been here longest
      if (hostId(entry) || !nextId) return;
      entry.door.hostKey = entry.visitors.get(nextId).key;
      entry.room.note(nextId, 'became-host');
      broadcast(entry, { type: 'log', entry: entry.room.lastEntry });
      broadcastPeople(entry);
      tellHost(entry);
    }, hostAwayMs);
    entry.hostTimer.unref();
  }

  /** Only the host gets here. Nothing in the message itself is taken as proof of that. */
  function handleHost(entry, id, message) {
    const { room, door, sockets, visitors } = entry;
    switch (message.type) {
      case 'remove': {
        const target = message.id;
        if (target === id || !visitors.has(target)) return;
        door.block(visitors.get(target), room.people.get(target).name, visitors.get(id));
        room.note(target, 'removed');
        broadcast(entry, { type: 'log', entry: room.lastEntry });
        room.leaveQuietly(target);
        const socket = sockets.get(target);
        sockets.delete(target); // from now on they receive nothing
        visitors.delete(target); // and nothing they send counts
        refuse(socket, 'The host removed you from this room.');
        break;
      }
      case 'unblock':
        door.unblock(message.id);
        break;
      case 'privacy':
        door.setPrivate(message.isPrivate === true);
        room.note(id, door.isPrivate ? 'made-private' : 'made-open');
        broadcast(entry, { type: 'log', entry: room.lastEntry });
        break;
    }
    tellHost(entry);
    broadcastPeople(entry);
  }

  function handle(entry, id, socket, message) {
    const { room } = entry;
    const lastLogId = room.lastEntry?.id;
    if (['remove', 'unblock', 'privacy'].includes(message.type)) {
      if (entry.door.isHost(entry.visitors.get(id))) handleHost(entry, id, message);
      return;
    }
    if (['load', 'play', 'pause', 'seek', 'voice', 'share'].includes(message.type) && !limits.actions(id)) {
      return resend();
    }
    switch (message.type) {
      case 'load':
        loadLink(entry, id, socket, message.link).catch((error) => console.error('Loading a link failed:', error));
        return;
      case 'play':
        if (!room.play(id)) return resend();
        break;
      case 'pause':
        if (!room.pause(id)) return resend();
        break;
      case 'ended':
        // Every player reports this, but only the first report changes anything.
        if (!room.pause(id, 'ended')) return resend();
        break;
      case 'seek':
        if (!room.seek(id, message.position)) return;
        break;
      case 'chat':
        if (!limits.chat(id)) {
          send(socket, { type: 'chat-limit', reason: 'You’re sending messages too fast. Wait a few seconds.' });
          return;
        }
        if (room.chat(id, message.text)) broadcast(entry, { type: 'log', entry: room.lastEntry });
        return;
      case 'voice':
        if (!room.setVoice(id, message.state)) {
          send(socket, { type: 'voice-full', reason: `Voice is full. It holds ${MAX_VOICES} people.` });
          return;
        }
        announce();
        return;
      case 'share':
        if (message.on ? !room.startShare(id) : !room.stopShare(id)) {
          if (message.on) send(socket, { type: 'share-taken', reason: 'Someone else is already sharing a tab.' });
          return;
        }
        broadcast(entry, { type: 'playback', playback: room.playback });
        announce();
        return;
      case 'signal':
        // Two browsers introducing themselves. We pass it on without looking inside.
        if (entry.sockets.has(message.to) && message.to !== id) {
          send(entry.sockets.get(message.to), { type: 'signal', from: id, signal: message.signal });
        }
        return;
      case 'status':
        room.report(id, message);
        broadcastPeople(entry);
        return;
      default:
        return;
    }
    broadcast(entry, { type: 'playback', playback: room.playback });
    broadcast(entry, { type: 'log', entry: room.lastEntry });

    /** Someone's voice or sharing changed: say so in the chat, and update the list. */
    function announce() {
      if (room.lastEntry.id !== lastLogId) broadcast(entry, { type: 'log', entry: room.lastEntry });
      broadcastPeople(entry);
    }

    // The room was already in that state, so nothing changed for anyone else.
    function resend() {
      send(socket, { type: 'playback', playback: room.playback });
    }
  }

  // Everyone reports once a second. Group those reports into one update per half second.
  function broadcastPeople(entry) {
    if (entry.peopleTimer) return;
    entry.peopleTimer = setTimeout(() => {
      entry.peopleTimer = null;
      const host = hostId(entry);
      const people = entry.room.listPeople().map((person) => ({ ...person, isHost: person.id === host }));
      broadcast(entry, { type: 'people', people, isPrivate: entry.door.isPrivate });
    }, 500);
    entry.peopleTimer.unref();
  }

  // A laptop that goes to sleep never says goodbye. Drop sockets that stop answering.
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!socket.isAlive) {
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      socket.ping();
    }
  }, heartbeatMs);
  heartbeat.unref();

  server.on('close', () => clearInterval(heartbeat));

  return { server, wss, rooms };
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

function parseMessage(raw) {
  try {
    const message = JSON.parse(raw);
    return message && typeof message === 'object' && typeof message.type === 'string' ? message : null;
  } catch {
    return null;
  }
}

function send(socket, message) {
  if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function broadcast(entry, message, exceptId) {
  const text = JSON.stringify(message);
  for (const [id, socket] of entry.sockets) {
    if (id !== exceptId && socket.readyState === WebSocket.OPEN) socket.send(text);
  }
}

/** Say why, then hang up. Returns null, so callers can return it as "no room". */
function refuse(socket, reason) {
  send(socket, { type: 'refused', reason });
  socket.close();
  return null;
}

/** Browsers say which page opened the connection. Turn away other websites using our server. */
function isOurPage({ headers }) {
  if (!headers.origin) return true; // not a browser, so there is no page to check
  try {
    return new URL(headers.origin).host === headers.host;
  } catch {
    return false;
  }
}

/** Visitors' own values are only ever compared, but keep them small. */
function asText(value) {
  return typeof value === 'string' && value.length <= 64 ? value : null;
}
