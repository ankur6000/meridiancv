# meridiancv

## Meridian Resume Intelligence

A full-stack resume review workspace with an AI audit, job match analysis, resume vault, ATS-friendly exports, account flows, SabPaisa checkout, and an admin panel. The application is built with React, TypeScript, Vite, Express, Prisma, and MongoDB Atlas.

## Run locally

Requirements: Node.js 20 or newer and a MongoDB Atlas cluster.

1. Install dependencies: `npm install`
2. Create a local `.env` file (it is intentionally excluded from Git). Set `DATABASE_URL` to your MongoDB Atlas connection string and set a long random `JWT_SECRET`.
3. Add `GEMINI_API_KEY`, `GROK_API_KEY`, or both. The current defaults are Gemini `gemini-3.8-flash` and Grok `grok-4.7`, and both model IDs are configurable. With both keys configured and `AI_COMPARE_MODELS=true`, each ATS scan runs both providers and selects the stronger structured report; if one provider fails, the available provider supplies the report. `AI_PROVIDER` sets the preferred provider when comparison is disabled and breaks score ties. The xAI API is usage-billed, so dual-provider scans consume usage from both accounts.
4. Create the MongoDB collections/indexes and seed accounts:
   - `npm run db:push`
   - Run `npm run db:seed`. In development this creates the demo accounts below. To also create your own administrator, set `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` before seeding.
5. Start the Vite client and Express API: `npm run dev`
6. Open `http://localhost:5173`.

The API listens on port 4000 by default. Vite proxies `/api` requests to it. `npm run build` type-checks and compiles the API to `dist-server/` and the client to `dist/`.

## Deploy on Render

Create a **Web Service** from `ankur6000/meridiancv`, branch `main`, with the repository root as the root directory. Use build command `npm ci --include=dev && npm run build`, start command `npm start`, and health check path `/api/health`. The production Express server serves both the built website and `/api` on the same origin.

Add these environment variables in Render before deploying:

- `NODE_ENV=production`
- `DATABASE_URL` (your MongoDB Atlas connection string)
- `JWT_SECRET` (a unique random value with at least 32 characters)
- `CLIENT_ORIGIN` (the final `https://...onrender.com` URL assigned to the service)
- `GEMINI_API_KEY` (required for resume analysis)
- `UPLOAD_DIR=/opt/render/project/src/storage/uploads` if a persistent disk is mounted; otherwise leave it unset for temporary uploads

`DATABASE_URL` must be the complete URI copied from your MongoDB Atlas cluster. Do not paste sample placeholders such as `<cluster-host>`; they are not real DNS names and cause the `Malformed label` error. After updating the value under Render **Environment**, save the changes and redeploy the service.

For a dashboard-only preview before Atlas is configured, set `DEMO_MODE=true`. This enables read-only demo accounts (`test@gmail.com` / `001` and `admin@gmail.com` / `001`) with temporary data. Remove `DEMO_MODE` and configure `DATABASE_URL` before using real accounts or customer data.

Add Google OAuth, email, SabPaisa, and public business variables when those features are configured. Allow the Render service to connect to your Atlas cluster. Render's default filesystem is ephemeral; a persistent disk is available for paid web services and should be mounted at `/opt/render/project/src/storage` to preserve uploaded resumes across deploys.

## Configuration

Configure the variables below in your local `.env` file. No environment files are included in the repository.

| Area | Variables |
| --- | --- |
| MongoDB Atlas and sessions | `DATABASE_URL`, `JWT_SECRET`, `PORT`, `CLIENT_ORIGIN`, `UPLOAD_DIR` |
| AI | `AI_PROVIDER`, `AI_COMPARE_MODELS`, `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL`, `GROK_API_KEY`, `GROK_MODEL`, `GROK_FALLBACK_MODEL`, `AI_REQUESTS_PER_MINUTE`, `GEMINI_REQUESTS_PER_MINUTE`, `GROK_REQUESTS_PER_MINUTE`, `AI_PROVIDER_TIMEOUT_MS` |
| Google sign-in | `VITE_GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_ID` |
| Email codes and contact form | `RESEND_API_KEY`, `EMAIL_FROM` |
| SabPaisa PG 3.0 | `SABPAISA_API_KEY`, `SABPAISA_SECRET_KEY`, `SABPAISA_MERCHANT_ID`, `SABPAISA_BASE_URL`, `SABPAISA_RETURN_URL`, `SABPAISA_WEBHOOK_SECRET` |
| Business and grievance details | `CONTACT_NAME`, `SUPPORT_EMAIL`, `VITE_SUPPORT_EMAIL`, `BUSINESS_LEGAL_NAME`, `BUSINESS_ADDRESS`, `GRIEVANCE_OFFICER_NAME`, `GRIEVANCE_OFFICER_TITLE`, `GRIEVANCE_EMAIL` |
| Initial administrator | `ADMIN_EMAIL`, `ADMIN_PASSWORD` |

