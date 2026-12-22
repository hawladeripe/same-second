import { NUDGE_FROM, planCorrection, positionAt, SEEK_FROM } from '/shared/sync.js';
import { EmbedPlayer } from './players/embed.js';
import { FilePlayer } from './players/file.js';
import { VimeoPlayer } from './players/vimeo.js';
import { YouTubePlayer } from './players/youtube.js';

const PLAYERS = { youtube: YouTubePlayer, vimeo: VimeoPlayer, file: FilePlayer, embed: EmbedPlayer };

const QUIET_MS = 800; // ignore player events this soon after we gave it a command
const HOLD_MS = 1500; // how long to wait for the server to confirm what someone pressed
const SEEK_EVERY_MS = 4000; // slow connections need time to buffer between jumps
const GIVE_UP_MS = 6000; // still not playing after this long: ask the person to tap
const JUMP_FROM = 0.8; // for players that can't change speed, jumping is all we can do

/**
 * Keeps one video player in step with the room.
 *
 * Two things happen here, and keeping them apart is the hard part of the project:
 *
 *  1. follow() runs twice a second and makes the player match the room.
 *  2. onState() notices when the person clicked the video itself, and tells the room.
 *
 * Players report "paused" the same way whether a person or our own code paused them. If we
 * passed every event on, two browsers would keep reacting to each other forever. So an
 * event only counts as a person's choice when it disagrees with the room, and when we did
 * not cause it a moment ago.
 *
 * Each website has its own player in /players. They all offer the same things:
 *   state()        'ready' (not started yet), 'playing', 'paused', 'buffering' or 'ended'
 *   time(), duration(), play(), pause(), seek(seconds), speed(rate), volume(percent)
 *   load(id, start)   optional: switch to another video without starting over
 *   destroy()
 * and they call onReady, onState, onBlocked and onError.
 */
export class SyncedPlayer {
  constructor({ screen, serverNow, send, onProblem }) {
    this.screen = screen; // the element the player goes in
    this.serverNow = serverNow;
    this.send = send;
    this.onProblem = onProblem;

    this.room = { source: null, playing: false, position: 0, updatedAt: 0 };
    this.player = null;
    this.reset();
    this.ready = false;
    this.holdUntil = 0;
  }

  /** Forget everything about the previous video. */
  reset() {
    this.blocked = false;
    this.failed = false;
    this.rate = 1;
    this.steady = null; // last state that was not "buffering"
    this.quietUntil = 0;
    this.lastSeekAt = 0;
    this.waitingSince = 0;
  }

  // ---- What the rest of the page uses ----

  /** The server says the room changed. */
  apply(playback) {
    const isNewVideo = playback.source?.id !== this.room.source?.id;
    this.room = playback;
    this.holdUntil = 0;
    if (!playback.source) return;
    if (isNewVideo) this.open(playback.source);
    this.follow();
  }

  /** Some websites only let us show their player, not control it. */
  get canSync() {
    return this.room.source?.kind !== 'embed';
  }

  /** The person pressed our play/pause button. Act at once, then tell the room. */
  toggle() {
    if (!this.ready || this.failed || !this.canSync) return;
    this.holdUntil = Date.now() + HOLD_MS;
    if (this.room.playing) {
      this.command('pause');
      this.send({ type: 'pause' });
      return;
    }
    const duration = this.duration();
    if (duration && this.target() >= duration - 1) {
      this.jump(0);
      this.send({ type: 'seek', position: 0 });
    }
    // Calling this inside the click also satisfies browsers that block autoplay.
    this.command('play');
    this.send({ type: 'play' });
  }

  seekTo(position) {
    this.send({ type: 'seek', position });
  }

  /** Where the room is, never past the end of the video. */
  target() {
    const position = positionAt(this.room, this.serverNow());
    const duration = this.duration();
    return duration ? Math.min(position, duration) : position;
  }

  duration() {
    return this.ready ? this.player.duration() : 0;
  }

  /** What the other people in the room see about this player. */
  status() {
    if (!this.room.source) return { state: 'idle', drift: null };
    if (this.failed) return { state: 'failed', drift: null };
    if (!this.canSync) return { state: 'own', drift: null };
    if (this.blocked) return { state: 'blocked', drift: null };
    if (!this.ready) return { state: 'loading', drift: null };

    const state = this.player.state();
    if (this.room.playing) {
      if (state === 'playing') return { state, drift: this.drift() };
      return { state: state === 'ended' ? 'paused' : 'loading', drift: null };
    }
    if (state === 'buffering' || state === 'playing') return { state: 'loading', drift: null };
    return { state: 'paused', drift: this.drift() };
  }

  setVolume(volume) {
    this.volume = volume;
    if (this.ready) this.player.volume(volume);
  }

