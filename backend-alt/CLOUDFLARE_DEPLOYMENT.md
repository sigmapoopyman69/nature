# Autumn Cloudflare backend

This project runs the existing Autumn Node backend inside a Cloudflare Container. A Worker and Durable Object route requests to the container, preserving its existing HTTP routes, Server-Sent Events, and WebSocket upgrade handling.

## Cloudflare Workers Builds settings

- Repository: `sigmapoopyman69/nature`
- Production branch: `backend-experiment`
- Root directory: `backend-alt`
- Build command: `npm run build`
- Deploy command: `npx wrangler deploy`

Use `wrangler deploy` for production deployments. For Workers that use Containers, the deploy command publishes the Docker image and rolls out container instances; a Worker-only version upload does not update the image.

## Plan requirement and container size

Cloudflare Containers require the Workers Paid plan. The container is configured as `basic` (1 GiB memory, 1/4 vCPU) to provide more headroom than the 256 MiB `lite` size. Container compute and network egress can incur additional usage charges; review Cloudflare's current Containers pricing before enabling it.

The Container starts on demand and has a five-minute inactivity timeout. Active WebSocket use keeps the service in use.

## Worker variables and secrets

Add these under the Worker dashboard's **Settings → Variables and Secrets**. Do not commit their values to GitHub.

Required for the existing chat database:
- `CLOUDFLARE_ACCOUNT_ID`
- `AUTUMN_D1_DATABASE_ID`
- `CLOUDFLARE_D1_API_TOKEN` (recommended, scoped to the D1 database API)

The existing backend also accepts `CLOUDFLARE_API_TOKEN` as a fallback for the D1 token and uses it for Cloudflare Workers AI. Add it if that is how the current backend is configured.

Optional provider/API secrets:
- `OPENROUTER_API_KEY`
- `COHERE_API_KEY`
- `GEMINI_API_KEY`
- `GIPHY_API_KEY`

The Worker passes these values into the container at startup. After changing a secret, restart the Container or let it stop after its inactivity timeout before testing, so the next start receives the new values.

## Existing data

The Node backend continues using the existing D1 database through Cloudflare's D1 REST API. Keep the same `AUTUMN_D1_DATABASE_ID` and a token with the required database permissions to retain existing chat accounts and messages.

The existing `chat.js` runs its moderation/media schema checks when a chat request arrives. The SQL files in this folder remain available for a fresh database setup; do not run the schema again on a database that already contains the tables.

## Health checks

- `/health` starts the container if needed and returns the Node backend's health payload.
- `/_cloudflare/worker-health` checks that the Worker itself is running without starting the container.

## Frontend connection

The frontend files are deliberately unchanged. The current frontend source still contains the old Wispbyte host in `src/main.js`:

- `BACKEND_BASE` for HTTPS API requests
- `WISP_URL` for the Wisp WebSocket endpoint

Once Cloudflare shows the Worker hostname, those two connection constants must point at that hostname (HTTPS and WSS respectively), unless you attach a custom hostname you control to this Worker. The visual frontend does not need to change.
