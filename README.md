# Same Second

Watch videos with other people, in sync: YouTube, Vimeo, the Internet Archive, and any website you add. Open a room, send the link, press play once and it plays for everyone. Talk over it with voice chat, or share a browser tab to watch something else.

Node, WebSockets and plain JavaScript. No framework, no build step, no database.

## Run it

Needs Node 20.11 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000, start a room, then open the invite link in a second browser window.

`npm run dev` restarts the server when you change a file. `npm test` runs the tests.

To show a different site name, set the `SITE_NAME` environment variable.

## How the sync works

**1. The video never goes through the server.** Each browser loads it from the website it is on. The server only sends small messages like "playing since this moment, from 1:15".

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

**5. Echoes are ignored.** Players report "paused" the same way whether a person or our code paused it. Pass every event on, and two browsers answer each other forever. An event only counts as a person's choice when it disagrees with the room and our code did not just cause it. See `public/player.js`.

## Which websites work

| | In sync | Why |
| --- | --- | --- |
| YouTube, Vimeo | Yes | They offer an official way to control their player |
| Internet Archive | Yes | The server looks up the video file behind a page |
| Websites with video files (.mp4) | Yes | The browser plays the file itself |
| Websites with an embed player | No | We can show it, but not control it |
| Netflix and other paid services | Never | They block it on purpose |

Every kind has its own small player in `public/players`, and they all offer the same things. That is why the sync code doesn't need to know which website it is playing. People can only load links from listed websites, so nobody can put a random address on everyone's screen.

### The admin page

Admins add and remove websites at `/admin`. It is off until you set `ADMIN_PASSWORD` (at least 10 characters).

To add a website, paste a link to one of its videos. The app works out the rest:

1. The server reads that page and looks for the player the website offers to others. Websites publish it in Open Graph tags, in JSON-LD or through oEmbed, which is also how chat apps show a video under a link.
2. The video's own code is the part that its link and its player's address share. Replacing it with `{id}` gives a rule for every video on that website.
3. The server asks the website whether its player may be shown here, and the page shows a preview.

The app only uses a player that the website offers. It never digs one out of a page that doesn't offer it. If a website can't be learned this way, the details can be typed in by hand. See `server/learn.js`.

The list is kept in `data/sites.json`. Free hosting often wipes its disk on every restart. To keep the list there, create a free Redis database at [upstash.com](https://upstash.com) and set `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN`.

## How voice and tab sharing work

Voice and shared tabs go directly from browser to browser with WebRTC. The server only introduces people: it passes short messages between two browsers until they can reach each other.

- **Everyone connects to everyone.** That keeps the server free, but the work grows with each person. Voice is limited to 8 people. Whoever shares a tab uploads one copy per viewer, so about 5 viewers is comfortable on a normal home connection.
- **The server's list decides.** Pressing "Join voice" or "Share a tab" only asks. Sound flows once the list says so, which is why two people can't end up sharing at once.
- **One side leads each introduction.** The usual WebRTC recipe lets both sides send an offer and withdraws one if they cross. In testing, Chrome sometimes never connected after that. Here the other side asks for its turn, so offers never cross. See `negotiate()` in `public/peers.js`.
- **A shared tab is live, not synced.** Everyone sees what the sharer sees, a moment later. Only the sharer can pause it.

Some networks, mobile data especially, block direct connections. A relay fixes that. Cloudflare has one with a free monthly allowance: create a TURN key in its dashboard under Realtime, then set `CLOUDFLARE_TURN_KEY_ID` and `CLOUDFLARE_TURN_TOKEN`.

## Keeping strangers and bots out

- **Every room has a host**, the person who opened it. The host can remove someone, which also blocks them, and can allow them back. If the host is gone for two minutes, the person who has been there longest takes over.
- **A room can be private.** The host sees a 6-digit code that lets one person in and then changes. Five wrong codes and that visitor has to wait 10 minutes. The host can switch this on or off at any time, and people already inside stay.
- **Being the host is proven, not claimed.** Everyone who gets in receives a secret key that only their browser tab has. The server checks it for every host command.
- **Blocking uses three things:** that key, a random number in the browser, and the network address. If a blocked person shares a network with the host, the address is left out, so a family isn't locked out together.
- **Everything is counted.** Connections, new rooms, wrong codes, chat messages and button presses all have limits per person or per address. See `server/limits.js`.

A determined person can still get into an open room again with a new browser on a new network. Making the room private stops that.

## Where things are

```
server/index.js        starts the server
server/app.js          HTTP, WebSocket messages, rooms opening and closing
server/room.js         one room: people, playback, chat, who is talking or sharing
server/door.js         who may come in: the host, one-time codes, blocking
server/limits.js       limits against bots
server/admin.js        login and requests of the admin page
server/sites.js        the list of websites, and where it is kept
server/learn.js        works out a new website from a link to one of its videos
server/check.js        asks a website whether it may be shown here
server/outside.js      opens addresses from admins, public websites only
server/archive.js      finds the video file behind an Internet Archive page
server/ice.js          how browsers find each other, and the optional relay
shared/sync.js         the sync maths, used by the server, the browser and the tests
shared/links.js        recognises links, and checks new websites
public/player.js       keeps one player in step with the room
public/players/        one player per kind of website
public/admin.js        the admin page
public/connection.js   reconnecting and clock correction
public/store.js        small things the browser remembers
public/people.js       the list of people and their drift
public/live.js         voice chat and tab sharing
public/peers.js        the direct connections behind them
public/fullscreen.js   full screen, turned sideways on phones
public/app.js          the page: forms, controls, chat
test/                  tests for the maths, the server, the voice setup and breaking in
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
- Some Vimeo videos can't change speed. For those, small gaps stay and bigger ones are fixed by jumping.
- YouTube may show ads to one person and not another. That person catches up afterwards.
- YouTube's own controls are hidden so that every jump goes through the room. That also hides its captions and quality menus.
- In an open room, anyone with the link can join. Everyone in a room can control the video.
- Sharing a tab with sound needs Chrome or Edge on a computer. Phones can watch and talk, but not share.
- Netflix and other protected sites show a black picture when shared.
- People who are connected for voice or sharing can find out each other's IP address. That is how direct connections work.
- One server process only. Running several would need shared storage such as Redis.

## Ideas for what to build next

Roughly from easiest to hardest:

1. A queue of videos that plays the next one automatically
2. A switch that lets only the host control the video
3. Captions and quality buttons
4. Rooms that survive a restart, using Redis or SQLite
5. Streams in the .m3u8 format, with hls.js

## Credits

Font: Anek Bangla, under the SIL Open Font License. The licence is in `public/fonts`. It covers Bengali as well as Latin letters.
