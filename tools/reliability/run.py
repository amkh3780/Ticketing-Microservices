#!/usr/bin/env python3
"""Execute a small synthetic rehearsal against a NEW disposable Kind cluster."""
import argparse
from datetime import datetime, timezone
import ipaddress
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
from urllib.parse import urlsplit
from urllib.request import Request, urlopen
from urllib.error import HTTPError
import uuid

ROOT = Path(__file__).resolve().parents[2]
NODE = 'kindest/node:v1.34.11@sha256:44e222ee2132dab25ff87301682f89eb82c7880ea3a1bf543bfe9708fd08d67d'
K6 = 'grafana/k6:2.4.0@sha256:d41bb79cd8de5a7ad619b53570e3712633e8bff0937010a5c6c57a4747e7a276'
MONGO = 'mongo:7.0.14'


def attempt_cleanup(label, operation, failures):
    """An individual cleanup failure must not skip later cleanup or evidence."""
    try:
        return operation()
    except Exception as error:
        failures.append({'step': label, 'error_type': type(error).__name__})
        return None


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--kind', default=shutil.which('kind'), help='Kind >= 0.33 binary')
    parser.add_argument('--otel-endpoint', help='Optional HTTP Collector endpoint reachable from the demo pod; private IP only')
    parser.add_argument('--docker-subnet', default='10.253.12.0/24', help='Dedicated nonoverlapping private Docker subnet')
    parser.add_argument('--collector-container', help='Attach only the issue13 demo Collector to the new demo network')
    parser.add_argument('--keep-cluster', action='store_true', help='Explicitly retain this newly created cluster for inspection')
    parser.add_argument('--preflight-only', action='store_true', help='Read-only environment and configuration checks')
    args = parser.parse_args()
    if not args.kind:
        parser.error('Install Kind >= 0.33 or pass --kind')
    if args.otel_endpoint:
        parsed = urlsplit(args.otel_endpoint)
        try:
            private = ipaddress.ip_address(parsed.hostname).is_private
        except ValueError:
            private = False
        if parsed.scheme != 'http' or not private or parsed.username or parsed.password or parsed.path not in ('', '/'):
            parser.error('--otel-endpoint must be an explicit private-IP http://IP:PORT without credentials/path')
    if args.otel_endpoint and args.collector_container:
        parser.error('Choose either an explicit endpoint or the owned demo Collector')
    subnet = ipaddress.ip_network(args.docker_subnet)
    rfc1918 = [ipaddress.ip_network(c) for c in ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')]
    if subnet.version != 4 or subnet.prefixlen < 24 or not any(subnet.subnet_of(parent) for parent in rfc1918):
        parser.error('Use an RFC1918 IPv4 Docker subnet no larger than /24')
    network_ids = subprocess.check_output(['docker', 'network', 'ls', '-q'], text=True).split()
    occupied = []
    if network_ids:
        networks = json.loads(subprocess.check_output(['docker', 'network', 'inspect', *network_ids], text=True))
        occupied += [ipaddress.ip_network(c['Subnet']) for n in networks for c in (n.get('IPAM', {}).get('Config') or []) if c.get('Subnet')]
    routes = json.loads(subprocess.check_output(['ip', '-j', 'route'], text=True))
    occupied += [ipaddress.ip_network(r['dst']) for r in routes if r.get('dst') not in (None, 'default')]
    if any(subnet.version == other.version and subnet.overlaps(other) for other in occupied):
        parser.error('Requested demo Docker subnet overlaps an existing network/route; select another explicit subnet')
    if args.collector_container:
        info = json.loads(subprocess.check_output(['docker', 'inspect', args.collector_container], text=True))[0]
        labels = info.get('Config', {}).get('Labels', {}) or {}
        if labels.get('com.docker.compose.service') != 'collector' or labels.get('com.docker.compose.project') != 'ticketing-observability-issue13':
            parser.error('Refusing to attach a container other than the explicitly owned issue13 Collector')
    kind_version = subprocess.check_output([args.kind, 'version'], text=True).strip()
    version = re.search(r'v(\d+)\.(\d+)\.(\d+)', kind_version)
    if not version or tuple(map(int, version.groups())) < (0, 33, 0):
        parser.error('This pinned node image requires the verified Kind >= 0.33 toolchain')
    free = shutil.disk_usage(ROOT).free
    if free < 10 * 1024**3:
        parser.error('At least 10 GiB free workspace disk is required before this demo')
    subprocess.run(['docker', 'info', '--format', '{{.ServerVersion}}'], check=True)
    subprocess.run(['kubectl', 'kustomize', 'tools/reliability/k8s'], cwd=ROOT,
                   check=True, stdout=subprocess.DEVNULL)
    if args.preflight_only:
        print(f'Preflight passed: {kind_version}, {free // 1024**3} GiB free, isolated overlay renders; no cluster changed.')
        return 0

    suffix = uuid.uuid4().hex[:8]
    run_id = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + suffix
    cluster = 'ticketing-r12-' + suffix
    context = 'kind-' + cluster
    namespace = 'ticketing-reliability'
    image = 'ticketing-auth-reliability:' + run_id.lower()
    load_name = 'ticketing-k6-' + suffix
    out = ROOT / 'build/reliability' / run_id
    out.mkdir(parents=True)
    kubeconfig = out / 'kubeconfig'
    events = []
    state = {
        'run_id': run_id, 'started_at': datetime.now(timezone.utc).isoformat(),
        'source_commit': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip(),
        'source_tree_dirty': bool(subprocess.check_output(['git', 'status', '--porcelain'], cwd=ROOT, text=True).strip()),
        'runner_sha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        'kind': kind_version, 'node_image': NODE, 'load_image': K6,
        'cluster': cluster, 'context': context, 'namespace': namespace,
        'scope': 'auth plus ephemeral MongoDB only; 1 iteration/s synthetic signin/session rehearsal',
        'passed': False, 'events': events,
    }
    network_created = False
    collector_attached = False
    kind_env = dict(os.environ, KIND_EXPERIMENTAL_DOCKER_NETWORK=cluster)
    created = False
    built = False
    forward = None
    load = None
    forward_log = None
    load_log = None

    def run(label, command, *, check=True, timeout=600, env=None):
        started = time.monotonic()
        stamp = datetime.now(timezone.utc).isoformat()
        print(label, flush=True)
        result = subprocess.run(command, cwd=ROOT, text=True, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, timeout=timeout, env=env)
        (out / (label + '.log')).write_text(result.stdout)
        events.append({'step': label, 'at': stamp, 'seconds': round(time.monotonic() - started, 3),
                       'exit_code': result.returncode, 'command': command})
        if check and result.returncode:
            raise RuntimeError(f'{label} exited {result.returncode}; see {out / (label + ".log")}')
        return result

    def kubectl(label, *command, **kwargs):
        return run(label, ['kubectl', '--kubeconfig', str(kubeconfig), '--context', context,
                           '--namespace', namespace, *command], **kwargs)

    def json_status(path):
        try:
            response = urlopen('http://127.0.0.1:' + str(port) + path, timeout=5)
        except HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)

    def smoke(label):
        start = time.monotonic()
        assert json_status('/api/users/healthz')[0] == 200
        assert json_status('/api/users/readyz')[0] == 200
        payload = json.dumps({'email': 'smoke-' + suffix + '@example.invalid', 'password': 'synthetic-test-only'}).encode()
        endpoint = '/api/users/signup' if label in ('baseline', 'database_recovery') else '/api/users/signin'
        request = Request('http://127.0.0.1:' + str(port) + endpoint, data=payload,
                          headers={'content-type': 'application/json'}, method='POST')
        with urlopen(request, timeout=10) as response:
            assert response.status == 201
            cookie = response.headers.get('Set-Cookie')
            assert cookie, 'HTTP demo must return a synthetic session cookie'
        request = Request('http://127.0.0.1:' + str(port) + '/api/users/currentuser', headers={'cookie': cookie})
        with urlopen(request, timeout=5) as response:
            assert json.load(response)['currentUser']['email'] == 'smoke-' + suffix + '@example.invalid'
        state[label + '_smoke'] = {'passed': True, 'seconds': round(time.monotonic() - start, 3),
                                  'checks': ['liveness', 'readiness', 'synthetic signup/signin', 'authenticated currentuser']}

    try:
        # Never reuse an existing cluster, context, image tag or default kubeconfig.
        existing = subprocess.check_output([args.kind, 'get', 'clusters'], text=True).splitlines()
        if cluster in existing:
            raise RuntimeError('Refusing to reuse an existing cluster')
        run('build-auth-image', ['docker', 'build', '-t', image, 'auth'], timeout=900)
        built = True
        run('pull-mongo', ['docker', 'pull', MONGO], timeout=600)
        run('pull-k6', ['docker', 'pull', K6], timeout=600)
        state['auth_image_id'] = run('auth-image-id', ['docker', 'image', 'inspect', image, '--format', '{{.Id}}']).stdout.strip()
        state['mongo_image_id'] = run('mongo-image-id', ['docker', 'image', 'inspect', MONGO, '--format', '{{.Id}}']).stdout.strip()
        run('create-own-network', ['docker', 'network', 'create', '--driver', 'bridge',
                                  '--subnet', str(subnet), '--label', 'ticketing-rehearsal=' + run_id, cluster])
        network_created = True
        state['docker_network'] = cluster
        state['docker_subnet'] = str(subnet)
        if args.collector_container:
            run('attach-demo-collector', ['docker', 'network', 'connect', cluster, args.collector_container])
            collector_attached = True
            fmt = '{{with index .NetworkSettings.Networks "' + cluster + '"}}{{.IPAddress}}{{end}}'
            collector_ip = run('demo-collector-ip', ['docker', 'inspect', '--format', fmt, args.collector_container]).stdout.strip()
            args.otel_endpoint = 'http://' + collector_ip + ':4318'
            state['collector_endpoint'] = args.otel_endpoint
        # Mark ownership before invoking create so partial failures are also cleaned.
        created = True
        run('create-kind', [args.kind, 'create', 'cluster', '--name', cluster,
                           '--kubeconfig', str(kubeconfig), '--config', 'tools/reliability/kind.yaml',
                           '--image', NODE, '--wait', '120s'], timeout=300, env=kind_env)
        run('load-local-images', [args.kind, 'load', 'docker-image', '--name', cluster, image, MONGO], timeout=300, env=kind_env)
        kubectl('create-namespace', 'create', 'namespace', namespace)
        kubectl('apply-demo', 'apply', '-k', 'tools/reliability/k8s')
        kubectl('set-local-image', 'set', 'image', 'deployment/auth', 'auth=' + image)
        if args.otel_endpoint:
            kubectl('enable-demo-telemetry', 'set', 'env', 'deployment/auth', 'OTEL_ENABLED=true',
                    'OTEL_AUTH_TRACE_SAMPLE_RATIO=1', 'OTEL_EXPORTER_OTLP_ENDPOINT=' + args.otel_endpoint)
        kubectl('wait-mongo', 'rollout', 'status', 'deployment/mongo', '--timeout=120s', timeout=150)
        kubectl('wait-auth', 'rollout', 'status', 'deployment/auth', '--timeout=120s', timeout=150)
        deployment = json.loads(kubectl('baseline-deployment', 'get', 'deployment/auth', '-o', 'json').stdout)
        previous = deployment['metadata']['annotations']['deployment.kubernetes.io/revision']
        state['baseline_revision'] = previous
        forward_log = open(out / 'port-forward.log', 'w+')
        forward = subprocess.Popen(['kubectl', '--kubeconfig', str(kubeconfig), '--context', context,
                                    '--namespace', namespace, 'port-forward', '--address', '127.0.0.1',
                                    'service/auth', ':3000'], stdout=forward_log, stderr=subprocess.STDOUT, cwd=ROOT)
        deadline = time.monotonic() + 20
        port = None
        while time.monotonic() < deadline:
            forward_log.flush()
            text = (out / 'port-forward.log').read_text()
            found = re.search(r'Forwarding from 127\.0\.0\.1:(\d+)', text)
            if found:
                port = int(found.group(1))
                break
            if forward.poll() is not None:
                raise RuntimeError('Port-forward terminated before listening')
            time.sleep(0.1)
        if not port:
            raise RuntimeError('Port-forward did not publish its loopback port')
        state['loopback_port'] = port
        smoke('baseline')
        load_log = open(out / 'k6.log', 'w')
        load = subprocess.Popen(['docker', 'run', '--rm', '--name', load_name, '--network', 'host',
                                 '--label', 'ticketing-rehearsal=' + run_id, '--cpus', '0.5', '--memory', '256m', '--user', f'{os.getuid()}:{os.getgid()}',
                                 '-e', f'BASE_URL=http://127.0.0.1:{port}', '-e', 'RUN_ID=' + suffix,
                                 '-v', str(ROOT / 'tools/reliability') + ':/scripts:ro',
                                 '-v', str(out) + ':/results', K6, 'run', '/scripts/load.js'],
                                cwd=ROOT, stdout=load_log, stderr=subprocess.STDOUT)
        deadline = time.monotonic() + 20
        while 'RELIABILITY_LOAD_READY' not in (out / 'k6.log').read_text():
            if load.poll() is not None or time.monotonic() > deadline:
                raise RuntimeError('k6 setup did not succeed; inspect k6.log')
            time.sleep(0.1)
        time.sleep(3)
        kubectl('inject-missing-image', 'set', 'image', 'deployment/auth', 'auth=ticketing-auth-reliability:missing-' + suffix)
        failed = kubectl('expect-failed-rollout', 'rollout', 'status', 'deployment/auth', '--timeout=12s',
                         check=False, timeout=20)
        assert failed.returncode != 0, 'Fault injection unexpectedly completed a rollout'
        pods = json.loads(kubectl('failed-pods', 'get', 'pods', '-o', 'json').stdout)
        waiting = [c.get('state', {}).get('waiting', {}).get('reason')
                   for p in pods['items'] for c in p.get('status', {}).get('containerStatuses', [])]
        assert 'ErrImageNeverPull' in waiting, 'Failed rollout was not the intended missing local image fault'
        state['fault'] = {'expected_exit': failed.returncode, 'observed_waiting_reason': 'ErrImageNeverPull'}
        assert json_status('/api/users/readyz')[0] == 200, 'Previous ready replica was not preserved'
        rollback_start = time.monotonic()
        kubectl('rollback', 'rollout', 'undo', 'deployment/auth', '--to-revision=' + previous)
        kubectl('wait-recovery', 'rollout', 'status', 'deployment/auth', '--timeout=60s', timeout=75)
        smoke('recovery')
        state['rollback_to_verified_recovery_seconds'] = round(time.monotonic() - rollback_start, 3)
        final = json.loads(kubectl('recovered-deployment', 'get', 'deployment/auth', '-o', 'json').stdout)
        assert final['spec']['template']['spec']['containers'][0]['image'] == image
        state['recovered_image'] = image
        kubectl('rehearsal-events', 'get', 'events', '--sort-by=.lastTimestamp')
        code = load.wait(timeout=50)
        state['load_exit_code'] = code
        assert code == 0, 'k6 thresholds failed; inspect k6.log and k6-summary.json'
        summary = json.loads((out / 'k6-summary.json').read_text())
        state['load_thresholds'] = {name: value['thresholds'] for name, value in summary['metrics'].items() if 'thresholds' in value}
        assert all(result['ok'] for metric in state['load_thresholds'].values() for result in metric.values())
        # A separate dependency-loss scenario follows the thresholded rollout load.
        # Do not mix an intentional database outage into the no-error rollout SLO.
        baseline_pods = json.loads(kubectl('auth-before-db-loss', 'get', 'pods', '-l', 'app=auth', '-o', 'json').stdout)
        def active_auth(pods):
            return {p['metadata']['uid']: sum(c.get('restartCount', 0) for c in p.get('status', {}).get('containerStatuses', []))
                    for p in pods['items'] if not p['metadata'].get('deletionTimestamp')
                    and any(c['type'] == 'Ready' and c['status'] == 'True' for c in p.get('status', {}).get('conditions', []))}
        before_auth = active_auth(baseline_pods)
        assert len(before_auth) == 1, 'Expected exactly one ready auth pod before database fault'
        loss_start = time.monotonic()
        kubectl('stop-own-mongo', 'scale', 'deployment/mongo', '--replicas=0')
        deadline = time.monotonic() + 90
        while json_status('/api/users/readyz')[0] != 503:
            assert json_status('/api/users/healthz')[0] == 200
            if time.monotonic() > deadline:
                raise RuntimeError('Readiness did not detect database loss within 90 seconds')
            time.sleep(1)
        assert json_status('/api/users/healthz')[0] == 200
        state['database_loss_detection_seconds'] = round(time.monotonic() - loss_start, 3)
        kubectl('verify-unavailable-on-db-loss', 'wait', '--for=condition=Available=false', 'deployment/auth', '--timeout=20s', timeout=30)
        kubectl('db-loss-auth-pods', 'get', 'pods', '-l', 'app=auth', '-o', 'json')
        restore_start = time.monotonic()
        kubectl('restore-own-mongo', 'scale', 'deployment/mongo', '--replicas=1')
        kubectl('wait-restored-mongo', 'rollout', 'status', 'deployment/mongo', '--timeout=90s', timeout=105)
        deadline = time.monotonic() + 90
        while json_status('/api/users/readyz')[0] != 200:
            assert json_status('/api/users/healthz')[0] == 200
            if time.monotonic() > deadline:
                raise RuntimeError('Readiness did not recover within 90 seconds of MongoDB restore')
            time.sleep(1)
        kubectl('wait-auth-after-db-restore', 'rollout', 'status', 'deployment/auth', '--timeout=30s', timeout=45)
        smoke('database_recovery')
        state['database_restore_to_verified_recovery_seconds'] = round(time.monotonic() - restore_start, 3)
        recovered_pods = json.loads(kubectl('auth-after-db-recovery', 'get', 'pods', '-l', 'app=auth', '-o', 'json').stdout)
        after_auth = active_auth(recovered_pods)
        assert before_auth == after_auth, 'Dependency failure unexpectedly replaced or restarted auth'
        state['auth_pods_before_database_loss'] = before_auth
        state['auth_pods_after_database_recovery'] = after_auth
        state['auth_restarts_during_database_scenario'] = 0
        state['passed'] = True
    except Exception as error:
        state['error'] = str(error)
        print(str(error), file=sys.stderr)
        if created and kubeconfig.exists():
            kubectl('failure-pods', 'get', 'pods', '-o', 'wide', check=False)
            kubectl('failure-events', 'get', 'events', '--sort-by=.lastTimestamp', check=False)
    finally:
        cleanup_failures = []
        def safe(label, operation):
            return attempt_cleanup(label, operation, cleanup_failures)
        if load and load.poll() is None:
            safe('stop-own-load', lambda: run('stop-own-load', ['docker', 'rm', '-f', load_name], check=False))
            safe('wait-own-load', lambda: load.wait(timeout=15))
        if forward and forward.poll() is None:
            safe('terminate-port-forward', forward.terminate)
            if safe('wait-port-forward', lambda: forward.wait(timeout=10)) is None:
                safe('kill-port-forward', forward.kill)
                safe('reap-port-forward', lambda: forward.wait(timeout=5))
        if forward_log:
            safe('close-forward-log', forward_log.close)
        if load_log:
            safe('close-load-log', load_log.close)
        if created and not args.keep_cluster:
            result = safe('delete-own-kind', lambda: run('delete-own-kind',
                [args.kind, 'delete', 'cluster', '--name', cluster, '--kubeconfig', str(kubeconfig)],
                check=False, timeout=120, env=kind_env))
            state['cluster_cleanup_exit'] = result.returncode if result else None
        if collector_attached and not args.keep_cluster:
            safe('detach-demo-collector', lambda: run('detach-demo-collector',
                ['docker', 'network', 'disconnect', cluster, args.collector_container], check=False))
        if network_created and not args.keep_cluster:
            result = safe('remove-own-network', lambda: run('remove-own-network', ['docker', 'network', 'rm', cluster], check=False))
            state['network_cleanup_exit'] = result.returncode if result else None
        if built and not args.keep_cluster:
            result = safe('remove-own-image-tag', lambda: run('remove-own-image-tag', ['docker', 'image', 'rm', image], check=False))
            state['image_cleanup_exit'] = result.returncode if result else None
        state['kept_resources'] = args.keep_cluster
        if not args.keep_cluster:
            # Restrict evidence queries to owned resources; do not list user resources.
            nodes = safe('verify-no-own-nodes', lambda: run('verify-no-own-nodes',
                ['docker', 'ps', '-aq', '--filter', 'label=io.x-k8s.kind.cluster=' + cluster], check=False))
            loads = safe('verify-no-own-load', lambda: run('verify-no-own-load',
                ['docker', 'ps', '-aq', '--filter', 'label=ticketing-rehearsal=' + run_id], check=False))
            networks = safe('verify-no-own-network', lambda: run('verify-no-own-network',
                ['docker', 'network', 'ls', '--filter', 'name=^' + cluster + '$', '--format', '{{.Name}}'], check=False))
            images = safe('verify-no-own-image-tag', lambda: run('verify-no-own-image-tag',
                ['docker', 'image', 'ls', '--filter', 'reference=' + image, '--format', '{{.Repository}}:{{.Tag}}'], check=False))
            clean = (not cleanup_failures and all(r is not None and r.returncode == 0 for r in [nodes, loads, networks, images])
                     and not nodes.stdout.strip() and not loads.stdout.strip()
                     and not networks.stdout.strip() and not images.stdout.strip())
            state['cleanup_verified'] = clean
            if not clean:
                state['passed'] = False
                state['cleanup_error'] = 'Could not verify absence of all demo-owned resources'
        state['cleanup_failures'] = cleanup_failures
        state['finished_at'] = datetime.now(timezone.utc).isoformat()
        (out / 'result.json').write_text(json.dumps(state, indent=2) + '\n')
        print(f'Evidence: {out / "result.json"}; passed={state["passed"]}', flush=True)
    return 0 if state['passed'] else 1


if __name__ == '__main__':
    sys.exit(main())
