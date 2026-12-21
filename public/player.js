import { NUDGE_FROM, planCorrection, positionAt, SEEK_FROM } from '/shared/sync.js';

const UNSTARTED = -1;
const ENDED = 0;
const PLAYING = 1;
const PAUSED = 2;
const BUFFERING = 3;
const CUED = 5;

const QUIET_MS = 800; // ignore player events this soon after we gave it a command
const HOLD_MS = 1500; // how long to wait for the server to confirm what someone pressed
const SEEK_EVERY_MS = 4000; // slow connections need time to buffer between jumps
const GIVE_UP_MS = 6000; // still not playing after this long: ask the person to tap

/**
 * Keeps one YouTube player in step with the room.
 *
 * Two things happen here, and keeping them apart is the hard part of the project:
 *
 *  1. follow() runs twice a second and makes the player match the room.
 *  2. onStateChange() notices when the person clicked the video itself, and tells the room.
 *
 * YouTube reports "paused" the same way whether a person or our own code paused it. If we
 * passed every event on, two browsers would keep reacting to each other forever. So an
 * event only counts as a person's choice when it disagrees with the room, and when we did
 * not cause it a moment ago.
 */
export class SyncedPlayer {
  constructor({ mountId, serverNow, send, onProblem }) {
    this.mountId = mountId;
    this.serverNow = serverNow;
    this.send = send;
    this.onProblem = onProblem;

    this.room = { videoId: null, playing: false, position: 0, updatedAt: 0 };
    this.player = null;
    this.ready = false;
    this.blocked = false;
    this.failed = false;
    this.loadedId = null;
    this.cuedAt = 0;
    this.rate = 1;
    this.steady = null; // last state that was not "buffering"
    this.quietUntil = 0;
    this.holdUntil = 0;
    this.lastSeekAt = 0;
    this.waitingSince = 0;
  }

  // ---- What the rest of the page uses ----

  /** The server says the room changed. */
  apply(playback) {
    this.room = playback;
    this.holdUntil = 0;
    if (!playback.videoId) return;
    if (!this.player) {
      this.create();
      return;
    }
    this.follow();
  }

  /** The person pressed our play/pause button. Act at once, then tell the room. */
  toggle() {
    if (!this.ready || this.failed) return;
    this.holdUntil = Date.now() + HOLD_MS;
    if (this.room.playing) {
      this.command('pauseVideo');
      this.send({ type: 'pause' });
      return;
    }
    const duration = this.duration();
    if (duration && this.target() >= duration - 1) {
      this.jump(0);
      this.send({ type: 'seek', position: 0 });
    }
    // Calling this inside the click also satisfies browsers that block autoplay.
    this.command('playVideo');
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
    return (this.ready && this.player.getDuration()) || 0;
  }

  /** What the other people in the room see about this player. */
  status() {
    if (!this.room.videoId) return { state: 'idle', drift: null };
    if (this.failed) return { state: 'failed', drift: null };
    if (this.blocked) return { state: 'blocked', drift: null };
    if (!this.ready || this.room.videoId !== this.loadedId) return { state: 'loading', drift: null };

    const state = this.player.getPlayerState();
    if (this.room.playing) {
      if (state === PLAYING) return { state: 'playing', drift: this.drift() };
      return { state: state === ENDED ? 'paused' : 'loading', drift: null };
    }
    if (state === BUFFERING || state === PLAYING) return { state: 'loading', drift: null };
    return { state: 'paused', drift: this.drift() };
  }

  setVolume(volume) {
    this.volume = volume;
    if (!this.ready) return;
    this.player.setVolume(volume);
    if (volume > 0) this.player.unMute();
    else this.player.mute();
  }

  // ---- 1. Make the player match the room ----

  follow() {
    if (!this.ready || !this.room.videoId) return;
    if (this.room.videoId !== this.loadedId) {
      this.load();
      return;
    }
    if (this.failed || Date.now() < this.holdUntil) return;
    if (this.room.playing) this.followPlaying();
    else this.followPaused();
  }

  followPlaying() {
    const state = this.player.getPlayerState();

    if (state === ENDED) {
      if (this.target() < this.duration() - 1) this.jump(this.target());
      return;
    }
    if (state !== PLAYING) {
      if (this.blocked) return; // waiting for the person to tap the video
      this.waitingSince ||= Date.now();
      if (state !== BUFFERING) {
        this.command('playVideo');
        if (!document.hidden && Date.now() - this.waitingSince > GIVE_UP_MS) this.setBlocked(true);
      }
      return;
    }

    this.waitingSince = 0;
    const plan = planCorrection(this.drift(), this.rate !== 1);
    this.setRate(plan.rate);
    if (plan.seek && Date.now() - this.lastSeekAt > SEEK_EVERY_MS) this.jump(this.target());
  }

