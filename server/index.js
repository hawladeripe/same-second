import { createApp } from './app.js';
import { createIceSource } from './ice.js';
import { createStore, Sites } from './sites.js';

const port = Number(process.env.PORT) || 3000;
const siteName = process.env.SITE_NAME || 'Same Second';
const getIceServers = createIceSource({
  keyId: process.env.CLOUDFLARE_TURN_KEY_ID,
  token: process.env.CLOUDFLARE_TURN_TOKEN,
});

const sites = new Sites(createStore());
await sites.load().catch((error) => {
  // The built-in websites still work, so don't keep everyone out over this.
  console.error('Could not read the list of added websites:', error.message);
});

const { server } = createApp({ siteName, getIceServers, sites, adminPassword: process.env.ADMIN_PASSWORD });

server.listen(port, () => {
  console.log(`${siteName} is running at http://localhost:${port}`);
});
