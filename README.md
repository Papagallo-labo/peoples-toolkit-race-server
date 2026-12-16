# People's Toolkit Race Server

A tiny free server for the **People's Toolkit Online** sketch. Friends anywhere in the world join the same room code, stage their cars, race their own machines, and see one live leaderboard and time slips. Anyone can also watch from a web page.

Written with AI and inputs by **Pappagallo Labo**. Free for anyone to use, copy, modify and share under the MIT licence.

The server runs staging, the Christmas tree (sportsman or pro), the dial-your-own handicap start and the winner. Each board times its own run from its white-line pulses (reaction time, 60 ft, 1/8, 1/4, elapsed time, trap speed) and sends its time slip when it finishes. Nothing is saved: rooms live in memory and disappear when empty.

## Files

| File | What it is |
|---|---|
| `server.js` | The race server (Node.js and the `ws` library) |
| `public/index.html` | The watch page, served at the server's main address |
| `package.json` | Tells Render what to install and how to start |
| `test.js` | Optional test: plays races against the server |

## Guard rails

- Room codes are 3 to 8 letters or numbers. Names are cleaned to letters, numbers, space, dot, dash and underscore (16 characters max).
- Limits: 200 rooms, 8 racers and 30 viewers per room, 400 connections in total, 10 per address.
- Messages are text only, 512 bytes at most, and rate limited. Floods are disconnected.
- A connection that never joins a room is closed. Dead connections are swept out every 30 seconds.
- Only staging state, distance, speed, dial-in time and a time slip are accepted. Impossible jumps and impossible times (faster than 40 m/s) are ignored.
- Leaving the stage line before your own green is a **red light** and you lose that run.
- A racer who is not staged within 60 seconds sits that run out. Someone who joins mid-run sits that run out.
- **Dial your own:** the slower dial gets the tree first. Running quicker than your dial is a breakout. The winner is the first across the line without a breakout; if everyone broke out, the smallest breakout wins. Red light always loses.
- Times come from each racer's own board, so this is for fun and not tamper-proof.
- Watch-only viewers can never start a race or send data.

## Run it on your own computer

You need [Node.js](https://nodejs.org) 18 or newer.

```
npm install
npm start      # listens on port 10000 (or the PORT variable)
npm test       # optional: runs the protocol tests
```

Open `http://localhost:10000` to see the watch page.

## Put it on GitHub

1. On github.com press **+ > New repository**. Name it `peoples-toolkit-race-server`, choose **Public**, and press **Create repository**.
2. Press **uploading an existing file**. Drag in `server.js`, `package.json`, `README.md`, `LICENSE` and the `public` folder (it must keep `index.html` inside `public`). Press **Commit changes**.
   - On a phone: **Add file > Create new file**, type the name (for example `public/index.html`), paste the contents, and commit. Repeat for each file.
3. Do **not** upload a `node_modules` folder.

## Deploy on Render (free)

1. Sign in at render.com with GitHub. Press **New > Web Service**, choose **Git Provider**, and pick your `peoples-toolkit-race-server` repository.
2. Fill in the form:
   - **Name:** `peoples-toolkit-race` (the name becomes part of your address)
   - **Region:** the one closest to most racers
   - **Branch:** `main`
   - **Language:** Node
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Instance type:** Free
3. Press **Create Web Service** and wait until it says **Live**.
4. Copy the address shown at the top, for example `peoples-toolkit-race.onrender.com`. If the name was taken, Render adds extra letters, so always copy the real one. Open it in a browser: you should see the **People's Toolkit Online Race** watch page.
5. In the sketch, set `RACE_HOST` to that address with no `https://` and no trailing slash, then upload the sketch again.
6. Optional: in the service **Settings**, set **Health Check Path** to `/health`.

Updating later: change a file on GitHub and press **Commit**. Render redeploys by itself. When you upgrade from version 1 to 2 of this server, replace `server.js` **and** `public/index.html` together, because the sketch and the server must be the same version.

### Free tier behaviour

- A free service goes to sleep after 15 minutes without traffic. The next connection wakes it, which takes about a minute. The first racer to join may need to wait, and the page shows "Connecting..." until it is ready.
- Free services get 750 hours per month. A sleeping service uses none.
- WebSockets work on the free tier.

## Watching a race

Open your server address in any browser, type the room code, and press **Watch**. You can also share a link such as `https://peoples-toolkit-race.onrender.com/#RACE1`.

## Moving from an older version

Create a **new** repository and a **new** Render service with the new names, point the sketch at the new address, then delete the old service and repository once everyone has switched.

## Licence

MIT. See `LICENSE`. Copyright (c) 2026 Pappagallo Labo
