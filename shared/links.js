// Which websites the app can play, and how to recognise their links.
// Pure functions, shared by the server, the page, the admin page and the tests.

import { parseVideoLink } from './sync.js';

/**
 * The kinds of website there are:
 *
 *   youtube, vimeo  have an official way for other pages to control their player
 *   archive         the Internet Archive; the server looks up the video file behind a page
 *   file            gives out plain video files (.mp4), played by the browser itself
 *   embed           only offers a player to put in a page. We can show it, but not control
 *                   it, so everyone presses play for themselves
 *
 * Admins can add websites of the last two kinds.
 */
export const BUILT_IN = [
  { id: 'youtube', name: 'YouTube', kind: 'youtube', example: 'https://www.youtube.com/watch?v=aqz-KE-bpKQ' },
  { id: 'vimeo', name: 'Vimeo', kind: 'vimeo', example: 'https://vimeo.com/1084537' },
  { id: 'archive', name: 'Internet Archive', kind: 'archive', example: 'https://archive.org/details/BigBuckBunny_124' },
];

const VIDEO_FILE = /\.(mp4|m4v|webm|mov|ogv)$/i;

export function isVideoFile(path) {
  return VIDEO_FILE.test(path);
}

/** Find the website a link belongs to. Returns { site, kind, id, start }, or null. */
export function matchLink(input, sites) {
  const text = String(input ?? '').trim();
  const video = parseVideoLink(text);
  if (video) return { site: BUILT_IN[0], kind: 'youtube', id: video.videoId, start: video.start };

  const url = toUrl(text);
  if (!url) return null;
  for (const site of sites) {
    const id = matchers[site.kind]?.(url, site);
    if (id) return { site, kind: site.kind, id, start: 0 };
  }
  return null;
}

const matchers = {
  // Unlisted videos have a second code: vimeo.com/123/abc or ?h=abc
  vimeo(url) {
    if (!isHost(url, 'vimeo.com')) return null;
    const match = /^\/(?:video\/|channels\/[^/]+\/|groups\/[^/]+\/videos\/)?(\d+)(?:\/([0-9a-f]+))?\/?$/.exec(url.pathname);
    if (!match) return null;
    const secret = match[2] ?? url.searchParams.get('h');
    return /^[0-9a-f]+$/.test(secret ?? '') ? `${match[1]}/${secret}` : match[1];
  },

  // "item" or "item/file.mp4"
  archive(url) {
    if (!isHost(url, 'archive.org')) return null;
    const match = /^\/(?:details|embed|download)\/([\w.-]+)(?:\/(.+))?$/.exec(url.pathname);
    if (!match) return null;
    const file = match[2] && VIDEO_FILE.test(match[2]) ? `/${match[2]}` : '';
    return match[1] + file;
  },

  file(url, site) {
    return isHost(url, site.host) && VIDEO_FILE.test(url.pathname) ? url.href : null;
  },

  embed(url, site) {
    const id = templateToPattern(site.page).exec(withoutPrefix(url.href))?.[1];
    return id ? site.embed.replace('{id}', id) : null;
  },
};

/** "site.com/watch/{id}" becomes a pattern that picks the id out of a real link. */
function templateToPattern(template) {
  const [before, after] = withoutPrefix(template).split('{id}')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${before}([\\w.~-]+)${after.replace(/\/$/, '')}(?:[/?#&].*)?$`, 'i');
}

function withoutPrefix(address) {
  return address.replace(/^https?:\/\//i, '').replace(/^(www|m)\./i, '');
}

function isHost(url, host) {
  return url.hostname === host || url.hostname.endsWith(`.${host}`);
}

function toUrl(text) {
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
    return url.protocol === 'https:' ? url : null; // a secure page can't show insecure video
  } catch {
    return null;
  }
}

/**
 * Check what an admin typed. Returns { site } ready to save, or { error } to show them.
 *
 * For "embed", the admin gives two addresses with {id} where the video's own code goes:
 * the page people copy the link from, and the address of the site's embeddable player.
 */
export function validateSite({ name, kind, host, page, embed } = {}) {
  const label = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (!label || label.length > 30) return { error: 'Give the website a name of up to 30 letters.' };

  if (kind === 'file') {
    const url = toUrl(String(host ?? '').trim());
    if (!url || !isPublicName(url.hostname)) return { error: 'Type the website’s address, like videos.example.com.' };
    const clean = url.hostname.replace(/^www\./, '');
    return { site: { name: label, kind, host: clean, example: `https://${clean}/film.mp4` } };
  }

  if (kind === 'embed') {
    for (const [value, what] of [[page, 'page'], [embed, 'player']]) {
      const text = String(value ?? '').trim();
      const url = toUrl(text.replace('{id}', 'ID'));
      if (text.split('{id}').length !== 2) return { error: `Put {id} in the ${what} address, where the video’s own code goes.` };
      if (!/^https:\/\//i.test(text) || !url) return { error: `The ${what} address has to start with https://.` };
      if (url.hostname.includes('id') && new URL(text.replace('{id}', 'xx')).hostname !== url.hostname) {
        return { error: `In the ${what} address, {id} can’t be part of the website’s name.` };
      }
      if (!isPublicName(url.hostname) || url.username) return { error: `The ${what} address doesn’t look right.` };
    }
    return { site: { name: label, kind, page: page.trim(), embed: embed.trim(), example: page.trim().replace('{id}', '…') } };
  }

  return { error: 'Choose how the website gives you its videos.' };
}

/** A normal website name: not "localhost", not a bare number address. */
function isPublicName(hostname) {
  return /^([a-z0-9-]+\.)+[a-z][a-z0-9-]*$/i.test(hostname) && !/\.(local|localhost|internal)$/i.test(hostname);
}
