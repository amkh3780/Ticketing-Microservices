# CI checks and a rollback rehearsal

## What CI proves

`CI` builds all six services from `npm ci` lockfiles on Node 22. The five server
services run their Jest suites independently, in non-watch mode, without
`--forceExit`. Failures in one service do not cancel the other matrix jobs.
The payments suite replaces the Stripe adapter: its assertions cover the amount,
currency, idempotency key, saved payment and rejected-charge behavior. It does
**not** verify Stripe's live API or attempt a real charge.

MongoDB tests use MongoDB 7.0.14 / wiredTiger and the Ubuntu 22.04 binary, matching
the runner. They close Mongoose before stopping the in-memory server. The first
run downloads the binary; do not disable TLS verification or substitute ABI
symlinks if a download/platform error occurs.

The stable `required` check fails unless every service and the manifest job pass.
Branch protection is not changed automatically; maintainers can require `required`
after verifying its first hosted run.

The `manifests` job renders `infra/k8s` and the canonical ephemeral overlay
`infra/k8s-ci`, checks selectors, resource budgets, application probes, volume
references and required secret references, and uploads the YAML as an artifact.
The old nested `infra/k8s/overlays/ci` was removed: it could not build under
Kustomize's normal load restrictions and duplicated patches.

Run the checks locally:

```sh
python3 -m pip install -r tools/ci/requirements.txt
python3 -m unittest discover -s tools/ci -p 'test_*.py'
python3 tools/ci/check_manifests.py

# Repeat for auth, tickets, orders, payments and expiration.
cd auth
npm ci --no-audit --no-fund
npm run build
MONGOMS_VERSION=7.0.14 MONGOMS_DISTRO=ubuntu-22.04 \
  MONGOMS_STORAGE_ENGINE=wiredTiger npm run test:ci
```

These are static repository contracts, not complete Kubernetes schema validation
or a cluster integration test. The base configuration expects externally supplied
`jwt-secret` and `stripe-secret`; the CI overlay contains explicit dummy values.
Committed demo secrets/TLS placeholders, mutable images, obsolete NATS Streaming,
probe behavior and the application's data consistency need a separate production
review. Successful rendering is not deployment readiness.

## Rehearse a release failure and rollback

Use a disposable cluster and namespace with synthetic data. This procedure is a
runbook; CI does not deploy to a cluster. It assumes application images already
exist and the demo can pass a baseline smoke test. Replace each example value
with the exact context/namespace and immutable image digest for your rehearsal.
Do not use `kubectl`'s implicit current context.

```sh
export REHEARSAL_CONTEXT=kind-ticketing-rehearsal
export REHEARSAL_NAMESPACE=ticketing-rehearsal
kubectl --context "$REHEARSAL_CONTEXT" cluster-info
kubectl --context "$REHEARSAL_CONTEXT" -n "$REHEARSAL_NAMESPACE" get deployments
kubectl --context "$REHEARSAL_CONTEXT" -n "$REHEARSAL_NAMESPACE" \
  rollout status deployment/auth-depl --timeout=120s
kubectl --context "$REHEARSAL_CONTEXT" -n "$REHEARSAL_NAMESPACE" \
  rollout history deployment/auth-depl
```

1. Record the currently running auth image digest and deployment revision. Verify
   the health endpoint and a synthetic signup/signin flow before injecting failure.
2. Set a deliberately nonexistent tag in this disposable namespace. The rollout
   must fail or time out; capture pod events and rollout output as evidence.
3. Undo to the previously recorded revision, wait for rollout completion, then
   repeat the **same** smoke checks. A completed rollout alone is insufficient.

```sh
kubectl --context "$REHEARSAL_CONTEXT" -n "$REHEARSAL_NAMESPACE" \
  set image deployment/auth-depl auth=ghcr.io/amkh3780/auth:rehearsal-missing-image
kubectl --context "$REHEARSAL_CONTEXT" -n "$REHEARSAL_NAMESPACE" \
  rollout status deployment/auth-depl --timeout=60s
# The previous command is expected to return nonzero; record it, do not hide it.
kubectl --context "$REHEARSAL_CONTEXT" -n "$REHEARSAL_NAMESPACE" get pods
kubectl --context "$REHEARSAL_CONTEXT" -n "$REHEARSAL_NAMESPACE" get events --sort-by=.lastTimestamp
# Set this to the revision recorded before the failed deployment:
export PREVIOUS_REVISION=1
kubectl --context "$REHEARSAL_CONTEXT" -n "$REHEARSAL_NAMESPACE" \
  rollout undo deployment/auth-depl --to-revision="$PREVIOUS_REVISION"
kubectl --context "$REHEARSAL_CONTEXT" -n "$REHEARSAL_NAMESPACE" \
  rollout status deployment/auth-depl --timeout=120s
```

Keep timestamp, commit SHA, image digest, revision, command exit statuses,
recovery duration and smoke-test results with the rehearsal issue. Never label an
unexecuted runbook as a successful recovery. Rolling back a Deployment changes
its pod template; it does not undo database writes or schema migrations.

## Recorded verification

On 2026-12-05, commit `b7318ba` completed all eight jobs on GitHub Actions:
[run 47506882674](https://github.com/amkh3780/Ticketing-Microservices/actions/runs/47506882674).
The six service builds, five Jest suites (70 test cases), six manifest-checker
unit cases, two rendered configurations and aggregate `required` check passed.
Subsequent commit checks remain visible in the PR; this record names one exact
verified revision rather than implying every future revision passes.

Independent review also requested exact payment gateway call counts, arguments
on the rejection path and explicit global test fixture typings so that a cold
single-file Jest run cannot depend on compilation order. The rejected-charge
assertion keeps the application's existing shared error handler's HTTP 400
contract; it additionally proves the gateway was reached and no success was
persisted or published. A real Stripe integration and an actual cluster rollback
were not executed in this change.
