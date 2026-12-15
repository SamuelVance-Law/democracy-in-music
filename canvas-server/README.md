# The standing canvas (server)

One shared Miro canvas for democracyinmusic.com. Anyone can join with a name and place one touch. The canvas and its registry of co-authors are kept by a single Cloudflare Durable Object, so it runs on Cloudflare's free plan, never sleeps and survives restarts and redeploys.

The pages that talk to it live in the site itself: `canvas.html` (the canvas), `keeper.html` (your controls) and `canvas-config.js` (the server's address).

## Putting it live, without installing anything

1. Upload this `canvas-server` folder to the site's GitHub repository, next to the HTML files. Do not upload a `.dev.vars` file if you ever make one; it holds a key.
2. In the Cloudflare dashboard go to **Workers & Pages**, choose to create a Worker by **importing a repository**, and pick the site's repository. Set the **root directory** (it may be labelled Path, under advanced settings) to `canvas-server`. Leave the build command empty and the deploy command as `npx wrangler deploy`. The Worker must be named `miro-canvas`, the name in `wrangler.jsonc`.
3. When it has deployed, open the Worker's **Settings**, find **Variables and Secrets**, and add a secret called `ADMIN_KEY` with a long random value. This is the keeper key. Without it the keeper page cannot do anything.
4. Copy the Worker's address (it looks like `https://miro-canvas.something.workers.dev`) into `canvas-config.js` in the site, and commit.
5. Open `canvas.html`. Then open `keeper.html` and enter the key.

From then on every push to the repository redeploys the Worker. The canvas and the names are stored separately from the code, so a redeploy does not touch them.

## What the keeper can do (`keeper.html`)

- **Title** the sitting.
- **Pause** the canvas: nobody can join or touch, everyone can still look and listen.
- **Remove a name.** That person's touch leaves the terrain with it.
- **Close the sitting.** It is kept as a finished piece, with its terrain, title and names, and an empty canvas opens where everyone may touch again. This cannot be undone.
- Download the manifest (JSON) or the credits (text).

A sitting lasts until you close it. There is no timer.

## The rules it keeps

- One touch per person, where "person" means one browser. A random id is kept in the browser's storage. Someone who clears it, or opens a private window, can join again. It is an honour system with guards on it.
- At most 40 new people an hour from one network address. That is enough for a classroom and tiring for a troll. To change it, add a variable `JOINS_PER_HOUR`. Addresses are counted in memory for an hour and never stored.
- Names are tidied on the way in: single spaces, no control characters, sixty characters at most.
- The grid is 64 by 24, the same as the single-player Miro.

## What is stored

For each person: the name they typed, the time they joined, the cell they touched, and their browser's random id. Nothing else. Names and touches are public. Removing a name deletes all of it.

## Free plan

At the time of writing Cloudflare's free plan allows 100,000 Durable Object requests a day and 100,000 stored rows written a day, and these reset at midnight UTC. A visit costs about one request and a touch writes about five rows. If a limit is ever reached the canvas stops accepting touches until the next day; it does not start charging. Check Cloudflare's pricing page for current numbers.

## Routes

| Route | What it is |
|---|---|
| `/ws` | The live connection the canvas page uses |
| `/state` | The canvas as it stands (JSON) |
| `/registry` | Names, newest first, in pages |
| `/sittings`, `/sitting/N` | Closed sittings |
| `/export/manifest`, `/export/credits` | Downloads for the open sitting |
| `/admin/...` | Keeper actions; need the key |
| `/healthz` | Answers `ok` |

## Working on it locally (optional)

```bash
npm install
printf 'ADMIN_KEY=test-key\nJOINS_PER_HOUR=100000\n' > .dev.vars
npm run dev          # serves on http://127.0.0.1:8787
CANVAS_URL=http://127.0.0.1:8787 npm test
```

The tests add names, remove them and close sittings, so only ever point them at a local server. `LOAD=1000 npm test` raises the crowd. To try the pages against a local server, open `canvas.html?server=http://127.0.0.1:8787`.
