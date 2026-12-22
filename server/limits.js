/**
 * Counts how often something happens per key, and says no when it is too often.
 * Used against bots: too many connections from one address, too many wrong codes, and so on.
 */
export function createLimit({ max, seconds, now = Date.now }) {
  const windows = new Map(); // key -> { count, endsAt }

  /** Count one more, and return whether it is still allowed. */
  function allow(key) {
    const time = now();
    if (windows.size > 5000) {
      for (const [old, window] of windows) if (window.endsAt <= time) windows.delete(old);
    }
    let window = windows.get(key);
    if (!window || window.endsAt <= time) {
      window = { count: 0, endsAt: time + seconds * 1000 };
      windows.set(key, window);
    }
    window.count += 1;
    return window.count <= max;
  }

  /** Has this key used everything up already? Does not count. */
  allow.isUsedUp = (key) => {
    const window = windows.get(key);
    return Boolean(window && window.endsAt > now() && window.count >= max);
  };

  return allow;
}

/**
 * The visitor's network address. Render sits behind Cloudflare, which writes the real one
 * into a header and replaces anything a visitor puts there. X-Forwarded-For looks similar,
 * but visitors can add to it. Anywhere else, trust only the connection itself.
 */
export function addressOf(request) {
  if (process.env.RENDER && request.headers['cf-connecting-ip']) return request.headers['cf-connecting-ip'];
  return request.socket.remoteAddress;
}