Keep `.env` and all API secrets out of source control. Google sign-in requires the client ID to be configured in both the client and API environments. Without a Resend key, verification and reset codes are printed to the API console only in development; email delivery is required in production.

## Sign-in and demo accounts

The workspace sidebar has an **Admin panel** entry, and the public site footer has an **Admin portal** link. Both open a distinct administrator sign-in screen. The server checks the account's `ADMIN` role before creating an admin session; regular user credentials cannot open the command center. You can also visit `/admin` directly.

Development demo accounts:

- User: `test@gmail.com` / `001`
- Admin: `admin@gmail.com` / `001`

With no `DATABASE_URL` in development, these credentials open a temporary local preview session so you can inspect the user and admin dashboards without installing MongoDB. Preview data is not saved; analysis, registration, payments, and admin changes require a database. Once Atlas is configured, run `npm run db:push` and `npm run db:seed` to create persistent demo accounts. Demo sign-in is disabled in production.

## Main areas

- `src/PublicSite.tsx`: landing page, live pricing, contact page, and policy pages.
- `src/App.tsx`, `src/OverviewPanel.tsx`, `src/ReportView.tsx`, `src/BillingPanel.tsx`: authenticated workspace, saved analysis views, resume review, and checkout.
- `src/AdminPanel.tsx`: protected user, credit, pricing, promo, payment ledger, and asset controls.
- `server/routes/`: authentication, public content, analysis, payment, and admin API routes.
- `server/services/ai.ts`: Gemini/Grok provider adapter, structured report normalization, queue, retry, fallback, and process-memory response cache.
- `server/services/crypto.ts`: SabPaisa checksum and isolated legacy AES helpers.
- `prisma/schema.prisma`: MongoDB account, resume, analysis, pricing, promo, payment, and verification-code collections, using ObjectIds for document IDs and references.

## API outline

- `POST /api/auth/register`, `/verify-email`, `/login`, `/google`, `/forgot-password`, `/reset-password`; `GET /api/auth/me`; `PATCH /api/auth/profile`; `POST /api/auth/logout`.
- `GET /api/public/pricing`, `/info`; `POST /api/public/contact`.
- `POST /api/analyze`; `GET /api/analyze/history`, `/preview/:assetId`, `/original/:assetId`, `/export/:analysisId`; `POST /api/analyze/rewrite`, `/draft`, `/cover-letter`, `/mock-interview`.
- `POST /api/payments/sabpaisa/promo/validate`, `/initiate`; payment return verification at `GET /api/payments/sabpaisa/callback`; signed webhook at `POST /api/payments/sabpaisa/webhook`; verified receipt at `GET /api/payments/sabpaisa/:clientTxnId/receipt` (add `?format=pdf` to download it).
- `/api/admin/*` requires an active administrator session.
- `/api/phase2/*` contains the application tracker, JD comparison/import, profile and outreach tools, skill plan, share links, referrals, support, billing profile, and privacy/export controls. `/api/admin/phase2/*` contains Phase 2 operations and Super Admin tools.

## SabPaisa integration

