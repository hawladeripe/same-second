import { loadScript } from './script.js';

// YouTube's numbers for what a player is doing.
const STATES = { '-1': 'ready', 0: 'ended', 1: 'playing', 2: 'paused', 3: 'buffering', 5: 'ready' };

/** See SyncedPlayer for what every player has to offer. */
export class YouTubePlayer {
  canChangeSpeed = true;

  constructor({ mount, id, start, onReady, onState, onBlocked, onError }) {
    this.id = id;
    this.startAt = Math.floor(start);
    loadApi().then((YT) => {
      if (this.isGone) return;
      this.api = new YT.Player(mount, {
        width: '100%',
        height: '100%',
        videoId: id,
        playerVars: {
          controls: 0, // we draw our own, so every seek goes through the room
          disablekb: 1,
          playsinline: 1,
          rel: 0,
          start: this.startAt,
          origin: location.origin,
        },
        events: {
          onReady,
          onStateChange: (event) => onState(STATES[event.data]),
          onAutoplayBlocked: onBlocked,
          onError: (event) => onError(describeError(event.data)),
        },
      });
    }, () => onError('YouTube didn’t load. Check your connection or ad blocker, then refresh the page.'));
  }

  state() { return STATES[this.api.getPlayerState()]; }

  time() { return this.state() === 'ready' ? this.startAt : this.api.getCurrentTime(); }

  duration() { return this.api.getDuration() || 0; }

  play() { this.api.playVideo(); }

  pause() { this.api.pauseVideo(); }

  /** Jump, and stay paused if we were. */
  seek(seconds) {
    // YouTube starts playing if you seek a video that has not started, or that has ended.
    // Line those up again from the right place instead.
    if (['ready', 'ended'].includes(this.state())) this.load(this.id, seconds);
    else this.api.seekTo(seconds, true);
  }

  /** Get another video ready, paused. Keeping the same player also keeps permission to play. */
  load(id, start) {
    this.id = id;
    this.startAt = start;
    this.api.cueVideoById({ videoId: id, startSeconds: start });
  }

  speed(rate) { this.api.setPlaybackRate(rate); }

  volume(percent) {
    this.api.setVolume(percent);
    if (percent > 0) this.api.unMute();
    else this.api.mute();
  }

  destroy() {
    this.isGone = true;
    this.api?.destroy?.();
  }
}

let api;

function loadApi() {
  api ??= new Promise((resolve, reject) => {
    window.onYouTubeIframeAPIReady = () => resolve(window.YT);
    loadScript('https://www.youtube.com/iframe_api').catch((error) => {
      api = undefined;
      reject(error);
    });
  });
  return api;
}

function describeError(code) {
  if (code === 101 || code === 150) return 'The owner of this video doesn’t allow it on other sites. Try another link.';
  if (code === 100) return 'This video was removed or is private. Try another link.';
  if (code === 153) return 'YouTube couldn’t tell which site this is. Open the page over http, not as a file.';
  return `YouTube couldn’t play this video (error ${code}). Try another link.`;
}
