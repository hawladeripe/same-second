/**
 * Small things the browser remembers. Storage can be switched off in private windows, so
 * reading gives an empty text and writing does nothing when that happens.
 *
 * "browser" lasts, and all tabs share it. "tab" belongs to one tab and survives a refresh.
 */
const areas = { browser: 'localStorage', tab: 'sessionStorage' };

export function remember(key, value, area = 'browser') {
  try { window[areas[area]].setItem(`same-second:${key}`, value); } catch { /* not important */ }
}

export function recall(key, area = 'browser') {
  try { return window[areas[area]].getItem(`same-second:${key}`) ?? ''; } catch { return ''; }
}

/** A random number for this browser, so a host can block it. It says nothing about you. */
export function deviceId() {
  const known = recall('device');
  if (known) return known;
  const fresh = Array.from(crypto.getRandomValues(new Uint32Array(4)), (part) => part.toString(36)).join('');
  remember('device', fresh);
  return fresh;
}
