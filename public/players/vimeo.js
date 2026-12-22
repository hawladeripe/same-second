import { loadScript } from './script.js';

let sdk;

/**
 * Vimeo answers every question with a promise ("I'll tell you the time in a moment"), but
 * syncing needs the time right now. So this listens to Vimeo's regular updates and works
 * out the time in between.
 */
export class VimeoPlayer {
  // Not every Vimeo video allows it. We find out when the first try is refused.
  canChangeSpeed = true;

  constructor({ mount, id, start, onReady, onState, onBlocked, onError }) {
    Object.assign(this, { onState, onBlocked, onError });
    this.current = 'ready';
    this.position = start;
    this.measuredAt = performance.now();
    this.length = 0;
    this.rate = 1;
    this.create(mount, id, start, onReady).catch((error) => onError(describeError(error)));
  }

  async create(mount, id, start, onReady) {
    sdk ??= loadScript('https://player.vimeo.com/api/player.js');
    try {
      await sdk;
    } catch (error) {
      sdk = undefined;
      throw error;
    }
    if (this.isGone) return;
    const [video, secret] = id.split('/');
    // Vimeo's script can make this frame itself, but it asks vimeo.com about the video first,
    // and our security rules don't let the page talk to other websites.
    const frame = document.createElement('iframe');
    const options = new URLSearchParams({ controls: '0', playsinline: '1', dnt: '1', ...(secret && { h: secret }) });
    frame.src = `https://player.vimeo.com/video/${video}?${options}`;
    frame.allow = 'autoplay; fullscreen; picture-in-picture; encrypted-media';
    mount.append(frame);
    this.api = new window.Vimeo.Player(frame);

    const listen = (name, state) => this.api.on(name, (data) => this.update(data?.seconds, state));
    listen('playing', 'playing');
    listen('pause', 'paused');
    listen('ended', 'ended');
    listen('timeupdate');
    listen('seeked');
    this.api.on('bufferstart', () => this.isWanted && this.update(undefined, 'buffering'));
    this.api.on('bufferend', () => this.current === 'buffering' && this.update(undefined, 'playing'));

    await this.api.ready();
    this.length = await this.api.getDuration();
    this.measuredAt = performance.now();
    if (!this.isGone) onReady();
    this.position = start;
  }

  update(seconds, state = this.current) {
    this.position = seconds ?? this.time();
    this.measuredAt = performance.now();
    if (state === this.current) return;
    this.current = state;
    this.onState(state);
  }

  state() { return this.current; }

  time() {
    const passed = this.current === 'playing' ? (performance.now() - this.measuredAt) / 1000 : 0;
    return this.position + passed * this.rate;
  }

  duration() { return this.length; }

  play() {
    this.isWanted = true;
    // Before the first play, Vimeo does jump but never confirms it. So don't wait for that.
    if (this.current === 'ready' && this.position > 0) this.api.setCurrentTime(this.position).catch(() => {});
    this.api.play().catch((error) => {
      if (error.name === 'NotAllowedError') this.onBlocked();
      else if (error.name === 'PasswordError' || error.name === 'PrivacyError') this.onError(describeError(error));
    });
  }

  pause() {
    this.isWanted = false;
    this.api.pause().catch(() => { /* it was not playing */ });
  }

  seek(seconds) {
    this.update(seconds);
    // Vimeo starts playing if you seek before the first play, so only remember it for then.
    if (this.current !== 'ready') this.api.setCurrentTime(seconds).catch(() => { /* past the end */ });
  }

  speed(rate) {
    this.api.setPlaybackRate(rate).then(
      () => { this.position = this.time(); this.measuredAt = performance.now(); this.rate = rate; },
      () => { this.canChangeSpeed = false; },
    );
  }

  volume(percent) {
    this.api.setVolume(percent / 100).catch(() => { /* phones decide this themselves */ });
    this.api.setMuted(percent === 0).catch(() => {});
  }

  destroy() {
    this.isGone = true;
    this.api?.destroy().catch(() => { /* already gone */ });
  }
}

function describeError(error) {
  if (error.name === 'PasswordError') return 'This Vimeo video needs a password. Try another link.';
  if (error.name === 'PrivacyError') return 'The owner of this Vimeo video doesn’t allow it on other sites. Try another link.';
  return 'Vimeo didn’t load this video. Check the link, or try another one.';
}
