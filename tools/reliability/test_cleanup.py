import subprocess
import unittest

from run import attempt_cleanup


class CleanupIsolation(unittest.TestCase):
    def test_timeout_does_not_skip_later_cleanup(self):
        failures, calls = [], []
        def timed_out():
            raise subprocess.TimeoutExpired('docker', 1)
        self.assertIsNone(attempt_cleanup('first', timed_out, failures))
        attempt_cleanup('second', lambda: calls.append('second'), failures)
        self.assertEqual(calls, ['second'])
        self.assertEqual(failures, [{'step': 'first', 'error_type': 'TimeoutExpired'}])

    def test_os_error_is_recorded_without_private_error_text(self):
        failures = []
        def missing_tool():
            raise OSError('/private/path/DO_NOT_COPY')
        attempt_cleanup('cleanup', missing_tool, failures)
        self.assertEqual(failures, [{'step': 'cleanup', 'error_type': 'OSError'}])
        self.assertNotIn('DO_NOT_COPY', str(failures))


if __name__ == '__main__':
    unittest.main()
