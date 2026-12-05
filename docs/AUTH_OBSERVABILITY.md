# Auth HTTP telemetry demo

The auth service has opt-in manual OpenTelemetry instrumentation for HTTP requests.
It exports server traces plus a request counter and duration histogram through
standard OTLP HTTP/JSON exporters. When `OTEL_ENABLED` is absent or not `true`,
the runtime does not initialize exporters.

## Signals and boundaries

- `http.server.request.count` counts completed or aborted requests.
- `http.server.request.duration` measures elapsed seconds to response completion.
- Server spans use the configured Express route template, method and status code.
  A request to `/api/users/123` must not create a distinct label for each user.
  Unmatched routes use `_unmatched`; unusual methods use `_OTHER`.
- W3C `traceparent` extraction preserves an incoming trace and establishes a server
  span. The Node context manager keeps child spans in that request across async
  continuations. No incoming header value is copied into span attributes.
- HTTP 5xx and aborted requests mark the server span as an error. A completed
  HTTP 4xx is counted with its status code, rather than treated as a server error.
- Request/response bodies, raw URLs, query strings, cookies, authorization headers
  and user IDs are deliberately excluded from telemetry attributes.

The default root trace sample ratio is `0.1`; override it with
`OTEL_AUTH_TRACE_SAMPLE_RATIO` between `0` and `1`. Existing sampled parent
contexts are respected. This is sampling of traces; request metrics still count
requests. Shutdown stops accepting HTTP traffic before flushing telemetry.
The duration histogram uses explicit subsecond boundaries in seconds. Shutdown
is shared across signals, attempts database cleanup and telemetry flushing even
if either fails, and has a ten-second total deadline.

Auth requires Node **22.15 or newer**, as required by the current OpenTelemetry
SDK. Its Docker build/runtime use Node 22, and the runtime image uses the
unprivileged `node` user. GitHub CI runs the exporter smoke check in the auth job.

These are manual **HTTP** spans and metrics. There are no MongoDB, NATS, Redis or
Stripe spans, no log exporter, no dashboard, alert rules or durable trace store in
this change. Existing application logging is separate: this instrumentation's
attribute exclusions do not establish that all application logs are redacted.
This demo does not establish a production SLO or a completed production rollout.

## Run the real exporter smoke check

From the repository root, using the same Node version as CI:

```sh
npm --prefix auth ci --no-audit --no-fund
npm --prefix auth run build
node tools/observability/otlp-smoke.cjs
```

The smoke script starts an ephemeral **loopback-only** mock OTLP receiver, sets
exporter environment variables before importing auth's built production telemetry
runtime, and starts a small Express harness with its real middleware. It sends a
synthetic HTTP request containing an incoming sampled `traceparent` and private
canary values in its URL/query/header/cookie, creates an async child span, then
closes the server and awaits telemetry shutdown to flush the actual exporters.
It checks the received HTTP/JSON trace and metric payloads, parent/child trace
correlation, async context continuity, the route template and canary exclusion.
It prints only a pass/fail summary, never the payloads or canary request.

The script explicitly overrides trace/metric OTLP endpoints and exporter headers
in its process, so it does not forward test signals to a configured remote backend.
It does not need a Collector, MongoDB, NATS, payment key or application deployment.
It tests transport and the middleware in isolation; it is not an end-to-end test
of auth routes, network failure retries or collector storage.

## Optional local Collector

The pinned [official Collector release 0.166.0](https://github.com/open-telemetry/opentelemetry-collector-releases/releases/tag/v0.166.0)
image is also pinned by digest in Compose. The demo receives OTLP HTTP on container port 4318. Compose publishes that port only
on host `127.0.0.1`. The process has memory limits, a memory limiter and batch
processor; the basic debug exporter prints signal summaries locally, without
persisting a telemetry database. No dashboard or public endpoint is created.

```sh
docker compose -f tools/observability/compose.yaml config --quiet
docker run --rm \
  -v "$PWD/tools/observability/collector.yaml:/etc/otelcol/config.yaml:ro" \
  otel/opentelemetry-collector:0.166.0 validate --config=/etc/otelcol/config.yaml
docker compose -f tools/observability/compose.yaml up -d
# Start your normal local auth process with these variables, before module import:
export OTEL_ENABLED=true
export OTEL_AUTH_TRACE_SAMPLE_RATIO=1
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
# Auth still needs its normal MongoDB and JWT configuration.
# In a second terminal, inspect summary output:
docker compose -f tools/observability/compose.yaml logs collector
# Shut down the demo after use:
docker compose -f tools/observability/compose.yaml down
```

If auth itself runs in another container, `127.0.0.1` means that container, not
the host. Put both containers on a dedicated network and use the Collector's
service name instead; do not expose the receiver publicly to work around this.
The demo has no authentication or TLS and is intended for local synthetic data.
A production design needs transport security, access control, capacity planning,
retention and a suitable telemetry backend.

## Verification record

On 2026-12-05 the real-exporter smoke passed locally on Node 24.22.3 with the auth
build using OpenTelemetry SDK 3.1.2 / Node SDK 0.302.0. It verified one counted
request and one duration observation with the route template, in addition to
trace correlation and canary exclusion. The syntax check and Compose configuration
check passed. The official digest-pinned Collector 0.166.0 image accepted
`collector.yaml` with its `validate` command; its temporary validation container
was removed. The optional Compose stack and a production deployment were not run.
