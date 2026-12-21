# Same Second

Watch YouTube with other people, in sync. Open a room, send the link, press play once and it plays for everyone.

Node, WebSockets and plain JavaScript. No framework, no build step, no database.

## Run it

Needs Node 20 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000, start a room, then open the invite link in a second browser window.

`npm run dev` restarts the server when you change a file. `npm test` runs the tests.

To show a different site name, set the `SITE_NAME` environment variable.

## How the sync works

**1. The video never goes through the server.** Each browser loads it from YouTube. The server only sends small messages like "playing since this moment, from 1:15".

**2. The server owns the time.** The room stores `{ playing, position, updatedAt }`. Everyone works out the current position from that:

```
position now = position + (server time now - updatedAt)
```

So someone who joins 20 minutes late needs no special handling.

**3. Clocks are corrected.** Two computers can disagree by seconds. Each browser pings the server, assumes the reply took half the round trip, and keeps the offset from its fastest ping.

**4. Drift is fixed gently.** Twice a second each browser compares its player with the room:

| Distance from the room | What happens |
| --- | --- |
| Under 0.2 s | Nothing |
| 0.2 to 2 s | Plays at 1.25× or 0.75× until it lines up |
| Over 2 s | Jumps |

Jumping for small gaps would make the video buffer again, which causes more drift and another jump.

**5. Echoes are ignored.** YouTube reports "paused" the same way whether a person or our code paused it. Pass every event on, and two browsers answer each other forever. An event only counts as a person's choice when it disagrees with the room and our code did not just cause it. See `public/player.js`.

## Where things are

```
server/index.js        starts the server
server/app.js          HTTP, WebSocket messages, rooms opening and closing
server/room.js         one room: people, playback, chat
shared/sync.js         the sync maths, used by the server, the browser and the tests
public/player.js       keeps one YouTube player in step with the room
public/connection.js   reconnecting and clock correction
public/people.js       the list of people and their drift
public/fullscreen.js   full screen, turned sideways on phones
public/app.js          the page: forms, controls, chat
test/                  tests for the maths and the server
```

Start with `shared/sync.js`, then `server/room.js`, then `public/player.js`.

## Put it online

Any host that runs Node and allows WebSockets will do. On Render:

1. Push the project to GitHub.
2. Create a Web Service from the repository.
3. Build command `npm install`, start command `npm start`.

Render's free plan sleeps after 15 minutes without traffic and takes about a minute to wake. Rooms are kept in memory, so they are lost when it sleeps. The invite link still works, but the room starts empty.

## Known limits

- Some videos don't allow playing on other sites. The page says so when that happens.
- YouTube may show ads to one person and not another. That person catches up afterwards.
- YouTube's own controls are hidden so that every jump goes through the room. That also hides its captions and quality menus.
- Anyone with the link can join and control the video.
- One server process only. Running several would need shared storage such as Redis.

## Ideas for what to build next

Roughly from easiest to hardest:

1. A queue of videos that plays the next one automatically
2. A switch that lets only the host control the video
3. Captions and quality buttons
4. Rooms that survive a restart, using Redis or SQLite
5. Voice chat with WebRTC

## Credits

Fonts: Shrikhand and Hind Siliguri, both under the SIL Open Font License. The licences are in `public/fonts`.
