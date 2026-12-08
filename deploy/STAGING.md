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
- Platform Superusers go straight to the platform console (`/platform`).
- From a hospital workspace, the console is in the sidebar and the account menu,
  **Platform console**.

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

Further superusers are invited from the console (see below).
`grantPlatformAdmin.js --email <email> --additional` still adds the role from
the command line, and `--revoke` removes it. Every grant, link and revocation
is written to the audit log.

## Platform console

`/platform` is for Platform Superusers only. The API refuses everyone else
(`PLATFORM_ADMIN_REQUIRED`), and its responses are never cached.

| Tab | What it does |
| --- | --- |
| Overview | Counts of hospitals, accounts and pending approvals, plus recent platform activity. |
| Hospitals | Search, filter by status and page through every hospital. **Details** shows owners, staff, record counts and recent audit entries, never interns, units or rotations themselves. **Open workspace** enters the hospital. |
| Users | Search and page through accounts. Deactivate or reactivate an ordinary account, which signs it out everywhere. Superusers and your own account cannot be deactivated here. |
| Approvals | Registration review (below). |
| Superusers | Current superusers, invitations and new invitations. |
| Audit log | Platform-wide log, filterable by action prefix, by hospital, and to platform activity only. |
| Settings | Read-only deployment facts (environment, registration and verification mode, whether email is configured). No secrets. |

### Working inside a hospital

**Open workspace** makes that hospital the session's workspace, with owner-level
rights, and records `platform.workspace_opened`. A blue banner reads
"Platform Superuser access" with **Back to platform console**.

- Access is one hospital at a time. Every request is checked against the
  session's hospital only. Ids in the URL, query or body cannot reach another.
- Every page sends the hospital it is showing (`X-Organization-Id`). If another
  tab has since opened a different hospital, the server refuses the request
  with `WORKSPACE_CHANGED` (409) instead of applying it to the wrong hospital.
  The page then reloads the session.
- Every change is recorded before it runs. The record holds who, which hospital,
  method, path, access mode and the final status. If the record cannot be
  written, the change is refused (`AUDIT_UNAVAILABLE`, 503). Request bodies and
  query strings are never stored.
- The hospital's owners see all of this in the hospital's
  **Settings → Platform Superuser activity**. That includes workspace opens,
  every change, refused requests, suspension, and superuser actions on their
  staff's accounts (deactivation, reactivation, approval decisions). Other
  hospitals never see these entries.

## Inviting another Platform Superuser

Only an existing superuser can invite one. There is no public sign-up for this
role.

1. Go to **Superusers**, enter the person's email and **your own password**.
   A wrong password is refused and recorded
   (`platform.superuser_invitation_denied`).
2. Delivery depends on email:
   - **With an email provider** (`RESEND_API_KEY` and `EMAIL_FROM` set): the
     link is emailed and never shown in the app. Accepting it also verifies the
     email address.
   - **Without one (this staging service):** the link is shown **once** to you,
     the inviter. Hand it to the person directly, not in a shared channel, then
     click **I have handed it over**. It cannot be shown again. Only a hash is
     stored. Accepting a hand-delivered link does not mark the email as
     verified.
3. The link is valid for 48 hours and works once. Inviting the same email again
   retires the earlier link. **Revoke** cancels a pending invitation.
4. The person opens the link:
   - **New account:** they set their name and password and become a superuser.
   - **Existing account:** they must first sign in as that same account, then
     open the link again. A different signed-in account cannot accept it.
5. Accepting ends every earlier session of that account and starts a fresh one.
   The grant is recorded before it is made (`platform.superuser_invitation_accepted`).
   If the record or the save fails, nothing is granted and the link stays usable.
   An invitation also stops working if its inviter loses superuser status.

## Suspending a hospital

On the hospital's **Details** page, **Suspend** takes an optional reason (up to
300 characters). That reason **is shown to the hospital's staff**, so write it
for them.

- Staff of the hospital cannot open it. When they sign in they see "Workspace
  suspended", the hospital's name and the reason, and any other workspaces they
  can still open. API calls get `ORGANIZATION_SUSPENDED` (403).
- Superusers cannot open a suspended hospital either (409). Suspension closes it
  to everyone.
- Nothing is deleted. **Reactivate** restores access straight away.
- Suspension and reactivation are recorded, and the hospital's owners can see
  both.

## If a superuser account is compromised

Superusers have equal authority, and none can deactivate another from the
console. To stop one, remove the role from a shell with access to the staging
database (same PowerShell setup as the password link above):

```powershell
node scriptsgrantPlatformAdmin.js --email someone@example.com --revoke
```

Platform access ends on that account's next request. The removal is recorded as
`platform.admin_revoked`. Then issue a password link for the account if it
should keep its hospital access, or deactivate it from the console now that it
is no longer a superuser.

## Reviewing registrations

**Approvals** in the console lists pending, approved and rejected accounts, a page at a time. For each account it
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
