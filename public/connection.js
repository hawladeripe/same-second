/**
 * The WebSocket to the server. Handles two chores the rest of the page can forget about:
 * reconnecting when the connection drops, and working out the server's clock.
 */
export class Connection {
  constructor({ code, name, onMessage, onStatus }) {
    this.code = code;
    this.name = name;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.offset = 0; // add this to our clock to get the server's
    this.samples = [];
    this.attempts = 0;
    this.stopped = false;
    this.open();
  }

  open() {
    const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
    this.socket = new WebSocket(`${scheme}://${location.host}/ws`);

    this.socket.addEventListener('open', () => {
      this.samples = [];
      this.send({ type: 'join', code: this.code, name: this.name });
      this.measureClock(5);
      this.clockTimer = setInterval(() => this.measureClock(1), 10_000);
    });

    this.socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data);
      if (message.type === 'pong') {
        this.addClockSample(message);
        return;
      }
      if (message.type === 'welcome') {
        this.attempts = 0;
        // A rough first guess, until the pings below give a better one.
        if (this.samples.length === 0) this.offset = message.serverTime - Date.now();
        this.onStatus('connected');
      }
      if (message.type === 'refused') this.stopped = true;
      this.onMessage(message);
    });

    this.socket.addEventListener('close', () => {
      clearInterval(this.clockTimer);
      if (this.stopped) return;
      this.onStatus('reconnecting');
      const wait = Math.min(1000 * 2 ** this.attempts, 15_000);
      this.attempts += 1;
      setTimeout(() => this.open(), wait);
    });
  }

  send(message) {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  /** The time on the server's clock right now. Two computers rarely agree, so never use Date.now(). */
  serverNow = () => Date.now() + this.offset;

  measureClock(count) {
    for (let i = 0; i < count; i += 1) {
      setTimeout(() => this.send({ type: 'ping', sentAt: Date.now() }), i * 150);
    }
  }

  /**
   * Assume the reply took as long to come back as the ping took to get there, so the
   * server read its clock halfway through. The quickest round trip has the least room
   * for error, so trust that one.
   */
  addClockSample({ sentAt, serverTime }) {
    const receivedAt = Date.now();
    const roundTrip = receivedAt - sentAt;
    this.samples.push({ roundTrip, offset: serverTime - (sentAt + roundTrip / 2) });
    if (this.samples.length > 8) this.samples.shift();
    const best = this.samples.reduce((a, b) => (b.roundTrip < a.roundTrip ? b : a));
    this.offset = best.offset;
  }
}
