import { positionAt } from '../shared/sync.js';

export const MAX_PEOPLE = 20;
export const MAX_VOICES = 8; // everyone sends their voice to everyone else, so it adds up fast
const LOG_LIMIT = 100;
const TINTS = 8;
const LONGEST_VIDEO = 24 * 60 * 60;

/**
 * One room: who is in it, what is playing, and the chat.
 *
 * The room owns the clock. Browsers send what a person wants ("pause", "jump to 90")
 * and the room decides the resulting position. If two people press something at the
 * same moment, whichever message arrives last wins, and everyone sees the same result.
 */
export class Room {
  constructor(code, now = Date.now) {
    this.code = code;
    this.now = now;
    this.people = new Map();
    this.log = [];
    this.nextLogId = 1;
    this.playback = { source: null, playing: false, position: 0, updatedAt: now() };
    this.sharerId = null; // who is showing their own tab instead of a YouTube video
  }

  join(id, name) {
    if (this.people.size >= MAX_PEOPLE) return null;
    const taken = new Set([...this.people.values()].map((person) => person.tint));
    let tint = 0;
    while (taken.has(tint) && tint < TINTS - 1) tint += 1;
    const person = { id, name: cleanText(name, 24) || 'Guest', tint, drift: null, state: 'idle', voice: 'off' };
    this.people.set(id, person);
    this.record(person, { kind: 'event', action: 'joined' });
    return person;
  }

  leave(id) {
    const person = this.people.get(id);
    if (!person) return;
    this.people.delete(id);
    if (this.sharerId === id) this.sharerId = null;
    this.record(person, { kind: 'event', action: 'left' });
    // Nobody is watching, so hold the video where it is.
    if (this.people.size === 0) this.setPlayback({ playing: false });
  }

  /** Take someone out without the usual "left" line, because the chat already says why. */
  leaveQuietly(id) {
    this.leave(id);
    this.log.pop();
  }

  /** Add a line to the chat about something that happened to this person. */
  note(id, action) {
    this.record(this.people.get(id), { kind: 'event', action });
  }

  /** `source` is { kind, id, site, title }: which player to use, and what to play in it. */
  load(id, source, start = 0) {
    // Load paused, so slower connections are ready before anyone presses play.
    this.setPlayback({ source, position: clampPosition(start), playing: false });
    this.record(this.people.get(id), { kind: 'event', action: 'loaded', site: source.site, title: source.title });
  }

  /** Some websites only let us show their player. There is nothing to play or pause for everyone. */
  get canControl() {
    return Boolean(this.playback.source) && this.playback.source.kind !== 'embed' && !this.sharerId;
  }

  play(id) {
    if (!this.canControl || this.playback.playing) return false;
    this.setPlayback({ playing: true });
    this.record(this.people.get(id), { kind: 'event', action: 'played', position: this.playback.position });
    return true;
  }

  /** `action` is 'paused' when a person did it, 'ended' when the video ran out. */
  pause(id, action = 'paused') {
    if (!this.playback.playing) return false;
    this.setPlayback({ playing: false });
    this.record(this.people.get(id), { kind: 'event', action, position: this.playback.position });
    return true;
  }

  seek(id, position) {
    if (!this.canControl || !Number.isFinite(position)) return false;
    this.setPlayback({ position: clampPosition(position) });
    this.record(this.people.get(id), { kind: 'event', action: 'jumped', position: this.playback.position });
    return true;
  }

  chat(id, text) {
    const message = cleanText(text, 500);
    if (!message) return false;
    this.record(this.people.get(id), { kind: 'chat', text: message });
    return true;
  }

  report(id, { drift, state }) {
    const person = this.people.get(id);
    person.drift = Number.isFinite(drift) ? Math.round(drift * 100) / 100 : null;
    person.state = ['idle', 'loading', 'paused', 'playing', 'blocked', 'failed', 'live', 'own'].includes(state) ? state : 'idle';
  }

  /** `state` is 'on', 'muted' or 'off'. Returns false when voice is full. */
  setVoice(id, state) {
    const person = this.people.get(id);
    if (!['on', 'muted', 'off'].includes(state) || state === person.voice) return true;
    if (person.voice === 'off') {
      const talking = this.listPeople().filter((other) => other.voice !== 'off').length;
      if (talking >= MAX_VOICES) return false;
      this.record(person, { kind: 'event', action: 'voice-joined' });
    }
    if (state === 'off') this.record(person, { kind: 'event', action: 'voice-left' });
    person.voice = state;
    return true;
  }

  /** One person shares at a time. The YouTube video waits where it is. */
  startShare(id) {
    if (this.sharerId) return this.sharerId === id;
    this.sharerId = id;
    this.setPlayback({ playing: false });
    this.record(this.people.get(id), { kind: 'event', action: 'share-started' });
    return true;
  }

  stopShare(id) {
    if (this.sharerId !== id) return false;
    this.sharerId = null;
    this.record(this.people.get(id), { kind: 'event', action: 'share-stopped' });
    return true;
  }

  /** Every change starts by working out where the video is right now. */
  setPlayback(change) {
    const now = this.now();
    this.playback = {
      ...this.playback,
      position: positionAt(this.playback, now),
      ...change,
      updatedAt: now,
    };
  }

  record(person, entry) {
    this.log.push({ id: this.nextLogId++, name: person.name, tint: person.tint, personId: person.id, ...entry });
    if (this.log.length > LOG_LIMIT) this.log.shift();
  }

  get lastEntry() {
    return this.log.at(-1);
  }

  listPeople() {
    return [...this.people.values()].map((person) => ({ ...person, isSharing: person.id === this.sharerId }));
  }
}

function clampPosition(seconds) {
  return Math.min(Math.max(0, seconds), LONGEST_VIDEO);
}

function cleanText(value, maxLength) {
  if (typeof value !== 'string') return '';
  // Array.from counts characters rather than UTF-16 halves, so emoji are not cut in two.
  return Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, maxLength).join('');
}