  /** Stop for good. */
  close() {
    this.ready = false;
    this.player?.destroy();
    this.player = null;
    this.mount?.remove(); // some players leave their empty place behind
  }

  // ---- 1. Make the player match the room ----

  follow() {
    if (!this.ready || this.failed || !this.canSync || Date.now() < this.holdUntil) return;
    if (this.room.playing) this.followPlaying();
    else this.followPaused();
  }

  followPlaying() {
    const state = this.player.state();

    if (state === 'ended') {
      if (this.target() < this.duration() - 1) {
        this.jump(this.target());
        this.command('play');
      }
      return;
    }
    if (state !== 'playing') {
      if (this.blocked) return; // waiting for the person to tap the video
      this.waitingSince ||= Date.now();
      if (state !== 'buffering') {
        this.command('play');
        if (!document.hidden && Date.now() - this.waitingSince > GIVE_UP_MS) this.setBlocked(true);
      }
      return;
    }

    this.waitingSince = 0;
    const plan = planCorrection(this.drift(), this.rate !== 1);
    if (this.player.canChangeSpeed) this.setRate(plan.rate);
    else plan.seek = Math.abs(this.drift()) > JUMP_FROM;
    if (plan.seek && Date.now() - this.lastSeekAt > SEEK_EVERY_MS) this.jump(this.target());
  }

  followPaused() {
    const state = this.player.state();
    this.waitingSince = 0;
    this.setBlocked(false);
    this.setRate(1);

    if (state === 'playing' || state === 'buffering') this.command('pause');
    else if (Math.abs(this.drift()) > NUDGE_FROM) this.jump(this.target());
  }

  drift() {
    return this.player.time() - this.target();
  }

  // ---- 2. Notice when the person clicks the video itself ----

  onState(state) {
    const before = this.steady;
    if (state !== 'buffering' && state !== 'ready') this.steady = state;
    if (state === 'playing') this.setBlocked(false);
    if (state === before || !this.ready) return;

    if (state === 'ended') {
      // Only when the room is at the end too. Otherwise someone just restarted the video,
      // and this event is left over from before.
      const roomAtEnd = this.target() >= this.duration() - SEEK_FROM;
      if (this.room.playing && roomAtEnd) this.send({ type: 'ended' });
      return;
    }
    if (Date.now() < this.quietUntil) return;

    if (state === 'playing' && !this.room.playing) {
      this.holdUntil = Date.now() + HOLD_MS;
      this.send({ type: 'play' });
    }

    if (state === 'paused' && before === 'playing' && this.room.playing) {
      this.holdUntil = Date.now() + HOLD_MS;
      // Phones pause the video when you switch apps or lock the screen. That should not
      // pause it for everyone, so check a moment later whether the page is still visible.
      const { player } = this;
      setTimeout(() => {
        const stillPaused = this.player === player && player.state() === 'paused';
        if (stillPaused && !document.hidden && this.room.playing) this.send({ type: 'pause' });
        else this.holdUntil = 0;
      }, 250);
    }
  }

  // ---- Talking to the player ----

  open({ kind, id }) {
    this.reset();
    this.onProblem(null);
    if (this.player?.load && this.kind === kind && this.ready) {
      this.quiet();
      this.player.load(id, this.target());
      return;
    }

    this.close();
    this.kind = kind;
    const mount = document.createElement('div');
    this.mount = mount;
    this.screen.prepend(mount);
    const start = this.target();
    // A player we have already replaced may still report things. Don't listen to those.
    const ifCurrent = (action) => (...values) => {
      if (this.player === player) action(...values);
    };
    const player = new PLAYERS[kind]({
      mount,
      id,
      start,
      onReady: () => queueMicrotask(ifCurrent(() => {
        this.ready = true;
        if (this.volume !== undefined) player.volume(this.volume);
        // Someone may have picked another video while this one was still loading.
        if (this.room.source.id !== id) this.open(this.room.source);
        this.follow();
      })),
      onState: ifCurrent((state) => this.onState(state)),
      onBlocked: ifCurrent(() => this.setBlocked(true)),
      onError: ifCurrent((text) => {
        this.failed = true;
        this.onProblem(text);
      }),
    });
    this.player = player;
  }

  jump(position) {
    this.lastSeekAt = Date.now();
    this.command('seek', position);
  }

  setRate(rate) {
    if (rate === this.rate) return;
    this.rate = rate;
    this.player.speed(rate);
  }

  setBlocked(blocked) {
    if (blocked === this.blocked) return;
    this.blocked = blocked;
    this.onProblem(blocked ? 'Your browser is waiting for you. Click the video once to start it.' : null);
  }

  command(name, ...values) {
    this.quiet();
    this.player[name](...values);
  }

  quiet() {
    this.quietUntil = Date.now() + QUIET_MS;
  }
}
