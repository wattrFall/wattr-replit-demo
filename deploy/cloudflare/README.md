# Tester environment

An invite-only copy of the cockpit with sample data, at `staging.usewattr.com` and later `app.usewattr.com`. The link opens a public front page. **Log in** there leads to Cloudflare, which asks for an emailed code before any of the app loads. The app runs in one container, and Neon holds the database. Everything testers add is erased at 03:00 (UTC+8).

## Before the first setup

1. **Neon** (free): create a project in Singapore, choose **Connect**, show the password and copy the address. It must be a new, empty database, because this environment erases it every night.
2. **Cloudflare**, on the account that manages `usewattr.com`: switch on Workers Paid ($5 a month) and Zero Trust (Free plan).
3. **This Mac**: open Docker Desktop, with about 1.5 GB of disk space free.

## Commands

Run these from the project folder.

| Command | What it does |
| --- | --- |
| `npm run tester -- setup you@example.com` | Creates everything and puts staging online for one address. Safe to run again, and also how to publish a new version. |
| `npm run tester -- invite ann@example.com` | Lets someone in. Sends no email. |
| `npm run tester -- revoke ann@example.com` | Takes them off the list and ends their open sessions. |
| `npm run tester -- list` | Shows who is invited. |
| `npm run tester -- check` | Confirms the front page opens, and that strangers and made-up credentials are refused everywhere else. |
| `npm run tester -- connect app.usewattr.com` | Serves the real address too, after checking staging. |
| `npm run tester -- offline` | Removes every public address and deletes nothing else. |

Setup uploads the app with no public address, puts the gate on, adds the address, and only then opens the front page. If the front page does not open, or the check after it finds anything wrong, setup puts every path back behind sign-in. The default `workers.dev` and preview addresses are always off.

## What is public

Only these exact paths, listed in `src/public-paths.ts`:

| Path | What it is |
| --- | --- |
| `/`, `/how-it-works` | One small HTML page |
| `/welcome/app.js`, `/welcome/app.css`, `/welcome/icon.png` | That page's script, styles and icon |

- **Cloudflare Access** covers the whole Worker, and lets these paths through without a code. There are no wildcards.
- **The Worker** answers them itself, from files built into it, and only for GET and HEAD. A stranger never wakes the container or the database. Any other spelling of these paths is refused.
- **The build** (`scripts/build-tester-welcome.ts`) makes the page on its own from the app's front page components, and fails if any of the app's code or addresses are in it.

Everything else needs a signed-in, invited person, and the server checks their token again. To make another path public, add it to the list and to the build, then run setup.

## Going back

- **Now, without a deploy:** in Cloudflare, open Zero Trust, Access, Applications, **Wattr testers**, and delete the public path rules. The whole address asks for a code again, and Log in still works after it. `check` reports the front page as closed until setup runs again.
- **To the version before the front page was public:** check out that commit and run `setup`. It writes the gate without the public paths before it uploads anything.
- **Everything off:** `npm run tester -- offline`.

## Test by hand before sharing a link

`check` cannot read emailed codes, so these need a person:

1. The link opens the front page without a code. **Log in** asks for one, and your invited address gets in, on a phone.
2. A different address does not. Cloudflare still says a code was sent, but none arrives.
3. Invite a second address of yours, sign in, then revoke it. The open page closes within about a minute, and signing in again fails.

## Where it runs

The server and the database must be close together, because each page waits for several round trips between them. Both belong in Singapore.

- **Check the database.** `setup` reads its region from the address and warns if it is not Singapore. In Neon's **Connect** box, the region is the part before `.aws.neon.tech`: Singapore is `ap-southeast-1`. A Neon project cannot be moved; create a new one instead.
- **Check the server.** In Cloudflare, open **Workers & Pages**, **wattr-tester**, **Logs**. Each start says where the container runs and how long one database round trip takes. Under 10 ms is beside the database, and 100 ms or more is another continent. Browser developer tools show the same per request, as `Server-Timing` under **Network**.
- **Move it.** Change `HOME` in `src/index.ts`, with a new `name` as well as a new `locationHint`, set `FORMER` to the old name, set `constraints` in `cloudflare.config.ts`, and run `setup`. Cloudflare treats the hint as a preference, and may pick another place in the same region.
- **Go back.** Publish the earlier version with `setup`. For up to 10 minutes the page may say it is waking, until the container at the other place goes to sleep. The database is not affected.

## What is turned off

Usage tracking, feedback, file uploads, Slack and Teams, and the model behind Ask Wattr. Testers can never become admin or owner. Messages are encrypted at rest, not end to end.

## Private files

`.secrets` (database address and keys) and `.state.json` stay on this Mac and out of Git. Losing `.secrets` is recoverable: run setup again with the Neon address.
