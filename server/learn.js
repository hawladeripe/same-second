import { BUILT_IN, isVideoFile, matchLink, validateSite } from '../shared/links.js';
import { openOutside } from './outside.js';

const LARGEST_PAGE = 2_000_000; // letters
const BY_HAND = 'You can still fill in the details below yourself.';

/**
 * Work out how a website shows its videos, from a link to one of them.
 *
 * Websites that want their videos shown elsewhere say so in their page, in tags made for
 * exactly that. Those tags are what a chat app reads to show a video under a link. We only
 * use what a website offers there, and never dig a player out of a page that doesn't offer one.
 *
 * Returns { site, address } with the player's address for this video, or { error }.
 */
export async function learnSite(link, options = {}) {
  const url = toUrl(String(link ?? '').trim());
  if (!url) return { error: 'Paste a full link to one video, starting with https://.' };
  if (isVideoFile(url.pathname)) return fileSite(url);

  let page;
  try {
    page = await read(url.href, 'text/html', options);
  } catch (error) {
    return { error: error.isRefused ? error.message : `The website didn’t let our server read that page. ${BY_HAND}` };
  }

  const tags = readTags(page.text);
  const name = shorten(tags.meta('og:site_name') ?? page.url.hostname.replace(/^www\./, ''));
  const offered = [...offeredInPage(tags, page), ...await offeredByOembed(tags, page, options)]
    .map((address) => toUrl(address, page.url)).filter(Boolean);
  const player = offered.find((address) => !isVideoFile(address.pathname) && !/\.m3u8$/i.test(address.pathname));

  if (player) {
    const builtIn = matchLink(player.href, BUILT_IN);
    if (builtIn) return { error: `That page shows a ${builtIn.site.name} video. Paste its ${builtIn.site.name} link in a room instead.` };
    // The link may use another code than the player does. The page's own address often has the right one.
    const own = toUrl(tags.meta('og:url') ?? tags.canonical ?? '', page.url);
    for (const from of [url, page.url, own]) {
      const templates = from && findTemplates(from, player);
      const { site } = templates ? validateSite({ name, kind: 'embed', ...templates }) : {};
      if (site) return { site, address: player.href };
    }
    return { error: 'This website offers a player, but its address has nothing in common with the video’s link. The app couldn’t find the player for other videos.' };
  }

  const file = offered.find((address) => isVideoFile(address.pathname));
  if (file) return fileSite(file, name);
  return { error: `This website doesn’t offer its player to other sites. If you see an “Embed” option under its “Share” button, copy the details from there into the form below. Without one, it can’t be added.` };
}

function fileSite(url, name = url.hostname) {
  const { site, error } = validateSite({ name: shorten(name), kind: 'file', host: url.hostname });
  return site ? { site, address: url.href } : { error };
}

// ---- What the page offers ----

function offeredInPage(tags, page) {
  const ofVideos = tags.data.filter((item) => /VideoObject|Movie|Episode|Clip/.test(String(item['@type'])));
  return [
    tags.meta('og:video:secure_url'), tags.meta('og:video:url'), tags.meta('og:video'), tags.meta('twitter:player'),
    ...ofVideos.map((item) => item.embedUrl), ...ofVideos.map((item) => item.contentUrl),
  ].filter((address) => typeof address === 'string' && address && address !== page.url.href);
}

/** oEmbed: the page names a second address, which answers with ready-made code for the player. */
async function offeredByOembed(tags, page, options) {
  const address = toUrl(tags.oembed ?? '', page.url);
  if (!address) return [];
  try {
    const { text } = await read(address.href, 'application/json', options);
    const { html } = JSON.parse(text);
    const source = /<iframe\b[^>]{0,2000}/i.exec(String(html ?? ''))?.[0];
    return source ? [attributes(source).src ?? ''] : [];
  } catch {
    return []; // an extra, so the page's own tags have to do
  }
}

