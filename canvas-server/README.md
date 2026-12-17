# The standing canvas (server)

One shared Miro canvas for democracyinmusic.com. Anyone can join with a name and an email and place one touch. The canvas and its registry of co-authors are kept by a single Cloudflare Durable Object, so it runs on Cloudflare's free plan, never sleeps and survives restarts and redeploys.

The pages that talk to it live in the site itself: `canvas.html` (the canvas), `steward.html` (your controls) and `canvas-config.js` (the server's address).

## Putting it live, without installing anything

1. Upload this `canvas-server` folder to the site's GitHub repository, next to the HTML files. Do not upload a `.dev.vars` file if you ever make one; it holds a key.
2. In the Cloudflare dashboard go to **Workers & Pages**, choose to create a Worker by **importing a repository**, and pick the site's repository. Set the **root directory** (it may be labelled Path, under advanced settings) to `canvas-server`. Leave the build command empty and the deploy command as `npx wrangler deploy`. The Worker must be named `miro-canvas`, the name in `wrangler.jsonc`.
3. When it has deployed, open the Worker's **Settings**, find **Variables and Secrets**, and add a secret called `ADMIN_KEY` with a long random value. This is the steward key. Without it the steward page cannot do anything.
4. Copy the Worker's address (it looks like `https://miro-canvas.something.workers.dev`) into `canvas-config.js` in the site, and commit.
5. Open `canvas.html`. Then open `steward.html` and enter the key.

From then on every push to the repository redeploys the Worker. The canvas and the names are stored separately from the code, so a redeploy does not touch them.

## What the steward can do (`steward.html`)

- **Title** the sitting.
- **Pause** the canvas: nobody can join or touch, everyone can still look and listen.
- **Remove a name.** That person's touch leaves the terrain with it, and so do their email and claim code.
- **See the emails**, which nobody else can, and download them as a contact list for any sitting.
- **Confirm an email by hand**, for someone whose link never arrived. It is beside their address once the emails are shown.
- **Check a claim code.** If someone says a mark is theirs, they give you their code and the page tells you whose it is.
- **Close the sitting.** It is kept as a finished piece, with its terrain, title and names, and an empty canvas opens where everyone may touch again. This cannot be undone.
- Download the manifest (JSON) or the credits (text), for the open sitting or a closed one.

A sitting lasts until you close it. There is no timer.

## The rules it keeps

- One touch per person. A random id is kept in the browser's storage, so one browser is one person. Someone who clears it, or opens a private window, can join again, but once emails are confirmed (below) they need another mailbox to place another touch.
- At most 40 new people an hour from one network address. That is enough for a classroom and tiring for a troll. To change it, add `"JOINS_PER_HOUR": "100"` to `vars` in `wrangler.jsonc`. Addresses are counted in memory for an hour and never stored.
- Names are tidied on the way in: single spaces, no control characters, sixty characters at most.
- The grid is 64 by 24, the same as the single-player Miro.

## The name of the work, and the terms

Each sitting makes one work. The works are numbered in order: Standing Canvas No. 1, No. 2, and so on. The number is the sitting's number, and a title given on the steward page is added to it, not put in its place.

The join card shows the terms a person agrees to by joining. They come from the server (`TERMS_BY_VERSION` in `src/worker.js`), so the page, the manifest and the record always carry the same text:

> By joining, you agree to these terms. Once you lock in a touch, you are one of the co-authors of Standing Canvas No. 1. Anyone may share and reuse the finished work non-commercially, with credit to "the co-authors of Standing Canvas No. 1". Commercial use needs the agreement of the steward, Samuel Vance-Law or a successor he names, given on behalf of all co-authors. Any money* it brings is divided equally among the co-authors of that work.

- A co-author is someone who has locked in a touch. Joining alone does not make one: a person who joins and never locks in a touch is not counted, is not on the public list, and is not in the manifest or the credits. The steward's contact list still shows everyone who joined.
- Version 1 of the terms called the steward "the keeper". It was live for a short time, so its words are kept as they were. The old page address, `keeper.html`, sends people on to `steward.html`.
- The version of the terms a person was shown is kept with their name. It is in the manifest, in the steward's contact list, and on their receipt.
- A page loaded before there were terms cannot join: it is told to reload, so nobody joins without having seen them.
- The join card carries the short text, with a footnote on the word "money". The manual carries the rest under "The terms": what counts as money, that the steward takes no fee, tax, small shares and unclaimed shares. Both come from the server and both are part of what a person agrees to.
- To change the terms, add a new entry to `TERMS_BY_VERSION` and raise `TERMS_VERSION`. Never edit an entry that is already there: every version anyone could have agreed to must stay word for word.
- Someone who has agreed to an earlier version but not yet locked in a touch is shown the current terms and must agree to them first. Someone whose touch is already locked in keeps the version they agreed to; their receipt prints that version's words, and the manifest lists every version that someone on the work agreed to.
- Anyone who joined before there were terms has no version on their line. The contact list says so, and they would need to agree some other way.

These terms were not written by a lawyer. Have one read them before anything rests on them.

## What is stored

For each person: the name they typed, their email and whether it has been confirmed, the time they joined, the cell they touched and when, their browser's random id, the fingerprint of their claim code, and the version of the terms they were shown. Nothing else. Removing a name deletes all of it.

Names and touches are public. The email is private. It is asked for so that a co-author can be reached about the work, and it is only ever sent to the steward routes, which need the key. It is not in the registry, the manifest, the credits or anything other visitors are sent.

## Confirming emails

When the Worker has a secret called `RESEND_API_KEY`, an email has to be confirmed before a touch can be locked in. Without the secret nothing is sent and nothing has to be confirmed.

- Joining sends one email with a link, through [Resend](https://resend.com). The email carries nothing a stranger typed, only the link. The address passes through Resend on its way, and is not stored anywhere else.
- People can try spots straight away. LOCK IT IN becomes available when the link has been followed, on any device, and the open page hears of it at once.
- One mailbox, one touch in a sitting. The same address written another way counts as the same mailbox: capitals are ignored, a `+tag` is dropped, and so are Gmail's dots.
- Someone who confirmed an address from a browser is not asked again in later sittings from that browser.
- RESEND on the page sends a new link, which replaces the old one. There is a minute between two emails to one person, at most 5 to one person in a sitting, and at most 3 a day to any one address whoever asks, so the canvas cannot be used to pester somebody.
- At most 90 confirmation emails go out in 24 hours, because Resend's free plan stops at 100 a day. When that is reached people can still join and try spots, and are told to press RESEND tomorrow. On a paid Resend plan, raise it with `"MAILS_PER_DAY": "2000"` in `vars`.
- The sender, the reply address and the site the link points to are `MAIL_FROM`, `MAIL_REPLY_TO` and `SITE_URL` in `vars` in `wrangler.jsonc`. The sender's domain has to be verified in Resend.

To set it up: verify the domain in Resend, create an API key with sending access only, and add it to the Worker as a secret called `RESEND_API_KEY` (Settings, Variables and Secrets, type Secret). The key never goes in this repository.

## Claim codes

When someone joins, their browser makes up a sixteen-character code and sends the server only its SHA-256 fingerprint. Once their touch is placed the page shows them the code and asks them to keep it. The server never sees the code itself, so it cannot show it again or make one up for somebody.

The fingerprint is public. It sits beside each name in the manifest, which means a kept copy of the manifest can settle a claim without the server: take the code in capitals with the dashes removed, put `dim-canvas:` in front of it, and the SHA-256 of that text should be the fingerprint on that person's line. The steward page does this check for you.

A code proves that whoever holds it placed that mark. It does not say who they are. That is what the email is for.

## Free plan

At the time of writing Cloudflare's free plan allows 100,000 Durable Object requests a day and 100,000 stored rows written a day, and these reset at midnight UTC. A visit costs about one request and a touch writes about five rows. If a limit is ever reached the canvas stops accepting touches until the next day; it does not start charging. Check Cloudflare's pricing page for current numbers.

## Routes

| Route | What it is |
|---|---|
| `/ws` | The live connection the canvas page uses |
| `/state` | The canvas as it stands (JSON) |
| `/registry` | Names, newest first, in pages |
| `/sittings`, `/sitting/N` | Closed sittings |
| `/export/manifest`, `/export/credits` | Downloads for the open sitting, or a closed one with `?sitting=N` |
| `/confirm` | Where the link in the confirmation email ends up (the page posts the token here) |
| `/admin/...` | Steward actions; need the key. `/admin/people` lists everyone who joined (the public registry lists only co-authors), `/admin/contacts` lists the emails, `/admin/verify` checks a claim code and `/admin/confirm` confirms an email by hand |
| `/healthz` | Answers `ok` |

## Working on it locally (optional)

```bash
npm install
printf 'ADMIN_KEY=test-key\nJOINS_PER_HOUR=100000\n' > .dev.vars
npm run dev          # serves on http://127.0.0.1:8787
CANVAS_URL=http://127.0.0.1:8787 npm test
```

The tests add names, remove them and close sittings, so only ever point them at a local server. `LOAD=1000 npm test` raises the crowd.

The email confirmation has its own tests, which send no real email. `npm run dev:mail` starts a second local server on port 8788 that hands its emails to port 8799, and `npm run test:mail` stands in for the sending service on that port and reads them. To try the pages against a local server, open `canvas.html?server=http://127.0.0.1:8787`.
