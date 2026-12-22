import { Peers } from './peers.js';

const TALKING = 0.015; // louder than this counts as talking, on a scale from 0 to 1

/** Can this browser share a tab? Phones can't, but they can watch one. */
export const canShare = Boolean(navigator.mediaDevices?.getDisplayMedia);

/**
 * Everything live: the voice chat, and one person's shared tab.
 *
 * The server's list of people decides who is in voice and who is sharing. Pressing a
 * button only asks, and the sound or picture starts flowing once the list says so. That
 * way two people can never end up sharing at the same time.
 */
export class Live {
  constructor({ send, video, onChange, onTalking, onProblem }) {
    this.send = send;
    this.video = video;
    this.onChange = onChange;
    this.onTalking = onTalking;
    this.onProblem = onProblem;

    this.people = [];
    this.streams = new Map(); // person id -> { voice, share }, as they arrive
    this.voices = new Map(); // person id -> the <audio> playing them
    this.troubled = new Set();
    this.mic = null;
    this.isMuted = false;
    this.screen = null;
    this.silentScreen = null; // picked, but it came without sound
    this.volume = 100;

    this.peers = new Peers({
      send: (to, signal) => send({ type: 'signal', to, signal }),
      onStreams: (id, streams) => {
        this.streams.set(id, streams);
        this.play();
      },
      onTrouble: (id, isInTrouble) => {
        if (isInTrouble) this.troubled.add(id);
        else this.troubled.delete(id);
        this.showTrouble();
      },
    });
    setInterval(() => this.listenForTalking(), 200);
    video.addEventListener('click', () => this.startVideo());
  }

  get isInVoice() {
    return Boolean(this.mic);
  }

  get isSharing() {
    return Boolean(this.screen);
  }

  get sharer() {
    return this.people.find((person) => person.isSharing) ?? null;
  }

  // ---- News from the server ----

  /** We are in the room. After a dropout this runs again, so ask for our voice and share back. */
  start(youId, iceServers) {
    this.youId = youId;
    this.peers.start(youId, iceServers);
    if (this.mic) this.send({ type: 'voice', state: this.isMuted ? 'muted' : 'on' });
    if (this.screen) this.send({ type: 'share', on: true });
  }

  setPeople(people) {
    this.people = people;
    if (!this.peers.youId) return;
    const you = people.find((person) => person.id === this.youId);
    this.peers.update({
      people,
      mic: you && you.voice !== 'off' ? this.mic : null,
      share: you?.isSharing ? this.screen : null,
    });
    this.play();
    this.showTrouble();
  }

  receive({ from, signal }) {
    if (this.peers.youId && signal) this.peers.receive(from, signal);
  }

  /** We are out of the room for good: let go of the microphone, the screen and everyone. */
  stop() {
    this.mic?.getTracks().forEach((track) => track.stop());
    this.screen?.getTracks().forEach((track) => track.stop());
    this.silentScreen?.getTracks().forEach((track) => track.stop());
    this.meter?.close();
    this.mic = null;
    this.screen = null;
    this.silentScreen = null;
    this.meter = null;
    this.people = [];
    this.peers.start(null, []);
  }

  // ---- Voice ----

  async joinVoice() {
    this.onProblem(null);
    if (!navigator.mediaDevices) {
      this.onProblem('Voice needs a secure address, one that starts with https.');
      return;
    }
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (error) {
      this.onProblem(error.name === 'NotFoundError'
        ? 'No microphone found. Plug one in and try again.'
        : 'Your browser blocked the microphone. Allow it for this site, then press Join voice again.');
      return;
    }
    this.isMuted = false;
    this.meter = createMeter(this.mic);
    this.send({ type: 'voice', state: 'on' });
    this.play();
  }

  leaveVoice() {
    this.mic?.getTracks().forEach((track) => track.stop());
    this.meter?.close();
    this.mic = null;
    this.meter = null;
    this.send({ type: 'voice', state: 'off' });
    this.play();
  }

  toggleMute() {
    if (!this.mic) return;
    this.isMuted = !this.isMuted;
    this.mic.getAudioTracks().forEach((track) => { track.enabled = !this.isMuted; });
    this.send({ type: 'voice', state: this.isMuted ? 'muted' : 'on' });
    this.play();
  }

  // ---- Sharing a tab ----

