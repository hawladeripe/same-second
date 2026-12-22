import { openOutside } from './outside.js';

/**
 * Ask a website whether its player or video file may be used in our page.
 * Returns { verdict: 'yes' | 'no' | 'unknown', message }.
 */
export async function checkAddress(address, kind, ownOrigin, options = {}) {
  let response;
  try {
    response = await openOutside(address, { ...options, headers: { Range: 'bytes=0-1' } });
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
