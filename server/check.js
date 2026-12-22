import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

// Addresses inside a network. An admin's link must never make our server look in there.
const inside = new BlockList();
for (const [address, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]]) {
  inside.addSubnet(address, bits, 'ipv4');
}
for (const [address, bits] of [['::', 127], ['64:ff9b::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) {
  inside.addSubnet(address, bits, 'ipv6');
}

export function isInside(address) {
  if (!isIP(address) || /^::ffff:/i.test(address)) return true; // the second is IPv4 in disguise
  return inside.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

/**
 * Ask a website whether its player or video file may be used in our page.
 * Returns { verdict: 'yes' | 'no' | 'unknown', message }.
 */
export async function checkAddress(address, kind, ownOrigin, { fetch = globalThis.fetch, resolve = lookup } = {}) {
  let response;
  try {
    response = await open(address, { fetch, resolve });
  } catch (error) {
    if (error.isRefused) return { verdict: 'no', message: error.message };
    return { verdict: 'unknown', message: 'The website didn’t answer our server. Try a real video in a room to be sure.' };
  }
  const { status, headers } = response;
  response.body?.cancel().catch(() => {});

  if (status === 404) return { verdict: 'no', message: 'There is nothing at that address. Check the link and try again.' };
  if (status >= 400) {
    return { verdict: 'unknown', message: `The website turned our server away (error ${status}). It may still work in a browser, so try a real video in a room.` };
  }
  return kind === 'file' ? judgeFile(headers) : judgeEmbed(headers, ownOrigin);
}

function judgeFile(headers) {
  const type = headers.get('content-type') ?? '';
  if (!/^(video\/|application\/octet-stream)/i.test(type)) {
    return { verdict: 'no', message: 'That address is a web page, not a video file. The link has to lead straight to an .mp4 or similar.' };
  }
  if (headers.get('accept-ranges') !== 'bytes' && !headers.get('content-range')) {
    return { verdict: 'unknown', message: 'It is a video file, but the website may not allow jumping to a later point.' };
  }
  return { verdict: 'yes', message: 'This is a video file, and it will play in sync.' };
}

/** Websites say in two headers who may show them inside another page. */
function judgeEmbed(headers, ownOrigin) {
  const no = { verdict: 'no', message: 'This website doesn’t allow other sites to show this address. Look for its “Embed” or “Share” option, which often has a different one.' };
  const rule = /frame-ancestors([^;,]*)/i.exec(headers.get('content-security-policy') ?? '')?.[1].trim().split(/\s+/);
  if (rule) {
    const { host, protocol } = new URL(ownOrigin);
    const isAllowed = rule.some((source) => source === '*' || source === protocol || source.replace(/^https?:\/\//, '') === host);
    if (!isAllowed) return no;
  } else if (/deny|sameorigin/i.test(headers.get('x-frame-options') ?? '')) {
    return no;
  }
  return { verdict: 'yes', message: 'This website allows its player here. It can’t be synced, so everyone presses play themselves.' };
}

/** Follow redirects by hand, because each step could point inside a network. */
async function open(address, { fetch, resolve }, steps = 4) {
  const url = new URL(address);
  if (url.protocol !== 'https:') throw refusal('The address has to start with https://.');
  const found = await resolve(url.hostname, { all: true });
  if (found.length === 0 || found.some((entry) => isInside(entry.address))) {
    throw refusal('That address doesn’t lead to a public website.');
  }
  const response = await fetch(url, {
    redirect: 'manual',
    headers: { Range: 'bytes=0-1', 'User-Agent': 'Mozilla/5.0 (compatible; watch-together check)' },
    signal: AbortSignal.timeout(8000),
  });
  const next = response.headers.get('location');
  if (response.status < 300 || response.status >= 400 || !next) return response;
  response.body?.cancel().catch(() => {});
  if (steps === 0) throw new Error('Too many redirects');
  return open(new URL(next, url).href, { fetch, resolve }, steps - 1);
}

function refusal(message) {
  return Object.assign(new Error(message), { isRefused: true });
}