  async startShare() {
    this.onProblem(null);
    this.dropSilent();
    let screen;
    try {
      screen = await navigator.mediaDevices.getDisplayMedia({
        video: { displaySurface: 'browser', frameRate: { ideal: 30, max: 30 }, height: { max: 1080 } },
        // Voice clean-up would treat a film's music as noise and remove it.
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        selfBrowserSurface: 'exclude',
        surfaceSwitching: 'include',
        systemAudio: 'include',
      });
    } catch {
      return; // they closed the picker
    }
    if (screen.getAudioTracks().length > 0) {
      this.share(screen);
      return;
    }
    // Nobody would hear anything, and the person sharing would not notice, because they do.
    this.silentScreen = screen;
    screen.getVideoTracks()[0].addEventListener('ended', () => this.dropSilent());
    this.onProblem('Not shared yet, because it came without sound. Press “Share a tab” again, pick a tab (not a window or the whole screen), and turn on “Also share tab audio”. This needs Chrome or Edge. Earphones are fine.');
    this.onChange();
  }

  get isWaitingSilently() {
    return Boolean(this.silentScreen);
  }

  /** They know there is no sound, and want to share anyway. */
  shareSilently() {
    const screen = this.silentScreen;
    this.silentScreen = null;
    this.onProblem(null);
    if (screen) this.share(screen);
  }

  dropSilent() {
    if (!this.silentScreen) return;
    this.silentScreen.getTracks().forEach((track) => track.stop());
    this.silentScreen = null;
    this.onProblem(null);
    this.onChange();
  }

  share(screen) {
    this.screen = screen;
    const [picture] = screen.getVideoTracks();
    picture.contentHint = 'motion'; // smooth movement matters more than sharp text
    picture.addEventListener('ended', () => this.stopShare()); // the browser's own stop button
    this.send({ type: 'share', on: true });
    this.play();
  }

  stopShare() {
    if (!this.screen) return;
    this.screen.getTracks().forEach((track) => track.stop());
    this.screen = null;
    this.onProblem(null);
    this.send({ type: 'share', on: false });
    this.play();
  }

  /** What the others see about us while a tab is being shared. */
  status() {
    return { state: this.video.srcObject && !this.video.paused ? 'live' : 'loading', drift: null };
  }

  setVolume(volume) {
    this.volume = volume;
    this.video.volume = volume / 100;
    this.video.muted = this.isSharing || volume === 0; // the sharer already hears their own tab
  }

  // ---- Playing what arrives ----

  play() {
    for (const [id, streams] of this.streams) {
      const person = this.people.find((other) => other.id === id);
      // You hear the voice chat only while you are in it, so nobody listens in unseen.
      const isAudible = this.isInVoice && person && person.voice !== 'off';
      this.playVoice(id, isAudible ? streams.voice : null);
      if (!person) this.streams.delete(id);
    }

    const { sharer } = this;
    const picture = sharer && (sharer.id === this.youId ? this.screen : this.streams.get(sharer.id)?.share);
    if (this.video.srcObject !== (picture ?? null)) {
      this.video.srcObject = picture ?? null;
      if (picture) this.startVideo();
    }
    this.setVolume(this.volume);
    this.onChange();
  }

  playVoice(id, stream) {
    let audio = this.voices.get(id);
    if (!stream) {
      if (audio) audio.srcObject = null;
      this.voices.delete(id);
      return;
    }
    if (!audio) {
      audio = new Audio();
      this.voices.set(id, audio);
    }
    if (audio.srcObject === stream) return;
    audio.srcObject = stream;
    audio.play().catch(() => { /* replaced by a newer stream before it started */ });
  }

  startVideo() {
    if (!this.video.srcObject) return;
    this.video.play().then(
      () => this.onProblem(null, 'blocked'),
      (error) => {
        if (error.name === 'NotAllowedError') {
          this.onProblem('Your browser is waiting for you. Click the video once to start it.', 'blocked');
        }
      },
    );
  }

  listenForTalking() {
    const talking = new Set();
    if (this.isInVoice) {
      if (!this.isMuted && this.meter.read() > TALKING) talking.add(this.youId);
      for (const id of this.voices.keys()) {
        if (this.peers.loudness(id) > TALKING) talking.add(id);
      }
    }
    this.onTalking(talking);
  }

  showTrouble() {
    const names = this.people.filter((person) => this.troubled.has(person.id)).map((person) => person.name);
    this.onProblem(names.length
      ? `Can’t connect you to ${names.join(' and ')} for voice or sharing. One of your networks blocks direct connections.`
      : null, 'trouble');
  }
}

/** Measures how loud our own microphone is, so you can see that it works. */
function createMeter(stream) {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return {
    read() {
      analyser.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length);
    },
    close: () => context.close(),
  };
}
