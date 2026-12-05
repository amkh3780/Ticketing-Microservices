#!/usr/bin/env python3
"""Render Kubernetes manifests offline and check repository-specific contracts.

This deliberately does not contact kubectl's current context. It is not a
substitute for API-server schema validation or a real rollout.
"""
from pathlib import Path
import subprocess
import sys

import yaml

ROOT = Path(__file__).resolve().parents[2]
APPLICATIONS = {"auth", "tickets", "orders", "payments", "expiration", "client"}


def validate(objects, *, ephemeral=False):
    errors = []
    identities = set()
    secrets = {}
    claims = set()
    for obj in objects:
        kind, meta = obj["kind"], obj["metadata"]
        identity = (kind, meta.get("namespace", "default"), meta["name"])
        if identity in identities:
            errors.append(f"duplicate resource: {identity}")
        identities.add(identity)
        if kind == "Secret":
            secrets[meta["name"]] = set(obj.get("data", {})) | set(obj.get("stringData", {}))
        if kind == "PersistentVolumeClaim":
            claims.add(meta["name"])
    for obj in objects:
        if obj["kind"] != "Deployment":
            continue
        name = obj["metadata"]["name"]
        template = obj["spec"]["template"]
        labels = template["metadata"]["labels"]
        for key, value in obj["spec"]["selector"]["matchLabels"].items():
            if labels.get(key) != value:
                errors.append(f"{name}: selector does not match pod labels")
        for volume in template["spec"].get("volumes", []):
            claim = volume.get("persistentVolumeClaim", {}).get("claimName")
            if ephemeral and claim:
                errors.append(f"{name}: CI must not mount persistent claim {claim}")
            elif claim and claim not in claims:
                errors.append(f"{name}: missing claim {claim}")
        for container in template["spec"]["containers"]:
            cname = container["name"]
            resources = container.get("resources", {})
            if not resources.get("requests") or not resources.get("limits"):
                errors.append(f"{name}/{cname}: missing resource requests/limits")
            if cname in APPLICATIONS:
                for probe in ("readinessProbe", "livenessProbe"):
                    if not container.get(probe):
                        errors.append(f"{name}/{cname}: missing {probe}")
            if cname == "auth":
                expected = {"readinessProbe": "/api/users/readyz",
                            "livenessProbe": "/api/users/healthz",
                            "startupProbe": "/api/users/healthz"}
                for probe, path in expected.items():
                    if container.get(probe, {}).get("httpGet", {}).get("path") != path:
                        errors.append(f"{name}/{cname}: {probe} must use {path}")
            for env in container.get("env", []):
                ref = env.get("valueFrom", {}).get("secretKeyRef")
                if not ref or ref.get("optional"):
                    continue
                # Base deployment expects these two secrets from the operator.
                if not ephemeral and ref["name"] in {"jwt-secret", "stripe-secret"}:
                    continue
                if ref["key"] not in secrets.get(ref["name"], set()):
                    errors.append(f"{name}/{cname}: unresolved secret {ref['name']}/{ref['key']}")
    if ephemeral and claims:
        errors.append("CI overlay contains persistent volume claims")
    return errors


def main():
    output = ROOT / "build/manifests"
    output.mkdir(parents=True, exist_ok=True)
    overlays = [("base", "infra/k8s", False),
                ("ci", "infra/k8s-ci", True)]
    for label, path, ephemeral in overlays:
        result = subprocess.run(["kubectl", "kustomize", path], cwd=ROOT,
                                check=True, text=True, capture_output=True)
        objects = list(yaml.safe_load_all(result.stdout))
        errors = validate(objects, ephemeral=ephemeral)
        if errors:
            raise ValueError(f"{path}:\n" + "\n".join(errors))
        (output / f"{label}.yaml").write_text(result.stdout)
        print(f"{path}: {len(objects)} resources, contracts passed")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, subprocess.CalledProcessError) as error:
        print(error, file=sys.stderr)
        sys.exit(1)
