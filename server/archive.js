const LOOKS_LIKE_VIDEO = /\.(mp4|m4v)$/i;
// The Archive makes several versions of each film. These play in every browser, best first.
const FORMATS = [/^h\.264$/i, /h\.264/i, /mpeg4/i];

/**
 * Turn an Internet Archive page into the address of its video file.
 * `id` is "item" or "item/file.mp4". Returns { url, title }, or null when there is no video.
 */
export async function findArchiveVideo(id, fetch = globalThis.fetch) {
  const [item, ...rest] = id.split('/');
  const wanted = decodeURIComponent(rest.join('/'));
  const response = await fetch(`https://archive.org/metadata/${encodeURIComponent(item)}`, {
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`The Internet Archive answered ${response.status}`);
  const { files = [], metadata = {} } = await response.json();

  const videos = files.filter((file) => LOOKS_LIKE_VIDEO.test(file.name) && file.private !== 'true');
  const file = wanted ? videos.find((video) => video.name === wanted) : pickBest(videos);
  if (!file) return null;
  const address = file.name.split('/').map(encodeURIComponent).join('/');
  const title = [metadata.title].flat()[0];
  return { url: `https://archive.org/download/${encodeURIComponent(item)}/${address}`, title: title ? String(title) : null };
}

function pickBest(videos) {
  const rank = (file) => {
    const index = FORMATS.findIndex((format) => format.test(file.format ?? ''));
    return index === -1 ? FORMATS.length : index;
  };
  return [...videos].sort((a, b) => rank(a) - rank(b) || Number(b.size ?? 0) - Number(a.size ?? 0))[0];
}
