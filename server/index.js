import { createApp } from './app.js';

const port = Number(process.env.PORT) || 3000;
const siteName = process.env.SITE_NAME || 'Same Second';
const { server } = createApp({ siteName });

server.listen(port, () => {
  console.log(`${siteName} is running at http://localhost:${port}`);
});
