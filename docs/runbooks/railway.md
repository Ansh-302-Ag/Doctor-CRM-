# Railway and Neon

The Next.js app, Meta webhook, Sarvam API, patient links and cron endpoints
run in one Railway service called `web` in Singapore. The data stays in the
existing Neon database. The GitHub-hosted Ubuntu runner uses an isolated,
disposable database for tests. No laptop, server runner, tunnel or persistent
Postgres on Railway is required.

## Deployment

1. Use Node 22 and Railpack in Railway. The non-secret service settings are
   in `scripts/railway-web.graphql`. To restore them, use
   `railway api --file scripts/railway-web.graphql --var service=SERVICE_ID --var environment=ENVIRONMENT_ID`.
   Use one Singapore replica. Generate a public HTTPS domain and set
   `APP_URL` to the origin without a trailing slash.
2. Set the service variables below. Keep GitHub repo auto-deploy off when
   Actions uploads builds, to avoid an ungated second deployment.
3. In GitHub Settings → Environments, restrict `railway-production` to
   the branch `main`. Set its variable `CRM_URL` to the HTTPS origin.
   Set `RAILWAY_PROJECT_ID` and `RAILWAY_SERVICE_ID` to the IDs shown by
   `railway status`. The GitHub environment secret named `RAILWAY_TOKEN`
   contains a **workspace token**. Only the upload step maps it to the
   Railway CLI's `RAILWAY_API_TOKEN`. Keep the environment restricted to
   main and review workflow edits carefully. The credential covers the
   whole workspace even though the command targets one service.
4. GitHub Actions checks types, runs tests, then builds on pushes and PRs.
   Only a passing push to main uploads the clean checkout to Railway.
   Railway builds, runs `npm run migrate:deploy` once and starts Next on
   its assigned port. The workflow checks the release SHA and `/api/health`.
   Never run the seed, tests or one-off repair as a pre-deploy command.
5. A failed migration stops the release. Inspect Railway's build and deploy
   logs and correct the failure. Migrations are forward-only. For a rollback
   use a previous compatible build. Code predating 013 assumes unique phone
   numbers, so do not restore that code against a shared-phone database.

## Railway service variables

| Variables | Purpose |
| --- | --- |
| `DATABASE_URL`, `DATABASE_URL_POOLED`, `AGENT_DATABASE_URL` | Neon direct owner, pooled owner and restricted `clinic_agent` URLs for the same database, with TLS. Migration 002 alone needs `AGENT_DB_PASSWORD` on a fresh cluster. |
| `CLINIC_ID`, `APP_URL`, `SESSION_SECRET` | Existing clinic UUID, HTTPS origin, new high-entropy secret of at least 32 characters. Rotate the secret to invalidate sessions. |
| `ANTHROPIC_API_KEY` or `OPENAI_COMPAT_API_KEY` and `OPENAI_COMPAT_MODEL` | The existing demo uses the compatible classifier. Review the provider and data handling before using real patient data. |
| `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_TOKEN` | Meta sender ID and raw System User token. |
| `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN` | Meta app secret for POST signatures and matching verification string for the GET handshake. Never enable unsigned webhooks. |
| `STAFF_NOTIFY_PHONE` | Optional on-duty number. Without it staff only see escalations in the CRM. |
| `VOICE_API_SECRET`, `CRON_SECRET` | Separate random bearer secrets. Update Sarvam's context, availability and book URLs under `/api/voice/` and its bearer value. |

## Staff sign-in

The former Cloudflare Access policy does not protect Railway. The public
demo password is refused in production. Use a password manager and set
a unique password per account. From an authorized PowerShell terminal in
the checkout with the correct Neon URL and clinic ID in ignored `.env.local`,
run the following. It updates one existing account on Neon without starting a
local server. Enter at least 16 characters, using ASCII in Windows PowerShell.

```powershell
$pw = Read-Host 'New password' -AsSecureString
([pscredential]::new('staff', $pw)).GetNetworkCredential().Password | npm.cmd run staff:password -- desk@sunrise.clinic
Remove-Variable pw
```

## WhatsApp recovery

1. In Meta Business Settings assign the system user access to the app and
   WhatsApp Business Account. Generate a token for the same app with
   `whatsapp_business_messaging` and `whatsapp_business_management`.
   Save only the raw value as `WHATSAPP_TOKEN` in Railway and deploy changes.
2. In Meta's WhatsApp configuration use `https://HOST/api/webhook/whatsapp`
   and the matching verification token. Subscribe to **messages**, and
   confirm the same app is subscribed to the WhatsApp Business Account.
3. Run `railway run --service web -- npm run whatsapp:check` from a clean
   checkout without local env overrides. It reads the phone ID from Graph
   and tests rejection of an invalid challenge without sending a message.
   A successful read does not prove send permissions or delivery.
4. From an allowed test recipient send a new greeting. Check Railway HTTP
   logs for a POST with status 200 and verify the reply on that phone.
   A 401 on the inbound POST means signature failure. Graph 401 with code
   190 means a new token is needed. An outbound CRM entry records the
   generated reply and does not prove delivery. Watch for `reply send failed`
   and `delivery failed`. Avoid pasting request bodies or secrets into logs.
5. Submit the updated templates in [the template guide](../10-whatsapp-templates.md)
   before enabling reminders or relying on prescription codes. Test the
   greeting within 24 hours of the patient's message.

## Timers and repairs

The old systemd timers disappeared with the server. The optional Actions
schedule needs a separate environment secret `CRON_SECRET` matching web.
Enable `REMINDERS_ENABLED=true` only after checking overdue reminders and
templates. Enable `PURGE_ENABLED=true` only after reviewing retention and
backups. These environment variables are separate GitHub switches. The
purge permanently deletes eligible records. Schedules run in UTC and may be delayed.

For an individually verified historical voice booking, an authorized operator
can provide a private JSON array of objects with `appointmentId` and `name`
on stdin to `npx tsx scripts/refile-appointments.ts`. Set `OPERATOR_ID`,
`CLINIC_ID` and `DATABASE_URL` in the operator environment. Review the private
preview and confirm consent before adding `--apply`. Each change moves just
the visit and appointment reminders in one transaction. Never store the
input or preview in GitHub, CI or deployment logs.
