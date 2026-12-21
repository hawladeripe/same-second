import { createApp } from './app.js';
import { createIceSource } from './ice.js';

const port = Number(process.env.PORT) || 3000;
const siteName = process.env.SITE_NAME || 'Same Second';
const getIceServers = createIceSource({
  keyId: process.env.CLOUDFLARE_TURN_KEY_ID,
  token: process.env.CLOUDFLARE_TURN_TOKEN,
});
const { server } = createApp({ siteName, getIceServers });

server.listen(port, () => {
  console.log(`${siteName} is running at http://localhost:${port}`);
});
