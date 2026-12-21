// Pure functions shared by the server, the browser and the tests.
// Nothing here touches the network or the page, which is what makes it easy to test.

const VIDEO_ID = /^[\w-]{11}$/;
const YOUTUBE_PATHS = ['embed', 'shorts', 'live', 'v'];

/** Turn a pasted YouTube link (or a bare video ID) into { videoId, start }, or null. */
export function parseVideoLink(input) {
  const text = String(input ?? '').trim();
  if (VIDEO_ID.test(text)) return { videoId: text, start: 0 };

  let url;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  const path = url.pathname.split('/').filter(Boolean);
  let videoId = null;
  if (host === 'youtu.be') {
    videoId = path[0];
  } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
    videoId = YOUTUBE_PATHS.includes(path[0]) ? path[1] : url.searchParams.get('v');
  }
  if (!VIDEO_ID.test(videoId ?? '')) return null;

  const start = parseStart(url.searchParams.get('t') ?? url.searchParams.get('start'));
  return { videoId, start };
}

/** "90", "90s" and "1h2m3s" all appear in YouTube links. Returns seconds. */
function parseStart(value) {
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value);
  const match = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
  if (!match) return 0;
  const [, h = 0, m = 0, s = 0] = match;
  return Number(h) * 3600 + Number(m) * 60 + Number(s);
}

/**
 * Where the video should be at time `now` (milliseconds, on the server's clock).
 *
 * The room never stores "the current position", because it would be out of date
 * immediately. It stores the position at a known moment, and everyone works out the rest.
 */
export function positionAt(playback, now) {
  if (!playback.playing) return playback.position;
  return playback.position + Math.max(0, now - playback.updatedAt) / 1000;
}

export const IN_SYNC = 0.1; // seconds: stop correcting below this
export const NUDGE_FROM = 0.2; // start correcting by changing speed
export const SEEK_FROM = 2; // too far off to nudge, so jump

/**
 * Decide how to fix a player that is `drift` seconds away from the room.
 * Negative drift means the player is behind.
 *
 * Small gaps are closed by playing slightly faster or slower. Seeking for those would
 * make the video rebuffer, which causes more drift, which causes another seek.
 */
export function planCorrection(drift, isNudging) {
  const size = Math.abs(drift);
  if (size >= SEEK_FROM) return { seek: true, rate: 1 };
  if (size >= NUDGE_FROM || (isNudging && size > IN_SYNC)) {
    return { seek: false, rate: drift < 0 ? 1.25 : 0.75 };
  }
  return { seek: false, rate: 1 };
}

/** 75 -> "1:15", 3675 -> "1:01:15" */
export function formatTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// No 0/O or 1/I/L, so a code can be read out loud without mistakes.
export const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const CODE_LENGTH = 6;
const ROOM_CODE = new RegExp(`^[${CODE_LETTERS}]{${CODE_LENGTH}}$`);

export function normalizeCode(input) {
  const code = String(input ?? '').trim().toUpperCase();
  return ROOM_CODE.test(code) ? code : null;
}
