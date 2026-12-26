"""使用临时静态候选和 HTTPS 替身验证发布助手，不接触服务器。"""

from contextlib import contextmanager
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location("idol_publish", Path(__file__).with_name("publish.py"))
publish = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(publish)


@contextmanager
def synthetic_lock(_directory):
    yield


class PublicationTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="idol-publish-")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve() / "site"
        self.repo = self.base / "maintenance" / "repo"
        self.state = self.base / "maintenance" / "state"
        self.source = self.repo / ".build" / "site"
        self.old = self.base / "releases" / "previous-release"
        self.config = self.base / "nginx.conf"
        (self.base / "deployments").mkdir(parents=True)
        (self.base / "maintenance-receipts").mkdir()
        self.config.write_bytes(b"synthetic nginx configuration\n")
        self.make_site(self.old, "old")
        self.make_site(self.source, "new")
        (self.base / "current").symlink_to("releases/previous-release", target_is_directory=True)
        self.plan = {
            "schemaVersion": "idol-publish-request-v1", "runId": "synthetic-20260910",
            "release": "auto-2026-09-10-" + "b" * 12, "source": str(self.source),
            "repoRoot": str(self.repo), "baseSha": "a" * 40, "newSha": "b" * 40,
            "manifestSha256": publish.digest((self.source / "manifest.sha256").read_bytes()),
            "publicFileCount": len(publish.REQUIRED), "previous": "releases/previous-release",
            "previousManifestSha256": publish.digest((self.old / "manifest.sha256").read_bytes()),
            "configSha256": publish.digest(self.config.read_bytes()),
        }
        verified = {key: self.plan[key] for key in ("runId", "newSha", "baseSha", "manifestSha256", "source", "repoRoot")}
        verified.update(schemaVersion="idol-publication-verified-v1", gitPushVerified=True, browserVerified=True)
        raw = publish.encode(verified)
        self.verified_path = self.state / "publish" / "verified" / (self.plan["runId"] + ".json")
        self.verified_path.parent.mkdir(parents=True)
        self.verified_path.write_bytes(raw)
        self.plan["verificationSha256"] = publish.digest(raw)
        self.pending = self.state / "publish" / "pending.json"
        self.pending.write_bytes(publish.encode(self.plan))
        self.requests = []

    def make_site(self, directory, value):
        for name in publish.REQUIRED:
            target = directory / name
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(publish.encode({"schemaVersion": "idol-public-artifacts-v1", "files": []}) if name == publish.ARTIFACT_MANIFEST else (value + ":" + name).encode())
        self.rebuild_manifest(directory)

    def rebuild_manifest(self, directory, names=None):
        lines = []
        for name in sorted(publish.REQUIRED if names is None else names):
            lines.append(publish.digest((directory / name).read_bytes()) + "  " + name)
        (directory / "manifest.sha256").write_text("\n".join(lines) + "\n", encoding="utf-8")

    def fetch(self, name, release, *, validators=None):
        self.requests.append((name, release))
        current = self.base / os.readlink(self.base / "current")
        return (current / name).read_bytes()

    def runner(self, fetch=None):
        return publish.create_publisher(base=self.base, config=self.config, fetch=fetch or self.fetch, lock=publish.deployment_lock if os.name == "posix" else synthetic_lock, guard=lambda: None)

    def receipt(self):
        return json.loads((self.base / "maintenance-receipts" / (self.plan["release"] + ".json")).read_bytes())

    def test_publish_exact_bytes_receipt_and_idempotence(self):
        result = self.runner()()
        self.assertEqual(result["status"], "published")
        self.assertEqual(os.readlink(self.base / "current"), "releases/" + self.plan["release"])
        self.assertEqual(len(self.requests), 7)
        self.assertIn(("assets/geography.js", self.plan["release"]), self.requests)
        receipt = self.receipt()
        self.assertEqual(receipt["requestSha256"], publish.digest(self.pending.read_bytes()))
        self.assertEqual(receipt["status"], "published")
        self.assertTrue(self.old.is_dir())
        self.assertTrue(self.pending.is_file())
        self.assertEqual(self.runner()()["status"], "already_published")

    def test_no_pending_is_successful_noop(self):
        self.pending.unlink()
        self.assertEqual(self.runner()(), {"status": "noop"})
        self.assertEqual(self.requests, [])

    def use_previous_without_geography(self):
        for name in publish.GEOGRAPHY_FILES | publish.METRICS_FILES | publish.CITY_FILES:
            (self.old / name).unlink()
        self.rebuild_manifest(self.old, publish.PREVIOUS_REQUIRED)
        self.plan["previousManifestSha256"] = publish.digest((self.old / "manifest.sha256").read_bytes())
        self.pending.write_bytes(publish.encode(self.plan))

    def test_upgrade_from_previous_without_geography(self):
        self.use_previous_without_geography()
        old_manifest = (self.old / "manifest.sha256").read_bytes()
        self.assertEqual(self.runner()()["status"], "published")
        current = self.base / os.readlink(self.base / "current")
        for name in publish.GEOGRAPHY_FILES:
            self.assertEqual((current / name).read_bytes(), (self.source / name).read_bytes())
        self.assertIn(("assets/geography.js", self.plan["release"]), self.requests)
        self.assertEqual((self.old / "manifest.sha256").read_bytes(), old_manifest)
        self.assertFalse((self.old / "geography.html").exists())

    def test_geography_https_failure_rolls_back_to_previous_without_geography(self):
        self.use_previous_without_geography()
        def failure(name, release):
            raw = self.fetch(name, release)
            return b"tampered geography" if name == "assets/geography.js" and release == self.plan["release"] else raw
        with self.assertRaisesRegex(RuntimeError, "post_switch_verification_failed"):
            self.runner(failure)()
        self.assertEqual(os.readlink(self.base / "current"), self.plan["previous"])
        self.assertEqual(self.receipt()["status"], "rolled_back")
        previous_requests = [name for name, release in self.requests if release == "previous-release"]
        self.assertEqual(previous_requests, ["manifest.sha256", "assets/site.js", "assets/events.js", "assets/groups.js", "assets/groups-data.js"])

    def test_candidate_requires_complete_geography_and_previous_rejects_partial_geography(self):
        for name in publish.GEOGRAPHY_FILES:
            (self.source / name).unlink()
        self.rebuild_manifest(self.source, publish.PREVIOUS_REQUIRED)
        expected = publish.digest((self.source / "manifest.sha256").read_bytes())
        with self.assertRaisesRegex(RuntimeError, "manifest_missing_entry"):
            publish.verify_site(self.source, expected)
        (self.old / "assets/geography.js").unlink()
        self.rebuild_manifest(self.old, publish.REQUIRED - {"assets/geography.js"})
        expected = publish.digest((self.old / "manifest.sha256").read_bytes())
        with self.assertRaisesRegex(RuntimeError, "manifest_missing_entry"):
            publish.verify_site(self.old, expected, allow_previous=True)

    def test_manifest_tamper_stops_before_switch(self):
        (self.source / "assets/site.js").write_bytes(b"tampered")
        with self.assertRaisesRegex(RuntimeError, "candidate_hash_or_total"):
            self.runner()()
        self.assertEqual(os.readlink(self.base / "current"), self.plan["previous"])

    def use_previous_map_release(self):
        for name in publish.METRICS_FILES | publish.CITY_FILES:
            (self.old / name).unlink()
        self.rebuild_manifest(self.old, publish.MAP_REQUIRED)
        self.plan["previousManifestSha256"] = publish.digest((self.old / "manifest.sha256").read_bytes())
        self.pending.write_bytes(publish.encode(self.plan))

    def test_upgrade_from_complete_map_release(self):
        self.use_previous_map_release()
        self.assertEqual(self.runner()()["status"], "published")
        self.assertIn(("assets/metrics.js", self.plan["release"]), self.requests)

    def test_metrics_https_failure_rolls_back_to_complete_map_release(self):
        self.use_previous_map_release()
        def failure(name, release):
            raw = self.fetch(name, release)
            return b"tampered metrics" if name == "assets/metrics.js" and release == self.plan["release"] else raw
        with self.assertRaisesRegex(RuntimeError, "post_switch_verification_failed"):
            self.runner(failure)()
        self.assertEqual(os.readlink(self.base / "current"), self.plan["previous"])
        self.assertEqual(self.receipt()["status"], "rolled_back")
        previous_requests = [name for name, release in self.requests if release == "previous-release"]
        self.assertIn("assets/geography.js", previous_requests)
        self.assertNotIn("assets/metrics.js", previous_requests)

    def test_new_candidate_cannot_omit_metrics_and_private_names_are_forbidden(self):
        raw = (self.source / "manifest.sha256").read_bytes()
        lines = raw.decode().splitlines()
        old = ("\n".join(line for line in lines if not line.endswith("  assets/metrics.js")) + "\n").encode()
        with self.assertRaisesRegex(RuntimeError, "manifest_missing_entry"):
            publish.parse_manifest(old, publish.digest(old))
        for name in ["assets/admin.js", "console/server.mjs", "console.sqlite", "master.key", "assets/arbitrary.js"]:
            bad = raw + ("0" * 64 + "  " + name + "\n").encode()
            with self.assertRaisesRegex(RuntimeError, "nonpublic_file"):
                publish.parse_manifest(bad, publish.digest(bad), allow_previous=True)

    def test_partial_map_never_qualifies_as_previous_with_or_without_metrics(self):
        for include_metrics in [True, False]:
            for missing in publish.GEOGRAPHY_FILES:
                names = publish.REQUIRED - {missing} - (set() if include_metrics else publish.METRICS_FILES)
                raw = ("\n".join("0" * 64 + "  " + name for name in sorted(names)) + "\n").encode()
                with self.assertRaisesRegex(RuntimeError, "manifest_missing_entry"):
                    publish.parse_manifest(raw, publish.digest(raw), allow_previous=True)

    def test_pending_drift_stops_before_switch(self):
        original = publish.read_regular
        changed = False
        def drift(target, limit=publish.MAX_FILE):
            nonlocal changed
            result = original(target, limit)
            if target == self.source / "assets/site.js" and not changed:
                changed = True
                self.pending.write_bytes(self.pending.read_bytes() + b" ")
            return result
        with patch.object(publish, "read_regular", side_effect=drift):
            with self.assertRaisesRegex(RuntimeError, "pending_changed"):
                self.runner()()
        self.assertEqual(os.readlink(self.base / "current"), self.plan["previous"])

    def test_symlink_escape_and_hardlink_stop(self):
        target = self.source / "assets/site.js"
        outside = self.base / "outside.js"
        outside.write_bytes(target.read_bytes())
        target.unlink()
        target.symlink_to(outside)
        with self.assertRaises((RuntimeError, OSError)):
            self.runner()()
        target.unlink()
        os.link(outside, target)
        with self.assertRaisesRegex(RuntimeError, "file_type_or_size"):
            self.runner()()
        self.assertEqual(os.readlink(self.base / "current"), self.plan["previous"])

    def test_parent_directory_link_stops(self):
        outside = self.base / "outside-assets"
        (self.source / "assets").rename(outside)
        (self.source / "assets").symlink_to(outside, target_is_directory=True)
        with self.assertRaises((RuntimeError, OSError)):
            self.runner()()

    def test_https_failure_rolls_back_and_verifies_previous(self):
        def failure(name, release):
            if release == self.plan["release"]:
                raise OSError("synthetic HTTPS failure")
            return self.fetch(name, release)
        with self.assertRaisesRegex(RuntimeError, "post_switch_verification_failed"):
            self.runner(failure)()
        self.assertEqual(os.readlink(self.base / "current"), self.plan["previous"])
        self.assertEqual(self.receipt()["status"], "rolled_back")
        self.assertEqual(len(self.requests), 7)
        self.assertIn(("assets/geography.js", "previous-release"), self.requests)

    def test_https_rollback_failure_is_explicit(self):
        def failure(_name, _release):
            raise OSError("synthetic permanent failure")
        with self.assertRaisesRegex(RuntimeError, "rollback_requires_review"):
            self.runner(failure)()
        self.assertEqual(os.readlink(self.base / "current"), self.plan["previous"])
        self.assertEqual(self.receipt()["status"], "rollback_unverified")

    def test_unknown_files_source_override_and_config_drift_stop(self):
        (self.source / "private.json").write_bytes(b"private")
        with self.assertRaisesRegex(RuntimeError, "candidate_file_set"):
            self.runner()()
        (self.source / "private.json").unlink()
        self.plan["source"] = str(self.old)
        self.pending.write_bytes(publish.encode(self.plan))
        with self.assertRaisesRegex(RuntimeError, "source_not_fixed_repo"):
            self.runner()()
        self.plan["source"] = str(self.source)
        self.pending.write_bytes(publish.encode(self.plan))
        self.config.write_bytes(b"changed config")
        with self.assertRaisesRegex(RuntimeError, "config_changed"):
            self.runner()()

    def test_existing_release_is_never_overwritten(self):
        target = self.base / "releases" / self.plan["release"]
        target.mkdir()
        (target / "sentinel.txt").write_bytes(b"existing")
        with self.assertRaisesRegex(RuntimeError, "release_already_exists"):
            self.runner()()
        self.assertEqual((target / "sentinel.txt").read_bytes(), b"existing")

    @unittest.skipUnless(os.name == "posix", "flock 是 Linux 发布入口契约")
    def test_existing_deployment_lock_stops(self):
        with publish.deployment_lock(self.base / "deployments"):
            with self.assertRaises(BlockingIOError):
                self.runner()()
        self.assertEqual(os.readlink(self.base / "current"), self.plan["previous"])

    @unittest.skipUnless(os.name == "posix", "发布权限是 Linux 入口契约")
    def test_restrictive_umask_keeps_public_release_and_receipt_readable(self):
        previous = os.umask(0o077)
        try:
            self.runner()()
        finally:
            os.umask(previous)
        release = self.base / "releases" / self.plan["release"]
        self.assertEqual(release.stat().st_mode & 0o777, 0o755)
        self.assertEqual((release / "assets").stat().st_mode & 0o777, 0o755)
        self.assertEqual((release / "assets/site.js").stat().st_mode & 0o777, 0o644)
        receipt = self.base / "maintenance-receipts" / (self.plan["release"] + ".json")
        self.assertEqual(receipt.stat().st_mode & 0o777, 0o644)


if __name__ == "__main__":
    unittest.main()
