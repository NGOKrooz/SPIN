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

## Founder accounts (platform administrators)

No account is a platform administrator by default, and nothing in the API can
make one or reset a password without email. Both go through
`server/scripts/platformAccount.js`, run from a shell that holds the staging
database credentials:

| Command | What it does |
| --- | --- |
| `password-link --email <founder email>` | **Recovery.** Prints a one-time link for an existing founder to set a new password. Role, approval and hospital memberships are not touched. |
| `bootstrap --email <email> --name "<full name>"` | **One time only.** Creates the first founder (no hospital needed), or promotes an existing account, and prints a password link. Refused once any platform administrator exists. |

About the link:
- It is random, stored only as a hash, works once, and expires after 30 minutes.
- Running the command again replaces the previous link.
- Opening it leads to the normal password page, with the same strength rules.
  Saving the new password signs the account out everywhere.
- The script never accepts a password, never reads `.env` files, and refuses the
  old UNTH database before writing anything.
- `--database spin_staging` makes it refuse any connection string that does not
  name exactly that database. Always pass it.

### Recover the founder account from Windows (PowerShell)

You need:
- Node.js 22 and this repository, checked out on `feature/multi-tenant-saas`.
- The staging `MONGO_URI`, ending in `/spin_staging?...`.
- Your current IP address on the MongoDB Atlas **Network Access** list. That
  list is the database's own firewall, not a SPIN login rule. If you cannot add
  your IP, use the Render Shell option below instead.

Open a new PowerShell window and run:

```powershell
Set-Location C:\path\to\SPIN\server
npm install    # first time only

# Typed or pasted without echo, so it is not kept in the console or PowerShell history.
$uri = Read-Host 'Paste the staging MONGO_URI' -AsSecureString
$env:MONGO_URI = (New-Object System.Net.NetworkCredential('', $uri)).Password
$env:SPIN_ALLOW_REMOTE_DATABASE = 'true'
$env:APP_URL = 'https://spin-1-qdtk.onrender.com'

node scripts\platformAccount.js password-link --email founder@example.com --database spin_staging

# Clean up straight away.
Remove-Item Env:MONGO_URI, Env:SPIN_ALLOW_REMOTE_DATABASE, Env:APP_URL
Remove-Variable uri
```

Check the output:
- It must show `Connected to database: spin_staging`.
- It then prints the link, `https://spin-1-qdtk.onrender.com/reset-password?token=…`.
- Open the link yourself within 30 minutes and choose a new password: at least
  10 characters, with letters and numbers.
- Do not paste the link into chat, email or tickets. Close the PowerShell window
  afterwards.

Then sign in at `https://spin-1-qdtk.onrender.com/login` with your email and the
new password:
- A founder with no hospital goes straight to the platform console (`/platform`).
- A founder who also owns a hospital opens that workspace. The console is under
  the account menu, **Platform admin**.

### Render Shell alternative

On the staging service's **Shell** tab, the service variables are already set:

```sh
cd server && node scripts/platformAccount.js password-link --email founder@example.com --database spin_staging
```

### First founder on a brand-new staging database

Use the same PowerShell setup as above, but replace the `password-link` line
with:

```powershell
node scripts\platformAccount.js bootstrap --email founder@example.com --name "Founder Name" --database spin_staging
```

Then open the printed link to set the password.

`grantPlatformAdmin.js --email <email> --additional` still adds further
administrators to existing accounts, and `--revoke` removes the role. Inviting
co-founders from the app is planned for a later stage. Every grant, link and
revocation is written to the audit log.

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
  Signed-in users with a hospital workspace can still change their password
  under Settings. Founder accounts are recovered with `platformAccount.js
  password-link` (above). Hospital users who forget their password have no
  recovery path on staging yet.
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
