# Autumn Cloudflare Worker (Free plan)

This is a Workers-only backend entry point. It is intended to deploy on Cloudflare Workers Free. It does not use Cloudflare Containers, a paid Workers plan, a Docker image, or paid infrastructure.

## Cloudflare Workers Builds

- Repository: `sigmapoopyman69/nature`
- Production branch: `backend-experiment`
- Root directory: `backend-alt`
- Build command: `npm run build`
- Deploy command: `npm run deploy`

## Free plan notes

Workers Free currently includes up to 100,000 Worker requests per day and a 10 ms CPU-time limit per request. Workers AI has a separate free daily allocation of 10,000 Neurons; requests stop working after the free allocation is exhausted until it resets. Check Cloudflare's current limits and pricing before enabling additional products.

## Configured binding

The `AI` binding in `wrangler.jsonc` connects to Cloudflare Workers AI. No third-party API key is needed for this binding.

## Current route status

- `GET /health`: implemented.
- `POST /ai/diagnostic`: implemented.
- `POST /ai/chat`: implemented through Workers AI, subject to model availability and free allocation.
- `/chat/*`: not migrated yet.
- `/announcements`: not migrated yet.
- `/ticket` and `/wisp/*`: not hosted by this Worker.

The original Node backend source files remain in this folder for reference, but they are not executed by this Worker. Cloudflare Workers Free is not a drop-in Node server: the existing Node app depends on a raw HTTP listener and Wisp WebSocket upgrade handler. A full replacement requires a separate, compatible implementation of those services; this Worker does not pretend those routes work.

## Secrets

No GIPHY key is assumed or configured. No secrets are required for the basic Worker health route. Workers AI uses the `AI` binding, not a user-provided GIPHY key.
