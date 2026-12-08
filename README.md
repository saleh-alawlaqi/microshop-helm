# Microshop: 5 microservices + frontend + Postgres + Redis

```
 Browser (frontend/)
    │  HTTP  /  and  /api/*
    ▼
 ┌──────────────┐  JWT auth · Redis rate-limit · token revocation · serves the SPA
 │   gateway    │──────────────────────────────────────────────────────────────┐
 └──┬────┬────┬─┘                                                              │
    │    │    │    (x-internal-token + x-user-* headers)                       │
    ▼    ▼    ▼                       ▼                                         │
 user-svc  product-svc ◄── HTTP ── order-svc        notification-svc           │
 :3001     :3002     (reserve/release) :3003          :3004                     │
    │         │                         │                ▲                      │
    │         │                         │   Redis Stream │ "events"             │
    └─────────┴──── publish events ─────┴───────────────┘                      │
    │         │                         │                │                      │
 users_db  products_db              orders_db      notifications_db   (Postgres, one DB per service)
    └─────────────── Redis: cache · sessions/revocation · rate limit · event stream ──┘
```

| Service | Responsibility | Data | Cache / Redis use |
|---|---|---|---|
| **gateway** | Single entry point, JWT verification, routing, frontend hosting, aggregated `/api/health` | none | rate limiting, revoked-token check |
| **user-service** | Register / login / logout / profile / admin user list | `users_db` | profile cache, token blacklist, login brute-force counter |
| **product-service** | Catalogue + admin CRUD + atomic stock reservation | `products_db` | cache-aside for list & items, invalidated on every write |
| **order-service** | Place / list / cancel orders (saga: reserve stock → persist → compensate on failure), idempotency keys | `orders_db` | per-user order cache, idempotency keys |
| **notification-service** | Consumes domain events and creates in-app notifications | `notifications_db` | Redis Streams consumer group, unread-count cache |

Events on the `events` stream: `user.registered`, `order.created`, `order.cancelled`, `product.created`.

## Run with Docker (recommended)

```bash
cp .env.example .env        # change secrets for anything non-local
docker compose up --build
```
Open **http://localhost:8080**. Admin demo account: `admin@shop.local` / `admin123`.

Only the gateway is exposed. To run the tests against the compose stack, also expose Postgres/Redis
(e.g. a `docker-compose.override.yml` mapping `5432:5432` and `6379:6379`) then:

```bash
./scripts/test.sh
```

## Run without Docker

Needs Node 20+, PostgreSQL 14+ binaries and `redis-server` on the PATH (run as a non-root user):

```bash
./scripts/run-local.sh           # starts Postgres(5433), Redis(6380), all services, gateway(8080)
./scripts/run-local.sh --test    # same, then runs the API/integration suite
```

## Tests

* `tests/e2e.test.js`: 21 API/integration tests through the gateway, checking Postgres and Redis directly:
  health of every service's DB + cache, frontend serving, security (gateway bypass, header spoofing,
  path traversal to internal routes, roles), registration/login/bcrypt storage, cache HIT/MISS and
  invalidation, cross-service ordering, no partial reservation on insufficient stock, idempotency,
  order isolation between users, cancel → stock release, **no overselling under 12 concurrent orders**,
  async notifications via Redis Streams (all events acked), logout revocation, rate-limit headers.
* `tests/ui.test.js`: 3 headless-browser tests of the real frontend: register → shop → cart → order →
  stock updates → notifications badge → cancel → logout, plus the admin flow and error handling.

## API (through the gateway)

| Method | Path | Auth |
|---|---|---|
| POST | `/api/users/register`, `/api/users/login` | public |
| POST | `/api/users/logout` · GET/PATCH `/api/users/me` | user |
| GET | `/api/users` | admin |
| GET | `/api/products`, `/api/products/:id` | public |
| POST/PATCH/DELETE | `/api/products[/:id]` | admin |
| POST | `/api/orders` (optional `Idempotency-Key` header) | user |
| GET | `/api/orders`, `/api/orders/:id` · POST `/api/orders/:id/cancel` | user (own) / admin |
| GET | `/api/notifications`, `/api/notifications/unread-count` | user |
| POST | `/api/notifications/:id/read`, `/api/notifications/read-all` | user |
| GET | `/api/health` | public |

## Project layout

```
docker-compose.yml   infra/postgres/init.sql   .env.example
frontend/            index.html · app.js · styles.css (vanilla JS, no build step)
services/<name>/     package.json · Dockerfile · src/index.js · src/lib/ (copied from shared/)
shared/lib/          log · db · redis (cache + events) · http (app, auth, errors)
scripts/             run-local.sh · test.sh · sync-shared.sh
tests/               e2e.test.js · ui.test.js
```

Each service ships its own copy of `shared/lib` so it can be built and deployed independently.
Edit `shared/lib/*` then run `./scripts/sync-shared.sh`.

---

---

## Deployment on Minikube with Docker & Helm

After receiving the project, I containerized the services, created a Helm chart under `charts/microshop`, and deployed **Microshop** locally on **Minikube** so the frontend, gateway, microservices, PostgreSQL, and Redis run together:

- **Local Container Builds & Minikube Image Loading:**
- Built service images (`microshop-gateway`, `microshop-user-service`, `microshop-product-service`, `microshop-order-service`, and `microshop-notification-service`) via `Dockerfile` using `SERVICE_DIR`.
- Loaded the local images into Minikube using `minikube image load`.
- **Helm Chart & Configuration (`charts/microshop`):**
- Configured `Chart.yaml`, `values.yaml`, and templates for `ConfigMap`, `Secret`, `Deployment`, and `Service` across the gateway, four microservices, PostgreSQL, and Redis.
- Injected configuration values and secrets (`DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `INTERNAL_TOKEN`, and internal service URLs) via `envFrom`.
- **PostgreSQL Init Script & Frontend Static Files:**
- Mounted `infra/postgres/init.sql` into PostgreSQL through a `ConfigMap` and `volumeMounts`.
- Copied the frontend files (`index.html`, `app.js`, `styles.css`) into `/frontend` inside `microshop-gateway` and set `FRONTEND_DIR=/frontend` to resolve `404` responses on the frontend route.
- **Validation & Local Access:**
- Checked and deployed the release with `helm lint charts/microshop` and `helm upgrade --install microshop charts/microshop`, confirming pods are `Running` and `/api/health` returns `200 OK`.
- Accessed the application locally via `kubectl port-forward svc/microshop-gateway 8080:8080` at `http://localhost:8080`.
