/**
 * Direct browser-to-browser connections (WebRTC), used for voice and for sharing a tab.
 *
 * Sound and video never pass through our server. It only introduces people: two browsers
 * swap a few short messages ("signals") through the room, then talk to each other directly.
 * Every person has one connection to each other person, and it carries whatever is needed:
 * a microphone, a shared tab, both, or nothing for now.
 */
export class Peers {
  constructor({ send, onStreams, onTrouble }) {
    this.send = send; // (personId, signal)
    this.onStreams = onStreams; // (personId, { voice, share })
    this.onTrouble = onTrouble; // (personId, isInTrouble)
    this.peers = new Map();
    this.people = [];
    this.mic = null;
    this.share = null;
  }

  /** Called each time we enter the room, which includes getting back in after a dropout. */
  start(youId, iceServers) {
    for (const id of [...this.peers.keys()]) this.close(id);
    this.youId = youId;
    this.iceServers = iceServers;
    this.people = [];
  }

  /** The list of people, our microphone or our shared tab changed: send the right things. */
  update({ people, mic, share }) {
    Object.assign(this, { people, mic, share });
    const others = people.filter((person) => person.id !== this.youId);
    for (const id of [...this.peers.keys()]) {
      if (!others.some((person) => person.id === id)) this.close(id);
    }
    for (const person of others) {
      const voice = person.voice !== 'off' ? mic?.getAudioTracks()[0] : null;
      const picture = share?.getVideoTracks()[0];
      const sound = share?.getAudioTracks()[0];
      if (!this.peers.has(person.id) && !voice && !picture) continue;

      const peer = this.peers.get(person.id) ?? this.open(person.id);
      this.fill(peer, 'voice', voice ?? null);
      this.fill(peer, 'picture', picture ?? null);
      this.fill(peer, 'sound', sound ?? null);
      this.limitUpload(peer);
    }
  }

  /**
   * A connection has three slots for what we send. They are emptied and refilled, never
   * thrown away. Adding a new one each time works too, but every slot stays in the
   * connection's description for good, so it would grow with each share.
   */
  fill(peer, name, track) {
    const slot = peer.slots[name];
    if (!slot) {
      if (!track) return;
      const streams = [name === 'voice' ? peer.voiceOut : peer.shareOut];
      peer.slots[name] = peer.pc.addTransceiver(track, { direction: 'sendonly', streams });
      return;
    }
    if (slot.sender.track === track) return;
    slot.sender.replaceTrack(track).catch(() => { /* the connection just closed */ });
    slot.direction = track ? 'sendonly' : 'inactive';
  }

  /** The person sharing uploads one copy per viewer, so split a sensible total between them. */
  limitUpload({ slots }) {
    const viewers = Math.max(1, this.people.length - 1);
    const limits = { picture: Math.min(4_000_000, Math.max(800_000, 10_000_000 / viewers)), sound: 128_000 };
    for (const [name, maxBitrate] of Object.entries(limits)) {
      const sender = slots[name]?.sender;
      const parameters = sender?.getParameters();
      // There is nothing to limit until the connection is up. We run again when it is.
      if (!parameters?.encodings?.length || parameters.encodings[0].maxBitrate === maxBitrate) continue;
      parameters.encodings[0].maxBitrate = maxBitrate;
      sender.setParameters(parameters).catch(() => { /* changed or closed meanwhile */ });
    }
  }

  open(id) {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const peer = {
      id,
      pc,
      isLeader: this.youId > id, // see negotiate()
      isLent: false, // leader only: the other side is making an offer
      hasAsked: false, // leader: they want a turn. Follower: we asked for one.
      hasRestarted: false,
      slots: {},
      voiceOut: new MediaStream(), // these only label what we send, so the other side
      shareOut: new MediaStream(), // knows which tracks belong together
      incoming: new Set(),
      queue: Promise.resolve(),
    };
    this.peers.set(id, peer);

    pc.onnegotiationneeded = () => this.inTurn(peer, () => this.negotiate(peer));

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.send(id, { candidate });
    };

