# PASEL review service

Receives analyses from engineers' phones, re-runs the PASEL engine itself, and lets the board of directors approve or deny each one. Directors use a review page on the same address.

Terms: the **service** is this program on the server. The **engine** is `pasel-engine.js`, the calculation file. The **app** is the phone program. The **review page** is what directors open in a browser.

Step-by-step setup (GitHub, Railway, email, the `review.pasel-liberia.org` address): open **`deploy-guide.html`**.

## What happens to a submission

1. The phone sends its **inputs** (not results) with the engineer's personal phone key.
2. The service runs the engine itself on those inputs. Anything the phone says about results is ignored. If the engine reports any error, the whole submission is refused and the engineer gets the engine's list of what to fix.
3. Inputs, results, both fingerprints (SHA-256), the engine version and the engine file's fingerprint are stored. Each submission shows which engineer's key sent it.
4. Directors sign in with their personal key **and** an emailed six-digit code, read the result, and vote **approve** or **deny**. A deny needs a written reason (10+ characters). A vote cannot be changed.
5. **More than half of the current board decides** (two of three; three of four; and so on). Only directors who are on the board now count. The decision is then locked.
6. Until a director has voted, they see only "N of M have voted, K needed", not how others voted (set `PASEL_BLIND_VOTING=0` to turn this off).
7. Every step is written to a chained, sealed audit log. The audit page and the admin page re-check it from the start.

## Files

| File | What it does |
|---|---|
| `server.js` | The web server and all the routes. Start here. |
| `config.js` | Reads the settings (below) and refuses to start with a clear list when something is missing. |
| `rules.js` | The majority rule, with no database and no clock, so it can be tested exhaustively. |
| `keys.js`, `limiter.js` | Key creation and checking, sign-in attempt limits. |
| `auth.js` | Director sign-in: key + emailed code, sessions, the anti-forgery code. |
| `people.js` | Directors and engineers: add, remove, new key, revoke; re-counts open submissions when the board changes. |
| `submissions.js` | Intake, the director views, voting. |
| `store.js` | The database (one SQLite file) and the audit log. |
| `integrity.js` | The full re-check of the record. |
| `runner.js`, `engine-worker.js`, `pasel-engine.js` | Runs the engine in a separate thread with a time limit. |
| `mailer.js` | Sends the sign-in code through Resend (a mail-sending service). |
| `exporter.js` | The backup file (no keys, no hashes of keys, no sessions). |
| `pasel-admin.js` | Command-line version of the admin page (`npm run admin -- help`). |
| `send-test.js` | Sends one test analysis, as the app will. |
| `public/` | The review page and the admin page. |
| `test/` | The tests (below). |
| `deploy-guide.html` | The tick-box setup guide. |

No packages are installed: the service uses only what Node itself provides. It needs **Node 22.13 or newer** (`node:sqlite`).

## Settings (environment variables, set in Railway)

| Name | Needed | What it does |
|---|---|---|
| `PASEL_ENV` | yes | `production` on the server. |
| `PASEL_ORIGIN` | yes | The public address, `https://review.pasel-liberia.org`. Sessions and the cross-site check are tied to it. |
| `PASEL_SECRET` | yes | 32+ random characters. Seals the audit log and the sign-in codes. **Never change it after use.** |
| `PASEL_MAIL_API_KEY` | yes | Resend API key (sending access). |
| `PASEL_MAIL_FROM` | yes | For example `PASEL Review <review@mail.pasel-liberia.org>`. Must be on the domain verified in Resend. |
| `PASEL_ADMIN_TOKEN` | no | 24+ random characters. Switches on `/admin` and its API. Leave it out when you are not using it. |
| `PASEL_DB` | no | Database file. Defaults to `<volume>/pasel-review.db` on Railway. |
| `PASEL_BLIND_VOTING` | no | `0` shows votes openly before a director has voted. |
| `PASEL_SESSION_HOURS` | no | Longest sign-in, default 12. |
| `PASEL_IDLE_MINUTES` | no | Sign-out after no activity, default 60. |
| `PASEL_CODE_MINUTES` | no | How long a code lasts, default 10. |
| `PASEL_CODE_ATTEMPTS` | no | Wrong tries before a code is burned, default 5. |
| `PASEL_CODE_GAP_SECONDS` | no | Shortest time between codes sent to one director, default 30. |
| `PASEL_ENGINE_TIMEOUT_MS` | no | Longest time for one engine run, default 20000. |
| `PASEL_TRUST_PROXY` | no | `1` to read the visitor's address from `X-Real-IP`. On by default on Railway. |

`PORT` is set by Railway. Do not set it.

## For the phone app

All calls go to the service address. Phone key: `Authorization: Bearer PE-…`.

| Call | What it does |
|---|---|
| `GET /api/ping` | Checks that the key works. |
| `POST /api/submissions` | Sends a submission (`"schema": "pasel.submission/1"`, the same inputs the engine takes, plus `meta.title`, `meta.county`, `meta.project`). Send an `Idempotency-Key` header (8–64 letters, numbers, `.`, `-`, `_`), one per submission, and reuse it when retrying. |
| `GET /api/mine`, `GET /api/mine/:id` | The engineer's own submissions: waiting, approved or denied, with the directors' written reasons once decided. |

Answers to `POST /api/submissions`: `201` received; `200` with `"duplicate": true` (already had it); `409` the same Idempotency-Key was used for a different submission; `422` not accepted (the body lists the engine's errors, or says nothing was requested); `401` bad or revoked key; `429` too many requests; `503` busy, try again. Sender identity comes from the key, never from anything in the body.

**The engine ignores keys it does not know.** A misspelled field is not an error, it is simply not used. The phone app should only send fields the engine documents.

## Command line

```
npm run admin -- director-list
npm run admin -- verify            # full integrity check; exit code 1 if anything is wrong
npm run admin -- export > backup.json
npm run admin -- help
```

On the server, use `railway ssh` to open a shell in the service first. The command line works on the database file directly.

## Tests

```
npm test            # about 12 seconds: the rules, the whole HTTP service, the pages
npm run break-it    # about 6 minutes: breaks one security rule at a time in a copy and checks the tests notice
python3 test/browser_test.py   # needs Playwright and Chrome; drives the real page
```

`break-it` lists any rule whose removal the tests do not notice. One entry is marked as a backup check: the tampering it covers is already caught first by two other checks.

## What it does not do

- The audit log is **tamper-evident, not tamper-proof**. Someone who held both the database and `PASEL_SECRET` could rewrite history consistently. Keep the Railway account and the secret with trusted people, with two-step sign-in on.
- Whoever has the admin token can add a director. The addition is written to the log and is visible to every director, but it can be done. Switch the admin page off when not in use.
- The sign-in attempt limits live in memory and start again after a restart.
- On an even board, a split vote leaves the submission open and marked as stuck until the board changes.
- Passkeys (fingerprint or face on the director's phone or laptop) are not in this version.
- Real email delivery was tested against a stand-in for Resend, and Railway deployment and the real address were not tested from here. The first sign-in in step 6 of the guide is the real test.

## Updating

- To change the service or the engine, replace the file in GitHub; Railway redeploys. Open submissions are kept (the data is on the volume).
- A new `pasel-engine.js` changes what the service computes from then on. Each stored submission keeps the engine version and file fingerprint it was computed with, and the page's **re-run check** says when the engine has changed since.
- Never change `PASEL_SECRET`.
