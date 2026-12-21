/**
 * Full screen for the player, turned sideways on phones.
 *
 * Android gives us real full screen and lets us turn the screen. Safari on iPhone allows
 * neither for a page, so there the player fills the window instead, and style.css rotates
 * it. The "is-full" class is on in both cases, so the styles only need one set of rules.
 */
export class Fullscreen {
  constructor(stage, onChange) {
    this.stage = stage;
    this.onChange = onChange;

    // People also leave full screen with Escape or the phone's back button.
    document.addEventListener('fullscreenchange', () => {
      this.show(document.fullscreenElement === stage);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.isOn && !document.fullscreenElement) this.show(false);
    });
  }

  get isOn() {
    return this.stage.classList.contains('is-full');
  }

  toggle() {
    if (this.isOn) this.exit();
    else this.enter();
  }

  async enter() {
    try {
      await this.stage.requestFullscreen({ navigationUI: 'hide' });
    } catch {
      this.show(true); // not available, or refused: fill the window instead
      return;
    }
    if (!matchMedia('(pointer: coarse)').matches) return;
    try {
      await screen.orientation.lock('landscape');
    } catch { /* style.css turns the player when the screen stays upright */ }
  }

  exit() {
    if (document.fullscreenElement) document.exitFullscreen(); // this also releases the rotation
    else this.show(false);
  }

  show(isFull) {
    this.stage.classList.toggle('is-full', isFull);
    document.body.classList.toggle('no-scroll', isFull);
    this.onChange(isFull);
  }
}
