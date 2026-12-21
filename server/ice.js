/**
 * How two browsers find each other.
 *
 * STUN tells a browser its own public address. That is enough for most home connections.
 * Some networks, mobile data especially, still block direct connections. A TURN relay
 * passes the (encrypted) sound and video along for those. Set the two CLOUDFLARE_TURN_*
 * variables to turn one on.
 */
const STUN_ONLY = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
const LIFETIME = 48 * 60 * 60; // seconds; the longest Cloudflare allows
const RENEW_AFTER = LIFETIME / 2;

export function createIceSource({ keyId, token, now = Date.now, fetch = globalThis.fetch } = {}) {
  let cached = STUN_ONLY;
  let renewAt = 0;

  /** Never fails and never waits long: without a relay, voice still works for most people. */
  return async function getIceServers() {
    if (!keyId || !token || now() < renewAt) return cached;
    try {
      const response = await fetch(
        `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ ttl: LIFETIME }),
          signal: AbortSignal.timeout(3000),
        },
      );
      if (!response.ok) throw new Error(`Cloudflare answered ${response.status}`);
      cached = (await response.json()).iceServers;
      renewAt = now() + RENEW_AFTER * 1000;
    } catch (error) {
      console.error('Could not set up the voice relay:', error.message);
      renewAt = now() + 60_000; // try again in a minute
    }
    return cached;
  };
}
