import { parseVideoLink, positionAt } from '../shared/sync.js';

export const MAX_PEOPLE = 20;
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
    this.playback = { videoId: null, playing: false, position: 0, updatedAt: now() };
  }

  join(id, name) {
    if (this.people.size >= MAX_PEOPLE) return null;
    const taken = new Set([...this.people.values()].map((person) => person.tint));
    let tint = 0;
    while (taken.has(tint) && tint < TINTS - 1) tint += 1;
    const person = { id, name: cleanText(name, 24) || 'Guest', tint, drift: null, state: 'idle' };
    this.people.set(id, person);
    this.record(person, { kind: 'event', action: 'joined' });
    return person;
  }

  leave(id) {
    const person = this.people.get(id);
    if (!person) return;
    this.people.delete(id);
    this.record(person, { kind: 'event', action: 'left' });
    // Nobody is watching, so hold the video where it is.
    if (this.people.size === 0) this.setPlayback({ playing: false });
  }

  load(id, link) {
    const video = parseVideoLink(link);
    if (!video) return false;
    // Load paused, so slower connections are ready before anyone presses play.
    this.setPlayback({ videoId: video.videoId, position: clampPosition(video.start), playing: false });
    this.record(this.people.get(id), { kind: 'event', action: 'loaded' });
    return true;
  }

  play(id) {
    if (!this.playback.videoId || this.playback.playing) return false;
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
    if (!this.playback.videoId || !Number.isFinite(position)) return false;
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
    person.state = ['idle', 'loading', 'paused', 'playing', 'blocked', 'failed'].includes(state) ? state : 'idle';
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
    return [...this.people.values()];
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
