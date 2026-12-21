import assert from 'node:assert/strict';
import test from 'node:test';
import { formatTime, normalizeCode, parseVideoLink, planCorrection, positionAt } from '../shared/sync.js';

const ID = 'aqz-KE-bpKQ';

test('reads the video ID from every common YouTube link', () => {
  const links = [
    ID,
    `https://www.youtube.com/watch?v=${ID}`,
    `https://m.youtube.com/watch?list=abc&v=${ID}`,
    `youtube.com/watch?v=${ID}`,
    `https://youtu.be/${ID}?si=xyz`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/live/${ID}`,
    `https://www.youtube.com/embed/${ID}`,
  ];
  for (const link of links) assert.equal(parseVideoLink(link)?.videoId, ID, link);
});

test('reads the start time', () => {
  assert.equal(parseVideoLink(`https://youtu.be/${ID}?t=90`).start, 90);
  assert.equal(parseVideoLink(`https://youtu.be/${ID}?t=90s`).start, 90);
  assert.equal(parseVideoLink(`https://youtu.be/${ID}?t=1h2m3s`).start, 3723);
  assert.equal(parseVideoLink(`https://youtu.be/${ID}?t=soon`).start, 0);
});

test('rejects anything that is not a YouTube video', () => {
  const links = ['', 'hello', 'https://vimeo.com/12345', 'https://www.youtube.com/', 'https://youtu.be/short',
    `https://youtube.com.evil.example/watch?v=${ID}`, 'javascript:alert(1)', null, {}];
  for (const link of links) assert.equal(parseVideoLink(link), null, String(link));
});

test('position moves only while playing', () => {
  const playback = { playing: true, position: 10, updatedAt: 1000 };
  assert.equal(positionAt(playback, 4500), 13.5);
  assert.equal(positionAt({ ...playback, playing: false }, 4500), 10);
  assert.equal(positionAt(playback, 500), 10, 'a slow clock never moves the video backwards');
});

test('small gaps change the speed, big gaps jump', () => {
  assert.deepEqual(planCorrection(0.15, false), { seek: false, rate: 1 });
  assert.deepEqual(planCorrection(-0.8, false), { seek: false, rate: 1.25 });
  assert.deepEqual(planCorrection(0.8, false), { seek: false, rate: 0.75 });
  assert.deepEqual(planCorrection(-5, false), { seek: true, rate: 1 });
});

test('once correcting, keeps going until properly in sync', () => {
  assert.equal(planCorrection(-0.15, true).rate, 1.25);
  assert.equal(planCorrection(-0.05, true).rate, 1);
});

test('formats times and room codes', () => {
  assert.equal(formatTime(75.9), '1:15');
  assert.equal(formatTime(3675), '1:01:15');
  assert.equal(formatTime(NaN), '0:00');
  assert.equal(normalizeCode(' k7qf2m '), 'K7QF2M');
  assert.equal(normalizeCode('K7QF2O'), null, 'the letter O is never used');
  assert.equal(normalizeCode('../etc'), null);
});
