# Auth process health and readiness

Auth exposes two lightweight endpoints before JSON parsing, cookie/session
middleware and application rate limiting. Both still receive the normal Helmet
and CORS headers. They do not disclose connection strings or credentials.

| Endpoint | Meaning | Failure behavior |
| --- | --- | --- |
| `/api/users/healthz` | This HTTP process can answer a request | HTTP 200 while it can respond, including during dependency loss |
| `/api/users/readyz` | MongoDB connection is connected and shutdown has not started | HTTP 503 when disconnected or draining; HTTP 200 after reconnecting |

The Kubernetes auth deployment uses `/readyz` for readiness and `/healthz` for
liveness and startup. Startup allows up to 180 seconds for the initial MongoDB
connection/retry sequence. Dependency failure removes the pod from ready service
endpoints instead of restarting the process solely because MongoDB is down.
Mongoose continues its normal reconnect behavior.

On SIGTERM/SIGINT, readiness is marked false before HTTP draining begins. The
existing ten-second shutdown deadline still bounds draining and cleanup. Process
health does not establish database query latency or guarantee the next write will
succeed: readiness uses the driver's current connection state, without issuing a
database ping for every kubelet request. There may be a delay before a network
failure is detected by the driver.

Business routes remain rate limited at the existing 100 requests/minute per
configured client IP. Probe traffic does not consume that budget or set cookies.
Exclude both health routes from business latency/error SLI queries; their traffic
should not dilute authentication request measurements.

## Validation

From the repository root:

```sh
npm --prefix auth ci
npm --prefix auth run build
MONGOMS_VERSION=7.0.14 MONGOMS_DISTRO=ubuntu-22.04 \
  LOG_LEVEL=silent npm --prefix auth run test:ci
python3 tools/ci/check_manifests.py
```

The auth tests disconnect/reconnect a real temporary MongoDB instance to verify
503 → 200 readiness recovery and continued liveness, test draining state, send
more than 100 probe requests without throttling or session creation, and retain a
separate business-route rate-limit regression. Manifest rendering is offline and
does not contact the current Kubernetes context.
