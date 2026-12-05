import copy
import unittest

from check_manifests import validate


class ManifestContracts(unittest.TestCase):
    def setUp(self):
        self.deployment = {
            "kind": "Deployment", "metadata": {"name": "auth-depl"},
            "spec": {"selector": {"matchLabels": {"app": "auth"}}, "template": {
                "metadata": {"labels": {"app": "auth"}}, "spec": {"containers": [{
                    "name": "auth", "resources": {"requests": {"cpu": "1"}, "limits": {"cpu": "1"}},
                    "readinessProbe": {"httpGet": {"path": "/api/users/readyz", "port": 3000}},
                    "livenessProbe": {"httpGet": {"path": "/api/users/healthz", "port": 3000}},
                    "startupProbe": {"httpGet": {"path": "/api/users/healthz", "port": 3000}},
                }]}}},
        }

    def test_valid_application(self):
        self.assertEqual(validate([self.deployment], ephemeral=True), [])

    def test_missing_secret_key_fails(self):
        self.deployment["spec"]["template"]["spec"]["containers"][0]["env"] = [
            {"name": "JWT_KEY", "valueFrom": {"secretKeyRef": {"name": "jwt-secret", "key": "JWT_KEY"}}}]
        self.assertEqual(len(validate([self.deployment], ephemeral=True)), 1)
        self.assertEqual(validate([self.deployment]), [])

    def test_persistent_ci_mount_fails_even_without_claim_object(self):
        self.deployment["spec"]["template"]["spec"]["volumes"] = [
            {"name": "data", "persistentVolumeClaim": {"claimName": "real-data"}}]
        self.assertTrue(validate([self.deployment], ephemeral=True))

    def test_selector_mismatch_fails(self):
        self.deployment["spec"]["template"]["metadata"]["labels"]["app"] = "wrong"
        self.assertTrue(validate([self.deployment]))

    def test_duplicate_resources_fail(self):
        self.assertTrue(validate([self.deployment, copy.deepcopy(self.deployment)]))

    def test_missing_readiness_probe_fails(self):
        del self.deployment["spec"]["template"]["spec"]["containers"][0]["readinessProbe"]
        self.assertTrue(validate([self.deployment]))

    def test_liveness_cannot_be_used_as_auth_readiness(self):
        self.deployment["spec"]["template"]["spec"]["containers"][0]["readinessProbe"]["httpGet"]["path"] = "/api/users/healthz"
        self.assertTrue(validate([self.deployment]))

    def test_auth_startup_probe_must_check_process_liveness(self):
        self.deployment["spec"]["template"]["spec"]["containers"][0]["startupProbe"]["httpGet"]["path"] = "/api/users/readyz"
        self.assertTrue(validate([self.deployment]))


if __name__ == "__main__":
    unittest.main()
