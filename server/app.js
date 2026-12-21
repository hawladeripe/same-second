import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { normalizeCode } from '../shared/sync.js';
import { createIceSource } from './ice.js';
import { MAX_PEOPLE, MAX_VOICES, Room } from './room.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_NAME = 'Same Second';
const MAX_ROOMS = 500;
const MAX_MESSAGES_PER_SECOND = 100; // setting up a call sends a burst of small messages

const CONTENT_POLICY = [
  "default-src 'self'",
  "script-src 'self' https://www.youtube.com",
  'frame-src https://www.youtube.com',
  "connect-src 'self' ws: wss:",
  "img-src 'self' data:",
  "object-src 'none'",
  "base-uri 'none'",
].join('; ');

/** Build the HTTP + WebSocket server. Tests call this too, on a random port. */
export function createApp({
  siteName = DEFAULT_NAME,
  getIceServers = createIceSource(),
  emptyRoomMs = 5 * 60_000,
  heartbeatMs = 30_000,
} = {}) {
  const page = readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
    .replaceAll(DEFAULT_NAME, () => escapeHtml(siteName));
  const sendPage = (req, res) => res.type('html').send(page);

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
  app.get(['/', '/index.html', '/r/:code'], sendPage);
  app.use(express.static(path.join(ROOT, 'public')));
  app.use('/shared', express.static(path.join(ROOT, 'shared')));
  app.get('/health', (req, res) => res.send('ok'));

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });
  const rooms = new Map(); // code -> { room, sockets (person id -> socket), closeTimer }

  function openRoom(code) {
    let entry = rooms.get(code);
    if (!entry) {
      if (rooms.size >= MAX_ROOMS) return null;
      entry = { room: new Room(code), sockets: new Map(), closeTimer: null };
      rooms.set(code, entry);
    }
    clearTimeout(entry.closeTimer);
    return entry;
  }

  function closeRoomSoon(entry) {
    // Wait a while, so a refresh or a dropped connection does not lose the room.
    clearTimeout(entry.closeTimer);
    entry.closeTimer = setTimeout(() => rooms.delete(entry.room.code), emptyRoomMs);
    entry.closeTimer.unref();
  }

  wss.on('connection', (socket) => {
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
        entry = joinRoom(socket, id, message);
        return;
      }

      if (entry) handle(entry, id, socket, message);
    });

    socket.on('close', () => {
      if (!entry) return;
      entry.sockets.delete(id);
      entry.room.leave(id);
      broadcast(entry, { type: 'log', entry: entry.room.lastEntry });
      broadcastPeople(entry);
      if (entry.sockets.size === 0) closeRoomSoon(entry);
    });
  });

  function joinRoom(socket, id, message) {
    const code = normalizeCode(message.code);
    if (!code) {
      send(socket, { type: 'refused', reason: 'That room code isn’t valid.' });
      return null;
    }
    const entry = openRoom(code);
    if (!entry) {
      send(socket, { type: 'refused', reason: 'The server is full. Try again later.' });
      return null;
    }
    if (!entry.room.join(id, message.name)) {
      send(socket, { type: 'refused', reason: `This room already has ${MAX_PEOPLE} people in it.` });
      return null;
    }
    broadcast(entry, { type: 'log', entry: entry.room.lastEntry });
    entry.sockets.set(id, socket);
    send(socket, {
      type: 'welcome',
      you: id,
      playback: entry.room.playback,
      log: entry.room.log,
      serverTime: Date.now(),
    });
    getIceServers().then((iceServers) => send(socket, { type: 'ice', iceServers }));
    broadcastPeople(entry);
    return entry;
  }

  function handle(entry, id, socket, message) {
    const { room } = entry;
    const lastLogId = room.lastEntry.id;
    switch (message.type) {
      case 'load':
        if (room.sharerId) {
          send(socket, { type: 'problem', reason: 'Someone is sharing a tab. Load a video after they stop.' });
          return;
        }
        if (!room.load(id, message.link)) {
          send(socket, { type: 'problem', reason: 'That doesn’t look like a YouTube link.' });
          return;
        }
        break;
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
      broadcast(entry, { type: 'people', people: entry.room.listPeople() });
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

function broadcast(entry, message) {
  const text = JSON.stringify(message);
  for (const socket of entry.sockets.values()) {
    if (socket.readyState === WebSocket.OPEN) socket.send(text);
  }
}
