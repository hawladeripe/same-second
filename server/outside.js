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
 * Open an address an admin gave us, as long as it is a public website.
 * Redirects are followed by hand, because each step could point inside a network.
 */
export async function openOutside(address, { fetch = globalThis.fetch, resolve = lookup, headers = {} } = {}, steps = 4) {
  const url = new URL(address);
  if (url.protocol !== 'https:') throw refusal('The address has to start with https://.');
  const found = await resolve(url.hostname, { all: true });
  if (found.length === 0 || found.some((entry) => isInside(entry.address))) {
    throw refusal('That address doesn’t lead to a public website.');
  }
  const response = await fetch(url, {
    redirect: 'manual',
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; watch-together check)', ...headers },
    signal: AbortSignal.timeout(8000),
  });
  const next = response.headers.get('location');
  if (response.status < 300 || response.status >= 400 || !next) return response;
  response.body?.cancel().catch(() => {});
  if (steps === 0) throw new Error('Too many redirects');
  return openOutside(new URL(next, url).href, { fetch, resolve, headers }, steps - 1);
}

function refusal(message) {
  return Object.assign(new Error(message), { isRefused: true });
}
