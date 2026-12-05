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
capacity benchmark. Latency includes loopback port-forwarding and the local host.

The Kind API server binds loopback. The absolute 5 GiB disk eviction floor applies
only to the new demo cluster, to accommodate a large workstation filesystem that
is mostly occupied; the runner must reject less than 10 GiB free space. Existing
clusters, contexts, host settings and Docker images are not cleaned or pruned.

Sources: [Kind configuration](https://kind.sigs.k8s.io/docs/user/configuration/),
[official Kind 0.33.0 release and node digest](https://github.com/kubernetes-sigs/kind/releases/tag/v0.33.0),
[k6 thresholds](https://grafana.com/docs/k6/latest/using-k6/thresholds/).
