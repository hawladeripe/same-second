/**
 * A website's own player, shown in a frame. We can't see or control what happens inside,
 * so everyone presses play for themselves and nothing here is in sync.
 */
export class EmbedPlayer {
  canChangeSpeed = false;

  constructor({ mount, id, onReady }) {
    this.frame = document.createElement('iframe');
    this.frame.src = id;
    this.frame.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture';
    // It may run its own scripts, but not open pop-ups or take over the whole page.
    this.frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-presentation');
    mount.replaceWith(this.frame);
    queueMicrotask(onReady);
  }

  state() { return 'paused'; }

  time() { return 0; }

  duration() { return 0; }

  play() {}

  pause() {}

  seek() {}

  speed() {}

  volume() {}

  destroy() { this.frame.remove(); }
}