function readTags(html) {
  const found = new Map();
  let canonical;
  let oembed;
  for (const [, kind, inner] of html.matchAll(/<(meta|link)\b([^<>]{0,4000})>/gi)) {
    const tag = attributes(inner);
    if (kind.toLowerCase() === 'meta') {
      const name = (tag.property ?? tag.name ?? '').toLowerCase();
      if (name && tag.content && !found.has(name)) found.set(name, tag.content);
    } else if (/json\+oembed/i.test(tag.type ?? '')) oembed ??= tag.href;
    else if (/^canonical$/i.test(tag.rel ?? '')) canonical ??= tag.href;
  }
  return { meta: (name) => found.get(name), canonical, oembed, data: readData(html) };
}

/** Search engines read a page's facts from blocks of JSON. Videos list their player there. */
function readData(html) {
  const items = [];
  let from = 0;
  while ((from = html.indexOf('application/ld+json', from)) !== -1) {
    const start = html.indexOf('>', from) + 1;
    const end = html.indexOf('</script', start);
    if (start === 0 || end === -1) break;
    try {
      const block = JSON.parse(html.slice(start, end));
      for (const item of [block, block?.['@graph']].flat()) if (item && typeof item === 'object') items.push(item);
    } catch { /* a broken block says nothing */ }
    from = end;
  }
  return items;
}

function attributes(text) {
  const result = {};
  for (const [, name, a, b, c] of text.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    result[name.toLowerCase()] ??= decode(a ?? b ?? c);
  }
  return result;
}

const LETTERS = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' };

function decode(text) {
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(amp|quot|apos|lt|gt));/gi, (all, hex, number, name) => {
    if (name) return LETTERS[name.toLowerCase()];
    const code = parseInt(hex ?? number, hex ? 16 : 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}

// ---- From one video to every video ----

/**
 * Compare a video's link with its player's address. The part they share is the video's own
 * code, so putting {id} there gives a rule that fits the website's other videos too.
 */
export function findTemplates(page, player) {
  const shared = parts(page)
    .filter((part) => isCode(part) && parts(page).filter((other) => other === part).length === 1)
    .filter((part) => parts(player).filter((other) => other === part).length === 1)
    .sort((a, b) => b.length - a.length)[0];
  if (!shared) return null;

  const inPath = page.pathname.split('/').includes(shared);
  const key = [...page.searchParams].find(([, value]) => value === shared)?.[0];
  return {
    page: page.origin + (inPath ? withId(page.pathname, shared) : `${page.pathname}?${key}={id}`),
    embed: player.origin + withId(player.pathname, shared) + withId(player.search, shared),
  };
}

function parts(url) {
  return [...url.pathname.split('/'), ...url.searchParams.values()].filter(Boolean);
}

/** "videos" or "embed" can also be in both. A code has a number, a capital or a dash, or is long. */
function isCode(part) {
  return /^[\w.~-]{2,}$/.test(part) && (/[\dA-Z_-]/.test(part) || part.length >= 12);
}

function withId(text, code) {
  const safe = code.replace(/[.~-]/g, '\\$&');
  return text.replace(new RegExp(`(?<=[/=])${safe}(?=[/&]|$)`), '{id}');
}

// ---- Helpers ----

async function read(address, type, options) {
  const response = await openOutside(address, { ...options, headers: { Accept: type, 'Accept-Language': 'en' } });
  if (response.status >= 400) throw new Error(`Status ${response.status}`);
  const decoder = new TextDecoder();
  let text = '';
  for await (const piece of response.body ?? []) {
    text += decoder.decode(piece, { stream: true });
    if (text.length > LARGEST_PAGE) break; // leaving the loop also stops the download
  }
  return { text, url: new URL(response.url || address) };
}

function toUrl(text, base) {
  try {
    const url = new URL(text, base);
    if (!text || !/^https?:$/.test(url.protocol)) return null;
    url.protocol = 'https:'; // a secure page can't show insecure video, and nearly every site has both
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

function shorten(name) {
  return name.replace(/\s+/g, ' ').trim().slice(0, 30).trim();
}