  followPaused() {
    const state = this.player.getPlayerState();
    this.waitingSince = 0;
    this.setBlocked(false);
    this.setRate(1);

    if (state === PLAYING || state === BUFFERING) {
      this.command('pauseVideo');
      return;
    }
    if (Math.abs(this.drift()) <= NUDGE_FROM) return;
    // YouTube stays paused when you seek a paused video, but starts playing when you seek
    // one that has not started or has ended. Cue those again from the right place instead.
    if (state === PAUSED) this.jump(this.target());
    else this.cue(this.target());
  }

  drift() {
    const state = this.player.getPlayerState();
    const notStarted = state === CUED || state === UNSTARTED;
    const position = notStarted ? this.cuedAt : this.player.getCurrentTime();
    return position - this.target();
  }

  // ---- 2. Notice when the person clicks the video itself ----

  onStateChange(state) {
    const before = this.steady;
    if (state !== BUFFERING && state !== UNSTARTED) this.steady = state;
    if (state === PLAYING) this.setBlocked(false);
    if (state === before) return;

    if (state === ENDED) {
      // Only when the room is at the end too. Otherwise someone just restarted the video,
      // and this event is left over from before.
      const roomAtEnd = this.target() >= this.duration() - SEEK_FROM;
      if (this.room.playing && roomAtEnd) this.send({ type: 'ended' });
      return;
    }
    if (Date.now() < this.quietUntil) return;

    if (state === PLAYING && !this.room.playing) {
      this.holdUntil = Date.now() + HOLD_MS;
      this.send({ type: 'play' });
    }

    if (state === PAUSED && before === PLAYING && this.room.playing) {
      this.holdUntil = Date.now() + HOLD_MS;
      // Phones pause the video when you switch apps or lock the screen. That should not
      // pause it for everyone, so check a moment later whether the page is still visible.
      setTimeout(() => {
        const stillPaused = this.player.getPlayerState() === PAUSED;
        if (stillPaused && !document.hidden && this.room.playing) this.send({ type: 'pause' });
        else this.holdUntil = 0;
      }, 250);
    }
  }

  // ---- Talking to YouTube ----

  async create() {
    if (this.creating) return;
    this.creating = true;
    try {
      const YT = await loadYouTubeApi();
      this.loadedId = this.room.videoId;
      this.cuedAt = Math.floor(this.target());
      this.player = new YT.Player(this.mountId, {
        width: '100%',
        height: '100%',
        videoId: this.loadedId,
        playerVars: {
          controls: 0, // we draw our own, so every seek goes through the room
          disablekb: 1,
          playsinline: 1,
          rel: 0,
          start: this.cuedAt,
          origin: location.origin,
        },
        events: {
          onReady: () => {
            this.ready = true;
            if (this.volume !== undefined) this.setVolume(this.volume);
            this.follow();
          },
          onStateChange: (event) => this.onStateChange(event.data),
          onAutoplayBlocked: () => this.setBlocked(true),
          onError: (event) => {
            this.failed = true;
            this.onProblem(describeError(event.data));
          },
        },
      });
    } catch {
      this.creating = false;
      this.onProblem('YouTube didn’t load. Check your connection or ad blocker, then refresh the page.');
    }
  }

  load() {
    this.loadedId = this.room.videoId;
    this.failed = false;
    this.steady = null;
    this.waitingSince = 0;
    this.lastSeekAt = Date.now();
    this.setBlocked(false);
    this.onProblem(null);
    if (this.room.playing) {
      this.command('loadVideoById', { videoId: this.loadedId, startSeconds: this.target() });
      this.rate = 1;
    } else {
      this.cue(this.target());
    }
  }

  cue(position) {
    this.cuedAt = position;
    this.rate = 1; // YouTube resets the speed whenever a video is cued or loaded
    this.command('cueVideoById', { videoId: this.loadedId, startSeconds: position });
  }

  jump(position) {
    this.lastSeekAt = Date.now();
    this.command('seekTo', position, true);
  }

  setRate(rate) {
    if (rate === this.rate) return;
    this.rate = rate;
    this.player.setPlaybackRate(rate);
  }

  setBlocked(blocked) {
    if (blocked === this.blocked) return;
    this.blocked = blocked;
    this.onProblem(blocked ? 'Your browser is waiting for you. Click the video once to start it.' : null);
  }

  command(name, ...args) {
    this.quietUntil = Date.now() + QUIET_MS;
    this.player[name](...args);
  }
}

let apiPromise;

function loadYouTubeApi() {
  apiPromise ??= new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = () => resolve(window.YT);
    const script = document.createElement('script');
    script.src = 'https://www.youtube.com/iframe_api';
    script.onerror = () => {
      apiPromise = undefined;
      script.remove();
      reject(new Error('The YouTube player script did not load'));
    };
    document.head.append(script);
  });
  return apiPromise;
}

function describeError(code) {
  if (code === 101 || code === 150) return 'The owner of this video doesn’t allow it on other sites. Try another link.';
  if (code === 100) return 'This video was removed or is private. Try another link.';
  if (code === 153) return 'YouTube couldn’t tell which site this is. Open the page over http, not as a file.';
  return `YouTube couldn’t play this video (error ${code}). Try another link.`;
}
