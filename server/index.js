import { createApp } from './app.js';

const port = Number(process.env.PORT) || 3000;
const { server } = createApp();

server.listen(port, () => {
  console.log(`Same Second is running at http://localhost:${port}`);
});
