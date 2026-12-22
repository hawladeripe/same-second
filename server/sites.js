import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { BUILT_IN, validateSite } from '../shared/links.js';

const MAX_SITES = 100;

/** The websites admins have added, on top of the built-in ones. */
export class Sites {
  constructor(store) {
    this.store = store;
    this.added = [];
  }

  async load() {
    const saved = await this.store.read();
    // Check again what we read, in case someone edited it by hand.
    this.added = (Array.isArray(saved) ? saved : []).flatMap((entry) => {
      const { site } = validateSite(entry ?? {});
      return site && typeof entry.id === 'string' ? [{ id: entry.id, ...site }] : [];
    });
  }

  all() {
    return [...BUILT_IN, ...this.added];
  }

  /** Returns { site } or { error }. */
  async add(input) {
    const { site, error } = validateSite(input);
    if (error) return { error };
    if (this.added.length >= MAX_SITES) return { error: `The list is full. It holds ${MAX_SITES} websites.` };
    if (this.all().some((other) => other.name.toLowerCase() === site.name.toLowerCase())) {
      return { error: `${site.name} is already in the list.` };
    }
    const entry = { id: randomUUID(), ...site };
    await this.save([...this.added, entry]);
    return { site: entry };
  }

  async remove(id) {
    await this.save(this.added.filter((site) => site.id !== id));
  }

  /** Save first. If that fails, the list stays as it was, and the admin is told. */
  async save(list) {
    await this.store.write(list);
    this.added = list;
  }
}

/**
 * Where the list is kept. Free hosting often wipes its disk on every restart, so there are
 * two choices: a file, or a small free online database (Upstash Redis).
 */
export function createStore(env = process.env, fetch = globalThis.fetch) {
  const { UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: token } = env;
  if (url && token) return createOnlineStore(url, token, fetch);
  return createFileStore(env.DATA_FILE ?? path.join(import.meta.dirname, '..', 'data', 'sites.json'), {
    isLasting: !env.RENDER,
  });
}

export function createFileStore(file, { isLasting = true } = {}) {
  return {
    isLasting,
    async read() {
      try {
        return JSON.parse(await readFile(file, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
    },
    async write(list) {
      await mkdir(path.dirname(file), { recursive: true });
      // Write next to it and swap, so a crash halfway never leaves half a file.
      await writeFile(`${file}.new`, JSON.stringify(list, null, 2));
      await rename(`${file}.new`, file);
    },
  };
}

function createOnlineStore(url, token, fetch) {
  const KEY = 'watch-together:sites';
  async function run(...command) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`The database answered ${response.status}`);
    return (await response.json()).result;
  }
  return {
    isLasting: true,
    read: async () => JSON.parse((await run('GET', KEY)) ?? '[]'),
    write: (list) => run('SET', KEY, JSON.stringify(list)),
  };
}
