#!/usr/bin/env python3
"""Publish only whitelisted aggregate evidence; never copy raw runtime metadata."""
import argparse
from datetime import datetime
import json
import math
from pathlib import Path
import re

THRESHOLDS = {
    'checks': ['rate==1'],
    'http_req_failed': ['rate<0.01'],
    'http_req_duration': ['p(95)<500', 'p(99)<1000'],
    'dropped_iterations': ['count==0'],
}
VALUES = {
    'http_reqs': ['count', 'rate'],
    'checks': ['rate', 'passes', 'fails'],
    'http_req_failed': ['rate'],
    'http_req_duration': ['min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)', 'avg'],
    'dropped_iterations': ['count', 'rate'],
}
# Labels are fixed here; raw labels, commands, IDs and arbitrary text are excluded.
STEPS = {
    'build-auth-image', 'pull-mongo', 'pull-k6', 'create-own-network',
    'attach-demo-collector', 'create-kind', 'load-local-images', 'create-namespace',
    'apply-demo', 'set-local-image', 'enable-demo-telemetry', 'wait-mongo', 'wait-auth',
    'inject-missing-image', 'expect-failed-rollout', 'rollback', 'wait-recovery',
    'stop-own-mongo', 'verify-unavailable-on-db-loss', 'restore-own-mongo',
    'wait-restored-mongo', 'wait-auth-after-db-restore', 'delete-own-kind',
    'detach-demo-collector', 'remove-own-network', 'remove-own-image-tag',
    'verify-no-own-nodes', 'verify-no-own-network', 'verify-no-own-image-tag',
}


def number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError('Evidence contains a non-finite/non-numeric aggregate')
    return value


def boolean(value):
    if not isinstance(value, bool):
        raise ValueError('Evidence contains a non-boolean check')
    return value


def summarize(result, k6):
    commit = result['source_commit']
    if not re.fullmatch(r'[0-9a-f]{40}', commit):
        raise ValueError('Expected a public Git commit SHA')
    digest = result['runner_sha256']
    if not re.fullmatch(r'[0-9a-f]{64}', digest):
        raise ValueError('Expected the runner content SHA-256')
    public = {
        'executed_date': datetime.fromisoformat(result['started_at']).date().isoformat(),
        'source_commit': commit,
        'source_tree_dirty': boolean(result['source_tree_dirty']),
        'runner_sha256': digest,
        'scope': 'Local auth and ephemeral MongoDB; direct pod tunnel, not Service/ingress load balancing',
        'passed': boolean(result['passed']),
        'cleanup_verified': boolean(result.get('cleanup_verified', False)),
        'missing_local_image_observed': result.get('fault', {}).get('observed_waiting_reason') == 'ErrImageNeverPull',
        'publication_note': 'Whitelisted aggregate checks only; raw evidence, addresses, resource IDs/names, commands, environment, paths and kubeconfig remain local.',
    }
    if 'expected_exit' in result.get('fault', {}):
        public['rollout_failure_exit_code'] = number(result['fault']['expected_exit'])
    if 'auth_pods_before_database_loss' in result and 'auth_pods_after_database_recovery' in result:
        public['auth_pod_identity_preserved'] = result['auth_pods_before_database_loss'] == result['auth_pods_after_database_recovery']
    if 'auth_restarts_during_database_scenario' in result:
        public['auth_restarts_during_database_scenario'] = number(result['auth_restarts_during_database_scenario'])
    for key in ('rollback_to_verified_recovery_seconds', 'database_loss_detection_seconds',
                'database_restore_to_verified_recovery_seconds'):
        if key in result:
            public[key] = number(result[key])
    public['smoke_checks'] = {
        key: {'passed': boolean(result[key]['passed']), 'seconds': number(result[key]['seconds'])}
        for key in ('baseline_smoke', 'recovery_smoke', 'database_recovery_smoke') if key in result
    }
    public['load'] = {}
    for metric, fields in VALUES.items():
        if metric not in k6.get('metrics', {}):
            continue
        raw = k6['metrics'][metric]
        public['load'][metric] = {'values': {field: number(raw['values'][field]) for field in fields}}
        if metric in THRESHOLDS:
            public['load'][metric]['thresholds'] = {
                expr: {'ok': boolean(raw['thresholds'][expr]['ok'])} for expr in THRESHOLDS[metric]
            }
    public['steps'] = [
        {'step': event['step'], 'seconds': number(event['seconds']), 'exit_code': number(event['exit_code'])}
        for event in result['events'] if event['step'] in STEPS
    ]
    public['summary_complete'] = all(metric in public['load'] for metric in VALUES)
    if not public['summary_complete']:
        public['passed'] = False
    return public


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('raw_directory', type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()
    result = json.loads((args.raw_directory / 'result.json').read_text())
    metrics_path = args.raw_directory / 'k6-summary.json'
    k6 = json.loads(metrics_path.read_text()) if metrics_path.exists() else {'metrics': {}}
    public = summarize(result, k6)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(public, indent=2) + '\n')
    print('Wrote whitelisted aggregate summary; no raw metadata copied.')


if __name__ == '__main__':
    main()
