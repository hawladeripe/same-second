/** Plain video files, played by the browser itself. See SyncedPlayer for what this offers. */
export class FilePlayer {
  canChangeSpeed = true;

  constructor({ mount, id, start, onReady, onState, onBlocked, onError }) {
    this.onBlocked = onBlocked;
    this.startAt = start;
    this.hasStarted = false;
    this.video = document.createElement('video');
    Object.assign(this.video, { src: id, preload: 'auto', playsInline: true });
    mount.replaceWith(this.video);

    this.video.addEventListener('loadedmetadata', () => {
      this.video.currentTime = this.startAt;
      onReady();
    }, { once: true });
    for (const name of ['play', 'playing', 'pause', 'waiting', 'seeked', 'ended']) {
      this.video.addEventListener(name, () => {
        if (name === 'playing') this.hasStarted = true;
        onState(this.state());
      });
    }
    // Clicking the video works like it does on YouTube.
    this.video.addEventListener('click', () => (this.video.paused ? this.play() : this.pause()));
    this.video.addEventListener('error', () => {
      onError('This video didn’t load. The website may be down, or it doesn’t allow its videos to play here.');
    });
  }

  state() {
    const { video } = this;
    if (video.ended) return 'ended';
    if (video.paused) return this.hasStarted ? 'paused' : 'ready';
    return video.seeking || video.readyState < 3 ? 'buffering' : 'playing';
  }

  time() { return this.video.currentTime; }

  duration() { return Number.isFinite(this.video.duration) ? this.video.duration : 0; }

  play() {
    this.video.play().catch((error) => {
      if (error.name === 'NotAllowedError') this.onBlocked();
    });
  }

  pause() { this.video.pause(); }

  seek(seconds) { this.video.currentTime = seconds; }

  speed(rate) { this.video.playbackRate = rate; }

  volume(percent) {
    this.video.volume = percent / 100;
    this.video.muted = percent === 0;
  }

  destroy() {
    this.video.removeAttribute('src'); // stops the download too
    this.video.load();
    this.video.remove();
  }
}
