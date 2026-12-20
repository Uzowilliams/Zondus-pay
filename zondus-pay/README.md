# Zondus Pay (practice fintech wallet)

![ci](https://github.com/YOUR-GITHUB-USERNAME/zondus-pay/actions/workflows/ci.yml/badge.svg)

![Architecture](docs/architecture.png)

A small wallet app built to practise the hard parts of money software. **Fake money only. Not for real customers.**

## What it shows
- **Whole-kobo integers** for money (no floating point).
- **Double-entry ledger**: every transaction writes entries that add up to zero. The ledger table is append-only (a database trigger blocks edits and deletes).
- **Safe transfers**: accounts are locked in id order, so simultaneous payments cannot overspend or deadlock.
- **Idempotency keys**: repeating the same request never moves money twice, even when ten copies arrive at once.
- **Signed webhooks**: funding is confirmed by an HMAC-SHA512 signed callback, verified over the raw body, and processed once.
- **Live updates**: Server-Sent Events to the browser, plus PostgreSQL LISTEN/NOTIFY so an event handled by one app copy reaches a browser connected to another.
- **Reconciliation endpoint** that proves the books add up.
- **Kubernetes-ready**: /health (liveness), /ready (readiness), graceful shutdown, secrets from environment variables.

## Run the tests
Needs PostgreSQL. With the four secrets set:

    export DATABASE_URL=postgres://USER:PASSWORD@HOST:5432/DBNAME
    export JWT_SECRET=...            # 16+ characters
    export WEBHOOK_SECRET=...        # 16+ characters
    export ADMIN_KEY=...             # 16+ characters
    export DEMO_MODE=true
    npm ci
    node server.js &
    node scripts/smoke.js http://localhost:8080

The smoke test runs 46 checks (accounts, webhooks, transfers, races, live updates, reconciliation). Pass a second URL to also prove live updates cross between two app copies.

## Not covered (on purpose)
Real payment-provider integration, KYC, licences, rate limiting shared across copies, refresh tokens, and webhook timestamp checks. A real fintech needs all of these and regulatory approval.
