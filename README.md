# TGS Backend

[![CI](https://github.com/lautaro-peralta/tgs-backend/actions/workflows/ci.yml/badge.svg)](https://github.com/lautaro-peralta/tgs-backend/actions/workflows/ci.yml)

REST API of **The Garrison System**, a sales management system themed after
*Peaky Blinders*: products, stock, sales, distributors, zones, and the bribes
owed to the authorities of each zone.

It is one half of a university project; the [GarrSYS](https://github.com/lautaro-peralta/garrsys)
repository has the live demo, the architecture and the team.

The API runs on Render's free plan, and a cron job pings it so it doesn't go to sleep.

**Stack:** Node 22 · TypeScript · Express 5 · MikroORM · PostgreSQL 16 · Zod · Redis (optional)

## Run it

You need Node 22, pnpm and PostgreSQL 16 on port 5432 (user and password
`postgres`, database `tpdesarrollo`).

```bash
pnpm install --frozen-lockfile
cp .env.example .env.development   # then set JWT_SECRET
pnpm build && pnpm schema:create   # first run on an empty local database only
pnpm seed                          # optional, before starting the API
pnpm start:dev
```

- API: <http://localhost:3000>
- Interactive docs (Swagger): <http://localhost:3000/api-docs>
- Sample login: `thomas.shelby` / `password123`

`pnpm seed` requires an empty local demo. Only `pnpm seed --reset-demo` replaces
existing demo data, and only in local `tpdesarrollo`. See [deployment and security](docs/07-SECURITY.md) before upgrading an existing API.

## Tests

```bash
pnpm test
```

The tests run against a real PostgreSQL database, `tgs_test`, which is created
and filled on every run. They cover login and roles, product search, stock and
bribes, including five buyers racing for the last unit. CI runs them on every
pull request.

## How it is organised

```text
src/
├── app.ts, server.ts   Express app and startup
├── config/             environment variables, validated with Zod
├── modules/            one folder per domain: entity, schema, controller, routes
└── shared/             database, middleware, services (email, cache), utilities
```

Two decisions worth a look in [`sale.controller.ts`](src/modules/sale/sale.controller.ts):

- A sale is a single transaction. Each product row is locked before its stock
  is checked, so two buyers can't take the same unit.
- When a sale includes illegal products, the bribe goes to the authority of the
  zone with the fewest bribes, and then to the one with the lowest rank.

## Upgrading an existing database

Databases created before December 2026 store money as integers. Run
[`scripts/migrate-money-columns.sql`](scripts/migrate-money-columns.sql) once to
keep the cents.

[`scripts/add-distributor-price.sql`](scripts/add-distributor-price.sql) adds the price
per distributor. Run it before deploying the code that uses it.

## Full documentation (in Spanish)

[Index](docs/INDEX.md) · [Quick start](docs/01-QUICK-START.md) ·
[Architecture](docs/02-ARCHITECTURE.md) · [Environment](docs/03-ENVIRONMENT-CONFIG.md) ·
[Database](docs/04-DATABASE.md) · [Authentication](docs/05-AUTHENTICATION.md) ·
[Endpoints](docs/06-API-ENDPOINTS.md) · [Security](docs/07-SECURITY.md)
