# SPIN SaaS staging (manual account approval)

Staging runs without an email provider. Instead of verifying their email, new
accounts wait until a platform administrator approves them in the app. This is
a temporary staging setup. Production keeps mandatory email verification.

## Safety rules

- Use a **separate** Render web service for staging. Never change the production
  service (`spin-j3qw`) or its environment.
- Staging uses its own database (`spin_staging`) with its own database user.
  Never point it at the old UNTH single-hospital database or a production SaaS
  database. The server refuses to start on a database that holds records
  belonging to no hospital.
- The server refuses manual approval unless `SPIN_ENVIRONMENT=staging` is set,
  and always refuses it when `APP_URL` is the production URL.

## Render service settings

| Setting | Value |
| --- | --- |
| Branch | `feature/multi-tenant-saas` |
| Build command | `npm install && cd server && npm install && cd ../client && npm install && CI=false npm run build` |
| Start command | `node server/index.js` |
| Health check path | `/api/health` |

Environment variables (set in the staging service's dashboard):

| Key | Value |
| --- | --- |
| `NODE_ENV` | `production` |
| `NODE_VERSION` | `22` |
| `MONGO_URI` | Atlas URI for the staging database. The path must name it: `...mongodb.net/spin_staging?...` |
| `SPIN_ALLOW_REMOTE_DATABASE` | `true` |
| `APP_URL` | The staging service URL, e.g. `https://<staging-service>.onrender.com` |
| `REACT_APP_API_URL` | `/api` |
| `REGISTRATION_MODE` | `open` |
| `ACCOUNT_VERIFICATION_MODE` | `manual_approval` |
| `SPIN_ENVIRONMENT` | `staging` |
| `AUTO_ROTATION` | `true` |

Do not set `RESEND_API_KEY` or `EMAIL_FROM` on staging.

On a successful start, the log shows
`Registration: open; MANUAL APPROVAL by a platform administrator (SPIN_ENVIRONMENT=staging; staging only)`,
and `GET /api/config` returns `"accountVerification":"manual_approval"`.

## First platform administrator (one time)

No account is an administrator by default, and the API cannot create one. Only
a shell with the staging database credentials can.

1. Open the staging URL. Register your own hospital workspace with the email you
   will administer from. The account is pending.
2. Run the bootstrap script against the staging database. Use either option.

   **Render Shell** (the staging service, Shell tab). The service's variables are
   already set there:

   ```sh
   node server/scripts/grantPlatformAdmin.js --email you@example.com
   ```

   **Your own machine** (PowerShell, from the repository root). Atlas must allow
   your IP, and the URI must be the staging one with `/spin_staging`:

   ```powershell
   $env:MONGO_URI = '<staging MONGO_URI>'; $env:SPIN_ALLOW_REMOTE_DATABASE = 'true'
   node server/scripts/grantPlatformAdmin.js --email you@example.com
   Remove-Item Env:MONGO_URI, Env:SPIN_ALLOW_REMOTE_DATABASE
   ```

   The script does not read `.env` files. It connects through the same checks as
   the server and prints `Connected to database: spin_staging`, so confirm that
   name. Then it prints `you@example.com is now a platform administrator (account approved).`
3. Back in the browser, click **Check approval status**. Your workspace opens, and
   the account menu shows **Platform admin** (`/platform`).

The script refuses a second administrator unless you pass `--additional`.
`--revoke` removes the role. Every grant and revocation is written to the
audit log.

## Reviewing registrations

`/platform` lists pending, approved and rejected accounts. For each account it
shows the owner's details and the hospital profile (name, type, department,
location), never hospital records.

- **Approve** opens the account's workspace. The user clicks
  **Check approval status** or signs in again.
- **Reject** takes an optional reason, which is stored in the audit log. It ends
  the user's sessions, and they see "Registration not approved" when they sign in.
  You can approve a rejected account later.

## Not available on staging (needs email)

- **Staff invitations.** The Staff page says invitations cannot be sent, and the
  API refuses with `EMAIL_DELIVERY_FAILED`. Links are never shown in the app.
- **Password reset by email.** The forgot-password page says it is unavailable.
  Signed-in users can still change their password under Settings.
- **Email verification.** This is replaced by approval.

## Restoring email verification

1. Configure Resend: verify the sending domain, then set `RESEND_API_KEY` and
   `EMAIL_FROM`.
2. Remove `ACCOUNT_VERIFICATION_MODE` (or set it to `email`) and remove
   `SPIN_ENVIRONMENT`.
3. Redeploy.

Accounts that are already verified keep working. Approval no longer plays a
role, and accounts created during manual approval must verify their email
before opening a workspace. Invitations and password reset work again.
