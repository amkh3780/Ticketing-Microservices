# Isolated auth reliability rehearsal

This directory owns a local-only, single-node Kind rehearsal for the fork's auth
service and one ephemeral MongoDB. It does not deploy tickets, orders, payments,
expiration, the client or NATS and therefore cannot establish full-system reliability.

The Kubernetes configuration deliberately has no ingress, NodePort, LoadBalancer,
PVC, real credentials or host-network pod. Auth uses development-mode cookies for
the synthetic loopback HTTP session; that is not a production cookie/TLS setup.
MongoDB has no authentication inside this dedicated disposable cluster and must
never be reused for sensitive data or exposed outside it. Auth images use local
loading and `imagePullPolicy: Never`; the fault scenario can select a missing
local image without contacting a registry.

The 1-iteration/s, 30-second k6 workload signs in and checks the session for a
synthetic account. Its error, check, dropped-iteration and p95/p99 thresholds
produce a nonzero exit status on failure. This is a small functional load rehearsal,
chosen below the existing 100-request/minute per-IP limiter, not a stress test or
capacity benchmark. Latency includes loopback port-forwarding and the local host. Kubernetes
port-forward selects one pod through the Service and pins that direct tunnel; it
does not test Service load balancing, ingress routing or multi-node failover.

The Kind API server binds loopback. The absolute 5 GiB disk eviction floor applies
only to the new demo cluster, to accommodate a large workstation filesystem that
is mostly occupied; the runner must reject less than 10 GiB free space. Existing
clusters, contexts, host settings and Docker images are not cleaned or pruned.

