# Duit Kita

A private money planner for a two-person household, built for iPhone. It shows what you can really spend, what to pay today, where cash runs short, and what a change would do before you make it.

- **Today**: spendable cash, the next action, bills due and the daily cash forecast
- **Checklist**: every bill, card minimum and review task, with partial payments
- **Budget**: everyday spending by category
- **Debt**: statements, minimums, payoff plans and a guarded extra-payment amount
- **Simulate**: try a change without touching real data

The app never moves money, never asks for bank sign-in details and has no analytics. This repository contains fictional sample data only.

## Run it

You need [Node.js](https://nodejs.org) 22.18 or newer.

```sh
cd duit-kita
npm ci
npm run build
npm start
```

Open `http://localhost:3000`. The terminal prints a **first-time setup code**. Enter it to create the owner account. After that, public sign-up is closed.

Data is saved in `data/db`. Stop the app with Ctrl+C. Only one copy of the app may use that folder at a time.

## Open it on iPhone

Installing the app, working offline and notifications all need HTTPS. Choose one way.

**At home, with Tailscale (data stays on your computer).** The computer must be on whenever you use the app.

1. Install [Tailscale](https://tailscale.com) on the computer and the iPhone, and sign in to the same private network.
2. Run `tailscale serve --bg 3000` and copy the `https://….ts.net` address it shows. Do not use `tailscale funnel`, which makes the address public.
3. Copy `.env.example` to `.env`, set `APP_URL` to that address and restart the app.
4. Open the address in Safari, then tap **Share → Add to Home Screen**.

**On a hosting service (always on).** Your data then lives with that provider. Use a Node host that supplies HTTPS and a private Postgres database, and set:

| Setting | Value |
|---|---|
| Build command | `npm ci --include=dev && npm run build` |
| Start command | `npm start` |
| `HOST` | `0.0.0.0` |
| `APP_URL` | the public `https://` address |
| `DATABASE_URL` | the Postgres address |
| `AUTH_SECRET` | the output of `openssl rand -base64 48` |
| `SETUP_CODE` | a long private code of your own |

The database user must be allowed to create a role; row-level security depends on it. Migrations run at start, or with `npm run migrate`. Run one instance of the app.

## Load your plan

1. Sign in and open **menu → Import**.
2. Choose your private setup file, a checklist or budget spreadsheet (`.xlsx`) or a bank CSV.
3. Check the preview, then confirm. Nothing is saved before that.
4. Open **menu → Accounts and balances** and confirm each balance against the bank app.

Keep setup files and backups outside this repository. `.gitignore` blocks the usual names, but check before you commit.

## Privacy and access

- The partner profile can own tasks from the start but has no access.
- Only the owner can create an invitation. It is a link that works once and expires in three days. The app never sends it.
- An invited partner can see and change everything in the household. The owner can remove access at any time.
- Notifications hide amounts unless you turn them on.
- The database blocks reads and writes from outside the household, not only the screens.

## Back up

Use **menu → Backup and export** and set a password. The file is encrypted. A forgotten password cannot be recovered. Restoring replaces everything, after a preview.

## How the numbers work

- Money is stored in whole sen. Dates use Kuala Lumpur time.
- Expected income is never counted as cash. Late income is left out of the forecast until you confirm it.
- A purchase on a card counts as spending once. Paying the card later is not spending again.
- An extra card payment stays at RM 0 until balances are confirmed, minimums are credited, a household limit exists and cash stays above the safety amount until the next pay.
- A debt-free date appears only when every rate and limit is confirmed.

## Work on it

```sh
npm run dev         # server and live reload at http://localhost:5173
npm run typecheck
npm test            # engine, API, access rules
npm run test:e2e    # phone and desktop in Chromium; needs Playwright and a build
npm run check       # all of the above
```

`TEST_DATABASE_URL` runs the server tests against an empty Postgres database.

| Folder | Holds |
|---|---|
| `shared/` | money rules and imports, with no screen or database code |
| `server/` | API, sign-in, storage, reminders |
| `src/` | screens |
| `test/`, `e2e/` | tests with fictional people |