    pc.ontrack = ({ streams: [stream] }) => {
      if (!stream) return;
      peer.incoming.add(stream);
      stream.onremovetrack = () => this.report(peer);
      this.report(peer);
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        peer.hasRestarted = false;
        this.limitUpload(peer);
        this.onTrouble(id, false);
      }
      if (pc.connectionState === 'failed') {
        if (peer.hasRestarted) this.onTrouble(id, true);
        peer.hasRestarted = true;
        pc.restartIce();
      }
    };

    return peer;
  }

  /**
   * Finish one step of an introduction before starting the next. Each step waits for the
   * browser several times, and a message from the other side must not slip in halfway.
   */
  inTurn(peer, step) {
    peer.queue = peer.queue.then(step).catch((error) => {
      if (peer.pc.signalingState !== 'closed') console.error(error);
    });
    return peer.queue;
  }

  /**
   * Something changed on our side, so the two browsers have to agree again. One sends an
   * offer, the other an answer.
   *
   * If both send an offer at the same moment, one of them has to be withdrawn. The usual
   * recipe ("perfect negotiation") does that, but in testing Chrome sometimes never
   * connected afterwards. So two offers never cross here: in every pair one side leads
   * and can offer at any time, and the other asks for its turn first.
   *
   * Returning early is fine. The browser calls this again once the current round is over.
   */
  async negotiate(peer) {
    if (peer.pc.signalingState !== 'stable') return;
    if (peer.isLeader) {
      if (!peer.isLent) await this.describe(peer, await peer.pc.createOffer());
    } else if (!peer.hasAsked) {
      peer.hasAsked = true;
      this.send(peer.id, { ask: true });
    }
  }

  /** Leader only: give the other side its turn, once nothing else is going on. */
  lendTurn(peer) {
    if (!peer.hasAsked || peer.isLent || peer.pc.signalingState !== 'stable') return;
    peer.hasAsked = false;
    peer.isLent = true;
    this.send(peer.id, { go: true });
  }

  /** A signal from someone else in the room. */
  receive(id, { ask, go, description, candidate }) {
    const peer = this.peers.get(id) ?? this.open(id);
    const { pc } = peer;
    return this.inTurn(peer, async () => {
      if (candidate) {
        await pc.addIceCandidate(candidate);
      } else if (ask && peer.isLeader) {
        peer.hasAsked = true;
        this.lendTurn(peer);
      } else if (go && !peer.isLeader) {
        peer.hasAsked = false;
        await this.describe(peer, await pc.createOffer());
      } else if (description) {
        await pc.setRemoteDescription(description);
        if (description.type === 'offer') await this.describe(peer, await pc.createAnswer());
        if (peer.isLeader) {
          if (description.type === 'offer') peer.isLent = false;
          this.lendTurn(peer);
        }
      }
    });
  }

  async describe({ id, pc }, { type, sdp }) {
    await pc.setLocalDescription({ type, sdp: withStereo(sdp) });
    this.send(id, { description: pc.localDescription });
  }

  /** What one person is sending us, sorted out: a stream with a picture is a shared tab. */
  report(peer) {
    const live = [...peer.incoming].filter((stream) => stream.getTracks().length > 0);
    peer.voiceIn = live.find((stream) => stream.getVideoTracks().length === 0) ?? null;
    peer.shareIn = live.find((stream) => stream.getVideoTracks().length > 0) ?? null;
    this.onStreams(peer.id, { voice: peer.voiceIn, share: peer.shareIn });
  }

  /** How loud someone is talking right now, from 0 to 1. */
  loudness(id) {
    const peer = this.peers.get(id);
    const track = peer?.voiceIn?.getAudioTracks()[0];
    const receiver = track && peer.pc.getReceivers().find((other) => other.track === track);
    return receiver?.getSynchronizationSources()[0]?.audioLevel ?? 0;
  }

  close(id) {
    this.peers.get(id).pc.close();
    this.peers.delete(id);
    this.onStreams(id, { voice: null, share: null });
    this.onTrouble(id, false);
  }
}

/** Calls are mono unless you ask. That is fine for voices, but films sound flat. */
export function withStereo(sdp) {
  const opus = [...sdp.matchAll(/^a=rtpmap:(\d+) opus\/48000\/2/gim)].map((match) => match[1]);
  return opus.reduce(
    (text, type) => text.replaceAll(`a=fmtp:${type} minptime`, `a=fmtp:${type} stereo=1;sprop-stereo=1;minptime`),
    sdp,
  );
}
