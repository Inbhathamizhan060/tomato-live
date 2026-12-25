# Tomato Live

Order dispatch and live tracking backend. Node 22, Fastify, PostgreSQL, Redis, BullMQ.

## Run

    docker compose up --build          # API on http://localhost:3000, OpenAPI at /docs

Without Docker: start Postgres and Redis, then

    npm ci
    ENABLE_EVAL=true npm start
    npm test                           # needs Postgres and Redis. WIPES the database and Redis it points at
    ORDERS=200 RIDERS=100 npm run simulate

Settings are listed in `.env.example` and `src/config.js`. The app does not read `.env` by itself
(use `node --env-file=.env src/server.js`).

## Architecture

    HTTP API ──> PostgreSQL (orders, offers, capacity: source of truth)
       │  └────> Redis GEO (rider locations)
       └──READY──> BullMQ queue ──> dispatch worker ──> offers
    status / location ──> Redis pub/sub ──> SSE ──> customer

One deployable. `RUN_WORKER=false` gives an API-only instance.

| Module | Job |
|---|---|
| `modules/orders.js` | state machine, idempotent creation |
| `modules/dispatch.js` | offers, timeouts, accept, recovery sweep |
| `modules/locations.js` | pings, nearest rider, offline |
| `modules/tracking.js` | SSE events, ETA, rider route |
| `modules/payments.js` | signed webhook |
| `modules/support.js` | grounded support, delay classification |

## API

| Call | Who | Body |
|---|---|---|
| `POST /api/auth/register`, `/login` | anyone | `role, name, email, password, location` |
| `POST /api/orders` + `Idempotency-Key` | customer | `{restaurant_id, items:[{name,quantity,price}], drop_location?}` |
| `POST /api/orders/:id/status` | by role | `{status, reason?}` |
| `GET /api/orders/:id` | owner | |
| `GET /api/orders/:id/track` | owner | SSE |
| `POST /api/riders/:id/location` | that rider | `{lat,lng}` |
| `GET /api/riders/:id/offers`, `/route` | that rider | |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider | |
| `POST /api/payments/webhook` | signed | see below |
| `POST /api/support/ask` | customer | `{question, order_id?}` |
| `GET /api/ops/delays` | admin | |
| `POST /api/eval/actors` | only if `ENABLE_EVAL=true` | |

Errors are always `{"error":{"code","message","details?"}}`.

### State machine

| From | To | Allowed |
|---|---|---|
| PLACED | ACCEPTED (only when paid) | restaurant, admin |
| PLACED | CANCELLED | customer, restaurant, admin |
| ACCEPTED | READY | restaurant, admin |
| ACCEPTED | CANCELLED | restaurant, admin |
| READY | PICKED_UP (rider required) | assigned rider, admin |
| READY | CANCELLED | admin |
| PICKED_UP | DELIVERED | assigned rider, admin |

Cancelling a paid order sets `payment_status` to `REFUND_PENDING`.

### Tracking (SSE)

`Authorization: Bearer <token>`, or `?token=` for browser `EventSource`.
Events: `snapshot` on connect, then `status` and `location`. Each carries `status`, `rider_location`, `eta_seconds`.

    curl -N "http://localhost:3000/api/orders/$ORDER_ID/track?token=$TOKEN"

ETA = straight-line distance x 1.3 / smoothed rider speed, along the rider's remaining stops,
plus 60 s per stop. Before assignment it uses a 15 minute preparation estimate.

### Payment webhook

`X-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Bad or older than 5 minutes: 401.
A repeated event id returns 200 `{"duplicate":true}` and changes nothing. Wrong amount: 422.

### Support

Facts come from two tools scoped to the caller. Without an LLM the answer is built from a template.
Set `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL` to let a model phrase it; a reply naming any status other
than the real one is discarded. This check covers status names only, not every possible false claim.

## Bonus features

- **Batching:** a rider already collecting from the same restaurant, with drops within 2 km, gets the second
  order if they are at most 1 km farther than the nearest free rider. See `GET /api/riders/:id/route`.
- **Rate limiting:** 1200/min per token, 120/min location, 30/min auth, 20/min support. 429 `RATE_LIMITED`.
  Counters are per instance.

## Deploy (Vercel)

The API runs as one Vercel Function (`src/server.js`); the dispatch worker runs as a Vercel Daemon
(`Dockerfile.worker`, public beta, production deployments only). Both are set up in `vercel.json`.

1. Import the repository as a project.
2. In Storage, add Postgres (Neon) and Redis, both near Mumbai, and connect them to the project.
   The app reads `DATABASE_URL` and `REDIS_URL` (a `redis://` or `rediss://` URL).
3. Set `JWT_SECRET`, `PAYMENT_WEBHOOK_SECRET` and `ENABLE_EVAL`, then deploy to production.

On Hobby a 1 GiB daemon gets about 420 running hours a month, then stops until the next month.
Stop it after evaluation. An SSE connection ends at the function time limit; `EventSource` reconnects
and receives a fresh snapshot.

## Deploy (Render)

`render.yaml` is a Blueprint: in Render choose New > Blueprint and select the repo.
Free tier limits to know (see Render's docs): the web service sleeps after 15 idle minutes and takes about a
minute to wake, the free database expires after 30 days, and the free Key Value store is lost on restart
(the app rebuilds from Postgres and new pings). Turn `ENABLE_EVAL` off after evaluation: that endpoint has no auth.

## Known limits

- Item prices come from the client; there is no menu service.
- A rider who goes silent after accepting keeps the order. Admin can cancel it before pickup; there is no reassignment.
- Each location event for a watched order reads Postgres. Cache it before scaling to many watchers.
- Route order is nearest-first, not optimal (enough for two orders).
