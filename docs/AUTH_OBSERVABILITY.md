# Auth HTTP telemetry and the local observability demo

Auth has opt-in manual OpenTelemetry HTTP instrumentation. The local demo connects
its OTLP HTTP/JSON metrics to the official Collector, Prometheus and a provisioned
Grafana dashboard. All host ports bind to loopback. The images are pinned by version
and digest; data is temporary and each container has CPU and memory limits.

## Start the interactive demo

From the repository root, with Docker Compose and Node 22.15 or newer:

```sh
npm --prefix auth ci --no-audit --no-fund
npm --prefix auth run build
docker compose -f tools/observability/compose.yaml up -d
node tools/observability/generate-traffic.cjs
```

Open [the auth dashboard](http://127.0.0.1:3001/d/ticketing-auth) or
[Prometheus](http://127.0.0.1:9090). Grafana provides anonymous **Viewer** access;
login, basic authentication, signup and initial admin creation are disabled. It
uses its bundled Prometheus plugin; background plugin installs/updates and update
checks are disabled. No password, external data source or notification account is
needed. This access mode is only for the loopback demo with synthetic data.

The generator sends about five business requests per second for 25 seconds to a
loopback Express harness using auth's built production middleware. It includes
successful, client-error, server-error and deliberately slower requests. The
harness is **not the deployed auth application**, does not use MongoDB or real
accounts, and is not a capacity benchmark. Its OTLP endpoint is restricted to
loopback and exporter endpoint/header variables are overridden in that process.
`DEMO_TRAFFIC_SECONDS` supports 10–120 seconds and `DEMO_REQUESTS_PER_SECOND` 1–20.
Use `DEMO_OTLP_ENDPOINT` for an alternate loopback Collector port.

The harness intentionally uses the same service name as auth. Concurrent harness
and real-auth traffic is combined in the service dashboard, with separate process
identities preventing cumulative stream collisions. For application-only results,
stop the harness and allow its series/rate window to age out, or use a separate
demo project. Combined synthetic traffic is not a measurement of deployed auth.

The metrics reader exports every ten seconds; Prometheus scrapes and evaluates
rules every five seconds. Initial panels need multiple samples, and a two-minute
rate window is still warming up after startup. Generate traffic again if the
interactive demo has been idle. A running, previously exercised auth process
continues periodic metric exports even when traffic stops. Exporter series expire
60 seconds after updates stop, allowing missing telemetry to be detected.

Stop only this demo when finished; its in-memory database and time series vanish:

```sh
docker compose -f tools/observability/compose.yaml down --volumes
```

The optional `OTLP_PORT`, `PROMETHEUS_PORT` and `GRAFANA_PORT` variables change host
ports (defaults 4318, 9090 and 3001). If Docker's auto-address pools are exhausted,
choose a private subnet that overlaps neither host routes nor existing Docker
networks and add the explicit-IPAM override:

```sh
# Example only: verify this range is unused on your own host first.
DEMO_SUBNET=10.253.13.0/28 docker compose \
  -f tools/observability/compose.yaml \
  -f tools/observability/compose.network.yaml up -d
# Use the same files and DEMO_SUBNET value for down.
```

Do not prune existing Docker networks to make room for this demo.

## Dashboard, metric names and alert meanings

The dashboard provisions its datasource and queries from the repository. It shows
business request rate, 5xx fraction, p95 duration, response rates by status,
Collector scrape status, separate probe traffic and firing alerts. Health and
readiness routes `/api/users/healthz` and `/api/users/readyz` are excluded from the
business rate, error and latency calculations. They still establish telemetry
presence. No data is displayed as unknown, rather than converted into healthy zero.

The actual Collector exporter exposes these classic Prometheus metric names:

- `http_server_request_count_total`
- `http_server_request_duration_seconds_bucket`, `_count` and `_sum`

Selectors use `service_name="ticketing-auth"`, `http_route` and bounded status and
method labels. A random UUID `service.instance.id` is generated once per telemetry
process and preserved as `service_instance_id`; it does not expose hostnames.
Recording rules sum across these distinct streams; p95 uses the sum of bucket
rates grouped by `le`. It is an estimate from explicit histogram buckets, not an
individual request percentile computed from raw traces. The 5xx numerator excludes
4xx and client aborts; the denominator includes all non-probe requests. Aborted
request durations remain observations. These are deliberate demo definitions,
not a complete availability specification.

| Rule | Condition and hold time | Interpretation |
| --- | --- | --- |
| `TicketingCollectorUnavailable` | Scrape fails or target disappears for 30 seconds | Check Collector/network/scrape configuration before application panels. |
| `TicketingAuthTelemetryMissing` | No auth request series for one minute while Collector is reachable | Check app health and OTLP configuration; a new app needs an initial request. Expiration adds up to 60 seconds before the missing condition begins. |
| `TicketingAuthServerErrorRatioHigh` | 5xx fraction above 5% for two minutes, with more than 0.5 business requests/s | A demo error threshold with a low-traffic guard. |
| `TicketingAuthLatencyHigh` | Estimated p95 above 0.5 seconds for two minutes, with the same traffic guard | Investigate measured application/database latency. |

The missing-app alert is suppressed while the Collector is unavailable. These
thresholds are examples and are not a production SLO. Prometheus evaluates them
and Grafana lists firing alerts. **No Alertmanager or external notification delivery
is configured.** A healthy empty alert table differs from a datasource query error.
The missing-app rule detects absence of the entire service, not loss of one
replica while another continues exporting.

## Reproduce the automated checks

```sh
# All nine deterministic scenarios, without running the stack:
docker run --rm --network none --entrypoint promtool \
  -v "$PWD/tools/observability/prometheus:/etc/prometheus:ro" \
  --workdir /etc/prometheus \
  prom/prometheus:v3.16.0@sha256:e04987641b57704f408e31f6373ba4138ecf27cb4a165d24aabb6c38fddd0f06 \
  test rules rule-tests.yaml

# Real pipeline, on random loopback ports, with automatic owned-resource cleanup:
DEMO_REPORT_PATH=/tmp/observability-report.json node tools/observability/check-stack.cjs
# If necessary, also pass a verified unused DEMO_SUBNET.
```

Rule tests cover healthy values, sustained errors, latency, high-error probes,
low traffic, missing app telemetry, Collector failure/recovery, an absent scrape
target and counter reset behavior. The pipeline checker validates image pins and
loopback bindings, official Collector config and all rule tests. It then creates
a uniquely named Compose project, starts two independent middleware producers,
verifies their two UUID identities survive and their counters aggregate correctly,
checks Prometheus RED values and the provisioned Grafana dashboard and
its datasource query path, and stops **only its own Collector** to verify a real
firing availability alert. It removes its containers, volumes and network in the
cleanup path. The interactive demo and unrelated stacks are not stopped.

The dedicated `Observability demo` GitHub workflow runs this check on Node 22 and
uploads a measured JSON report with the commit, actual time, images, results and
limitations. Its producer is synthetic. It does not exercise application routes,
a database, real users, a production deployment, notification delivery or a durable
trace store. Actual auth route, readiness and rollback checks are separate work.

## Instrumentation boundaries and real auth configuration

Set `OTEL_ENABLED=true` before importing the runtime to enable exporters. With the
variable absent or not exactly `true`, exporters do not initialize. Root trace
sampling defaults to `0.1`; `OTEL_AUTH_TRACE_SAMPLE_RATIO` accepts 0–1 and sampled
parent contexts are respected. Metrics count all observed requests. The manual
HTTP spans preserve W3C trace context and async child continuity. HTTP 5xx and
aborts mark errors; completed 4xx responses do not.

Raw URLs, queries, bodies, cookies, authorization headers and user identifiers are
excluded from metric/span attributes. Routes use configured Express templates;
unmatched routes use `_unmatched` and unusual methods `_OTHER`. Resource
identification does not require hostnames. Existing application logs are separate:
these exclusions do not prove all application logging is redacted. No database,
NATS, Redis or Stripe instrumentation is added here. Trace summaries go only to
the local Collector debug exporter; there is no durable trace backend.

For a normal local auth process, retain its required MongoDB/JWT configuration
and explicitly select the local endpoints before startup:

```sh
export OTEL_ENABLED=true
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4318/v1/traces
export OTEL_EXPORTER_OTLP_METRICS_ENDPOINT=http://127.0.0.1:4318/v1/metrics
export OTEL_EXPORTER_OTLP_HEADERS=
export OTEL_EXPORTER_OTLP_TRACES_HEADERS=
export OTEL_EXPORTER_OTLP_METRICS_HEADERS=
```

If auth runs in another container, loopback means that container. Use a dedicated
network and derive the reachable Collector endpoint; do not expose its host port
publicly. Auth requires Node 22.15 or newer; its Docker runtime uses the unprivileged
Node user. Shutdown drains HTTP, attempts all resource cleanup and flushes telemetry
under a ten-second deadline. The separate `otlp-smoke.cjs` check verifies actual
HTTP/JSON exports, trace parenting, async context and private-canary exclusion.

## Primary configuration references

- [Collector Prometheus exporter at the pinned release](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/v0.166.0/exporter/prometheusexporter/README.md): core distribution support, name translation, expiration and selected resource labels.
- [Prometheus rule testing](https://prometheus.io/docs/prometheus/latest/configuration/unit_testing_rules/): synthetic series and exact expected alert/recording results.
- [Grafana provisioning](https://grafana.com/docs/grafana/latest/administration/provisioning/): datasource and dashboard files managed in Git.
- [Grafana Prometheus datasource](https://grafana.com/docs/grafana/latest/datasources/prometheus/configure/): the datasource uses the internal Compose service name, rather than its own loopback.
