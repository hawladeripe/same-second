import assert from 'node:assert/strict';
import test from 'node:test';
import { withStereo } from '../public/peers.js';
import { createIceSource } from '../server/ice.js';

const relay = [{ urls: ['turn:turn.example.com'], username: 'u', credential: 'c' }];

test('asks for stereo once, and leaves other codecs alone', () => {
  const sdp = 'a=rtpmap:111 opus/48000/2\r\na=fmtp:111 minptime=10;useinbandfec=1\r\na=rtpmap:0 PCMU/8000\r\na=fmtp:96 apt=97\r\n';
  const changed = withStereo(sdp);
  assert.match(changed, /a=fmtp:111 stereo=1;sprop-stereo=1;minptime=10;useinbandfec=1/);
  assert.match(changed, /a=fmtp:96 apt=97/);
  assert.equal(withStereo(changed), changed);
});

test('without a relay key, only public address lookup is used', async () => {
  const servers = await createIceSource({ fetch: () => assert.fail('should not ask') })();
  assert.ok(servers[0].urls.every((url) => url.startsWith('stun:')));
});

test('relay details are fetched once and renewed later', async () => {
  let time = 0;
  let calls = 0;
  const fetch = async (url, options) => {
    calls += 1;
    assert.match(url, /keys\/my-key\/credentials/);
    assert.equal(options.headers.Authorization, 'Bearer my-token');
    return { ok: true, json: async () => ({ iceServers: relay }) };
  };
  const getIceServers = createIceSource({ keyId: 'my-key', token: 'my-token', now: () => time, fetch });
  assert.deepEqual(await getIceServers(), relay);
  await getIceServers();
  assert.equal(calls, 1);
  time = 25 * 60 * 60 * 1000;
  await getIceServers();
  assert.equal(calls, 2);
});

test('a broken relay does not stop anyone from joining', async (t) => {
  t.mock.method(console, 'error', () => {});
  const fetch = async () => ({ ok: false, status: 401 });
  const servers = await createIceSource({ keyId: 'k', token: 't', fetch })();
  assert.ok(servers[0].urls[0].startsWith('stun:'));
});
