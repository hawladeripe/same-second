import { randomInt, randomUUID } from 'node:crypto';

/**
 * Who may come into one room: its host, its one-time code, and who is blocked.
 *
 * Whoever opens the room is its host. Everyone who gets in receives a secret key, which
 * their browser shows again after a refresh or a dropout. So a one-time code really is
 * needed once, and nobody can claim to be the host just by using the same name.
 *
 * A visitor is { key, device, ip }. `device` is a random number their browser remembers.
 */
export class Door {
  constructor({ isPrivate = false } = {}) {
    this.isPrivate = isPrivate;
    this.pass = newPass();
    this.hostKey = null;
    this.keys = new Set(); // everyone who was let in
    this.blocked = []; // { id, name, key, device, ip }
  }

  /** Returns 'in', 'blocked', 'needs-pass' or 'wrong-pass'. */
  check({ key, device, ip }, pass) {
    if (this.blocked.some((entry) => entry.key === key)) return 'blocked';
    if (this.keys.has(key)) return 'in';
    if (this.blocked.some((entry) => (entry.device && entry.device === device) || (entry.ip && entry.ip === ip))) {
      return 'blocked';
    }
    if (!this.isPrivate || !this.hostKey) return 'in';
    if (!pass) return 'needs-pass';
    if (String(pass).replace(/\D/g, '') !== this.pass) return 'wrong-pass';
    this.pass = newPass(); // used up
    return 'in';
  }

  /** Let a visitor in and return their key. Call this only after check() said 'in'. */
  enter({ key }) {
    const known = this.keys.has(key) ? key : randomUUID();
    this.keys.add(known);
    this.hostKey ??= known;
    return known;
  }

  isHost(visitor) {
    return visitor.key === this.hostKey;
  }

  /**
   * Block by key, by browser and by network. Several people can share a network, so if the
   * host is on the same one (or even the same browser), leave that part out. Otherwise the
   * host would be blocking their own friends at home.
   */
  block(visitor, name, host) {
    this.keys.delete(visitor.key);
    this.blocked.push({
      id: randomUUID(),
      name,
      key: visitor.key,
      device: visitor.device === host.device ? null : visitor.device,
      ip: visitor.ip === host.ip ? null : visitor.ip,
    });
  }

  unblock(id) {
    this.blocked = this.blocked.filter((entry) => entry.id !== id);
  }

  setPrivate(isPrivate) {
    this.isPrivate = isPrivate;
    this.pass = newPass();
  }

  /** What the host sees. Keys and addresses stay on the server. */
  forHost() {
    return {
      isPrivate: this.isPrivate,
      pass: this.isPrivate ? this.pass : null,
      blocked: this.blocked.map(({ id, name }) => ({ id, name })),
    };
  }
}

function newPass() {
  return String(randomInt(1_000_000)).padStart(6, '0');
}
