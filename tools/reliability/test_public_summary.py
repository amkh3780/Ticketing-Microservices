import json
import unittest

from public_summary import summarize, VALUES, THRESHOLDS


class PublicEvidenceBoundary(unittest.TestCase):
    def fixture(self):
        canary = 'PRIVATE_METADATA_MUST_NOT_SURVIVE'
        result = {
            'started_at': '2026-12-05T00:00:00+00:00', 'source_commit': 'a' * 40,
            'runner_sha256': 'b' * 64, 'source_tree_dirty': False, 'passed': True,
            'cleanup_verified': True, 'fault': {'observed_waiting_reason': 'ErrImageNeverPull', 'expected_exit': 1},
            'auth_pods_before_database_loss': {canary: 0}, 'auth_pods_after_database_recovery': {canary: 0},
            'auth_restarts_during_database_scenario': 0,
            'collector_endpoint': canary, 'private_extra_field': canary,
            'rollback_to_verified_recovery_seconds': 1,
            'database_loss_detection_seconds': 1, 'database_restore_to_verified_recovery_seconds': 1,
            'events': [{'step': 'rollback', 'seconds': 1, 'exit_code': 0, 'command': [canary]},
                       {'step': canary, 'seconds': 1, 'exit_code': 0}],
        }
        for key in ['baseline_smoke', 'recovery_smoke', 'database_recovery_smoke']:
            result[key] = {'passed': True, 'seconds': 1, 'private_extra_field': canary}
        metrics = {name: {'values': {field: 1 for field in fields}} for name, fields in VALUES.items()}
        for name, expressions in THRESHOLDS.items():
            metrics[name]['thresholds'] = {expr: {'ok': True} for expr in expressions}
        metrics['http_reqs']['values']['private_extra_field'] = canary
        return result, {'metrics': metrics}, canary

    def test_arbitrary_metadata_and_resource_identity_do_not_survive(self):
        result, k6, canary = self.fixture()
        public = summarize(result, k6)
        self.assertNotIn(canary, json.dumps(public))
        self.assertTrue(public['auth_pod_identity_preserved'])
        self.assertEqual(public['steps'], [{'step': 'rollback', 'seconds': 1, 'exit_code': 0}])

    def test_early_failure_can_publish_safe_partial_checks(self):
        result, _, canary = self.fixture()
        result['passed'] = False
        del result['fault']
        del result['auth_pods_after_database_recovery']
        public = summarize(result, {'metrics': {}})
        self.assertFalse(public['passed'])
        self.assertFalse(public['summary_complete'])
        self.assertNotIn(canary, json.dumps(public))

    def test_string_in_numeric_field_fails_closed(self):
        result, k6, canary = self.fixture()
        k6['metrics']['http_reqs']['values']['count'] = canary
        with self.assertRaises(ValueError):
            summarize(result, k6)

    def test_nonfinite_metric_fails_closed(self):
        result, k6, _ = self.fixture()
        k6['metrics']['http_req_duration']['values']['avg'] = float('nan')
        with self.assertRaises(ValueError):
            summarize(result, k6)


if __name__ == '__main__':
    unittest.main()
