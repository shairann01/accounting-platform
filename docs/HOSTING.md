# Putting the Lumina app online

The setup is the web app on **Vercel**, with the database on **Neon**. Neon is managed Postgres, added from inside Vercel. A Vercel Cron job runs once a day at 13:00 UTC, which is 5 AM Pacific time. It pulls new Guesty reservations and new bank transactions. Every connection to an outside service only reads data. Nothing moves money.

The setup takes about 20 minutes and needs one person's hands. Steps marked **(Claude)** are done from the code side.

## 1. Vercel account and project

1. Go to vercel.com and click **Sign Up**. Choose **Continue with GitHub** and sign in as `shairann01`.
2. When Vercel asks for a plan, choose **Pro**. Vercel's free Hobby plan is for personal, non-commercial use only. Pro costs $20 a month and starts with a free trial.
3. Click **Add New… → Project**. Find **accounting-platform** and click **Import**.
   - If you don't see it, click **Adjust GitHub App Permissions**, allow the `accounting-platform` repository, and come back.
4. On the "Configure Project" screen, set **Root Directory** to `apps/web` (click **Edit** and pick the folder). Leave everything else as it is.
5. Don't click Deploy yet. Open **Environment Variables** on the same screen and add these, one per line:

   | Name | Value |
   |---|---|
   | `APP_USER` | The sign-in name for the app, for example `lumina` |
   | `APP_PASSWORD` | A long password for the app. Save it in your password manager. |
   | `LUMINA_SECRET_KEY` | Any 40 or more random characters, for example from a password generator. This key locks the stored bank connections. Never change it after setup. |
   | `CRON_SECRET` | Any 32 or more random characters, for example from a password generator |
   | `GUESTY_CLIENT_ID`, `GUESTY_CLIENT_SECRET` | Same values as in Claude's environment settings. In Guesty: **Integrations → Marketplace → Open API**. |
   | `PLAID_CLIENT_ID`, `PLAID_CLIENT_SECRET` | From dashboard.plaid.com → **Developers → Keys** |
   | `PLAID_ENV` | `sandbox` for now. Change it to `production` once Plaid approves production access. |

6. Click **Deploy**. This first deploy fails because there's no database yet. That's expected.

## 2. Database (Neon, from inside Vercel)

1. In the Vercel project, open the **Storage** tab and click **Create Database**. Choose **Neon** and click **Continue**.
2. Choose region **US East (Washington, D.C.)**, the free plan, and click **Create**.
3. When it asks to connect a project, pick **accounting-platform**. Leave "Create database branch for deployment" **unticked** and click **Connect**. This adds `DATABASE_URL` and `DATABASE_URL_UNPOOLED` to the project automatically.
4. Go to **Deployments**. On the newest deployment click **⋯ → Redeploy**. This build creates the database tables. It only does that on production deploys, never on previews.

## 3. Load Lumina's data (Claude)

The new database starts empty. Claude loads it with the same commands used to load the test database. Those commands load:
- each home's operating model
- the accounts
- commission terms
- the Airbnb aliases
- the Guesty homes and owners
- the books start date (2027-01-01)

To do this, Claude needs the database address in its own environment:
1. In Vercel, go to the project's **Settings → Environment Variables**. Find `DATABASE_URL_UNPOOLED`, click the eye icon to reveal it, and copy the value.
2. In this project, go to **Project settings → Environment → Edit → Environment variables**. Add a line `HOSTED_DATABASE_URL=` followed by the value you copied, then click Save.
3. Claude also has to allow the Neon host in the network settings. Approve that card when it appears.

## 4. Connect the real bank

Once Plaid grants production access (or Trial access with real data):
1. In Vercel, go to **Settings → Environment Variables**. Change `PLAID_ENV` to `production`, and change `PLAID_CLIENT_SECRET` to the **Production** secret. Then redeploy.
2. Open the app, go to **Bank → Connect a bank**, and sign in to Relay inside the Plaid window.
3. The daily job keeps it up to date. **Bank → Sync now** pulls new transactions immediately.

## How it is wired (for reference)

- `apps/web/vercel.json`: sets the build command (`scripts/vercel-build.sh`) and the daily cron.
- `scripts/vercel-build.sh`: migrates the database on production deploys only, then builds.
- `apps/web/app/api/cron/daily/route.ts`: the daily job. It only runs when the request carries Vercel's `CRON_SECRET` header, and it skips the basic sign-in.
- `packages/engine/src/jobs/daily.ts`: syncs Guesty (reservations checking out in the last 120 days or later), then syncs Plaid for each connected bank.
- The Guesty token is cached in the database, encrypted. That keeps the "2 tokens a day from this tool" limit working on Vercel, whose disks don't persist.
- Migration `010_hosting.sql` lets the non-superuser database owner on Neon switch to the restricted `lumina_app` role. Postgres 16 and later doesn't allow that automatically.