Sources: [Kind configuration](https://kind.sigs.k8s.io/docs/user/configuration/),
[official Kind 0.33.0 release and node digest](https://github.com/kubernetes-sigs/kind/releases/tag/v0.33.0),
[k6 thresholds](https://grafana.com/docs/k6/latest/using-k6/thresholds/).

## Run it

Prerequisites: Linux Docker daemon access, Python 3, `ip`, `kubectl` compatible
with Kubernetes 1.34, and official Kind 0.33 or newer. Verify the downloaded Kind
binary against its official release checksum. The node image and k6 image are
pinned by digest; the runner records the resolved MongoDB image ID and locally
built auth image ID. Allow space/time for those image downloads.

```sh
python3 tools/reliability/run.py --kind /path/to/verified/kind --preflight-only
python3 tools/reliability/run.py --kind /path/to/verified/kind
```

The preflight is read-only. The full command creates an unpredictable cluster
name, its own Docker bridge on `10.253.12.0/24` and a kubeconfig only under
`build/reliability/<run-id>/`. It rejects overlapping Docker subnets/host routes
before mutation. Override `--docker-subnet` with another verified private subnet
if needed; never prune existing networks or change Docker's address pools to make
room. Every Kubernetes command specifies both the private kubeconfig and exact
new context. Auth is exposed through a dynamically assigned loopback-only port.

For the optional issue13 local observability stack, the runner can attach **only**
its explicitly labelled demo Collector to the newly created network and derive
its reachable private IP. This is necessary because a pod's `127.0.0.1` is not
the workstation's loopback receiver. It detaches the Collector during cleanup;
the Collector's original stack is left running.

```sh
python3 tools/reliability/run.py --kind /path/to/verified/kind \
  --collector-container ticketing-observability-issue13-collector-1
```

The rehearsal verifies baseline liveness/readiness plus signup and authenticated
session behavior, then starts the thresholded k6 workload. It switches auth to a
missing **local** image and requires an `ErrImageNeverPull` pod state and nonzero
rollout status. With `maxUnavailable: 0`, the existing ready replica must continue
serving. It undoes to the recorded deployment revision, checks the exact recovered
image and repeats authenticated smoke checks. Recovery timing starts at the undo
command and ends after verified smoke success; it is not a measured outage time.

After the rollout workload completes, a separate dependency scenario scales only
the disposable MongoDB to zero. It allows up to 90 seconds for the driver's
connection-state detection, requires readiness 503 with liveness 200 and Kubernetes
unavailability, then recreates MongoDB and checks readiness/authentication recovery
without an auth restart or pod replacement (matching ready-pod UID and restart count). The MongoDB `emptyDir` loses its synthetic users when the
pod is deleted; the recovery check signs up a new synthetic user. This deliberately
expected database outage is separate from the no-error rollout load thresholds.

## Evidence and cleanup

The generated directory contains `result.json`, raw k6 summary JSON, tool output
and command timings. `passed` requires the intended rollout fault, verified undo,
all k6 thresholds and dependency recovery checks to succeed. `source_commit`,
working-tree status and the exact runner SHA-256 distinguish committed application
source from local tool edits. Keep failed runs as failed; never substitute a
runbook or a successful rendering for runtime evidence.

The runner terminates its port-forward/load process and deletes only the generated
cluster, generated bridge, temporary Collector attachment and unique local auth
image tag in `finally`, then verifies their absence. Cleanup leaks make the final
status fail; an already absent resource is accepted. It never prunes shared images or networks. Common downloaded
base/node/load images stay in Docker's cache. `--keep-cluster` deliberately retains
this demo for inspection and makes the operator responsible for its recorded
resources. The kubeconfig contains local cluster credentials: do not publish or
commit it. Publish only reviewed synthetic evidence, never cookies or full
application logs. `LOG_LEVEL=silent` suppresses request logging in this demo.

Passing this small one-host rehearsal establishes only the stated scenarios. It
does not establish production availability, capacity, backup recovery, distributed
correctness, a production SLO or reliability of the other ticketing services.

## Executed example: 2026-12-05

The [public aggregate](evidence/2026-12-05-summary.json) records an actual run from
clean commit `13aaa0d`, with Kubernetes 1.34.11 / Kind 0.33.0 and k6 2.4.0. Full raw
proof remains in the local ignored build directory. The published file omits
private addresses, resource/image/pod identifiers, command arguments, environment,
filesystem paths, logs and kubeconfig. A fixed whitelist retains only numeric
measurements, check booleans, generic step labels and public source hashes.

| Observation | Result in this local run |
| --- | --- |
| Thresholded HTTP requests | 63 |
| Functional checks | 62 passed / 0 failed |
| HTTP errors / dropped iterations | 0 / 0 |
| HTTP latency p95 / p99 | 46.686 ms / 49.531 ms |
| Intended rollout failure | Missing local image; rollout status nonzero |
| Explicit undo to authenticated smoke confirmation | 0.164 s |
| MongoDB pod stop to readiness 503, liveness 200 | 1.077 s |
| MongoDB restart to fresh authenticated smoke | 8.016 s |
| Auth identity through the database scenario | Same ready-pod UID; 0 restarts |
| Owned node/network/image cleanup | Absence verified |

The fast undo confirmation reused the preexisting ready replica and its pinned
port-forward tunnel. It is not outage duration or proof of Service/ingress
failover. Database-loss detection followed a graceful local MongoDB pod stop;
a stalled network partition can have a different driver detection delay. These
observations establish this one small synthetic run, not a production SLO.
The optional local Collector received auth telemetry during the run; dashboards
and alert behavior are maintained separately under `tools/observability`.

Generate the safe publication boundary locally or in CI; upload only its output:

```sh
python3 tools/reliability/public_summary.py build/reliability/<run-id> \
  --output build/public-summary.json
python3 -m unittest discover -s tools/reliability -p 'test_*.py'
```

The publication tests inject arbitrary private metadata and non-numeric values to
ensure unexpected raw fields are dropped and invalid aggregate types fail closed.
Never upload the whole `build/reliability` directory as a public CI artifact.

## GitHub Actions

`Reliability` runs deterministic Python publication/cleanup tests, overlay rendering
and a pinned k6 script inspection for relevant pull requests and master changes.
Those offline jobs create no Kubernetes cluster and send no load.

The full runtime job runs **only** through `workflow_dispatch` with `full_run=true`.
It downloads official Kind 0.33.0 and verifies the fixed release checksum
`aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d`
against the [official release asset](https://github.com/kubernetes-sigs/kind/releases/download/v0.33.0/kind-linux-amd64.sha256sum).
It has a 30-minute job limit, uses the same owned-resource runner without a
Collector, and uploads **only** the sanitizer-generated `build/public-summary.json`.
An early failure produces a safe partial/failure summary; raw build files,
kubeconfig and logs are never uploaded as artifacts. Each hosted execution is
separate evidence and does not replace the recorded local measurements.

Cleanup attempts are isolated: a timeout or missing tool is recorded by generic
error type while later cleanup, owned-resource absence checks and result writing
continue. Such failures make the final cleanup status fail closed. Deterministic
tests exercise timeout and OS-error cases; the successful runtime example above
remains tied to its original source hash.