The active checkout uses SabPaisa PG 3.0's server-side REST flow: HMAC-SHA256 checksum, INR amounts in paise, checkout-session creation, a SabPaisa-returned checkout URL, transaction enquiry, and signed webhooks. Configure the staging credentials and staging base URL first, then switch to the merchant's production credentials and `https://merchant-api.sabpaisa.in` after gateway testing and approval. See the [SabPaisa Quick Start](https://devdocs.sabpaisa.in/quick-start), [API Reference](https://devdocs.sabpaisa.in/api-reference), and [Webhook Guide](https://devdocs.sabpaisa.in/webhooks).

SabPaisa PG 3.0 does not use the legacy `authKey`/`authIV` AES form protocol. AES-128-CBC helper functions and legacy environment slots are included separately for merchants who have that older integration; they are not used by the PG 3.0 routes. Confirm the exact protocol and account credentials with SabPaisa before enabling live collection.

## MongoDB Atlas setup

1. Create an Atlas cluster, add a database user, and allow your development machine's IP in Network Access.
2. Copy the application's connection string from Atlas and replace the placeholders in `DATABASE_URL`. Put the database name `meridian` before the `?` query string, for example `mongodb+srv://myuser:encoded-password@cluster0.example.mongodb.net/meridian?retryWrites=true&w=majority`.
3. URL-encode reserved characters in the database user's password. Do not commit `.env` or paste the URI into source code.
4. Run `npm run db:push` to create/update the collections and indexes, then `npm run db:seed` to provision the configured admin account.
5. Restart the dev server. Atlas clusters run as replica sets, which Prisma needs for multi-document transactions.

MongoDB uses `prisma db push`; Prisma Migrate is not supported for MongoDB. This workspace had no `.env` or configured PostgreSQL database when the provider was switched, so there was no existing local database to copy. If you have a separate PostgreSQL database with records, export/import those records with an explicit ID conversion before pointing users to Atlas.

### Apply the Phase 2 schema

Phase 2 adds MongoDB collections and indexes for applications, share links, support tickets, referrals, prompt versions, CMS content, audit logs, privacy preferences, billing profiles, and reconciliation records. After deploying the code, set the production `DATABASE_URL` in Render and run `npm run db:push` once against that Atlas database (or run it locally with the same production URI in a protected shell). Then restart the service. Do not use Prisma Migrate for this MongoDB project. Existing account, resume, analysis, and payment records are not intentionally renamed or removed.

The released Phase 2 tools include application tracking, career utilities, sharing, support, privacy controls, payment recovery, analytics, staff scopes, prompt calibration, and segmented in-app notification campaigns. Read-only impersonation remains disabled because its dashboard data isolation and audit surface are not implemented yet; its admin feature flag cannot be enabled.

## Data, exports, and release notes

- Uploaded resumes are stored under `UPLOAD_DIR` with private file permissions and account-scoped API access. This default local-disk storage is suitable for a single persistent server; production deployments with multiple API instances should use shared private object storage and a backup/retention plan.
- Resume text is sent to the selected AI provider for analysis and career drafts. The AI cache and request queue are in memory per API process, so they do not coordinate across replicas or survive restarts.
- PDF uploads can be previewed in the report. DOCX observations are section based; this implementation does not compute pixel-level PDF coordinates or exact page/line pins.
- The original file can be downloaded unchanged. Reviewed edits export to a clean single-column PDF/DOCX format. The six template cards are visual previews; arbitrary original-layout-preserving corrections and six distinct template renderers are not implemented.
- The AI engine provides directional writing and role-fit guidance. Company matches and score estimates are not hiring predictions; the report presents the requested disclaimer.
- The admin dashboard shows live account, analysis, payment, and pricing records. AI cache/quota health is currently a configuration/status placeholder rather than a provider quota telemetry integration.
- Public legal and contact pages contain operator details from environment variables. Replace every example address/name/email with the registered business and grievance details, review the policies for your actual service and jurisdiction, configure support delivery, and verify tax/receipt wording before merchant review or public launch.

## Security and operations checklist

- Use HTTPS, a strong unique `JWT_SECRET`, secure database credentials, restrictive database/network access, and secret management.
- Set `NODE_ENV=production`; the API refuses to start in production with a short or missing JWT secret.
- Configure Google authorized origins, Resend sender verification, SabPaisa webhook URL/secret, and production gateway credentials.
- Add MongoDB Atlas backups, monitoring, upload-retention/deletion jobs, and shared storage before horizontally scaling.
- Test payment success, failure, expiry, timeout, webhook replay, promo limits, low-credit, frozen-account, and email-delivery paths with the gateway staging account before go-live.
