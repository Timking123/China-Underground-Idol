"""仅使用临时合成图及本机 HTTPS 替身。Linux 用真实锁、硬链接及原子改名。"""

import gzip
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


def load(name):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


vault = load("sync_media_vault")
fixture = load("test_publish")
publish = fixture.publish
AVATAR = "assets/avatars/g001.webp"
POSTER = "assets/event-posters/show-1.jpg"
SAME = {AVATAR: b"pixel", POSTER: b"pixel"}
ERRORS = (RuntimeError, OSError)


def encode(files):
    return (json.dumps({"schemaVersion": "idol-media-originals-v1", "files": files},
                       separators=(",", ":")) + "\n").encode()


def manifest(images):
    return encode([{"path": name, "sha256": vault.digest(content), "bytes": len(content)}
                   for name, content in sorted(images.items())])


def put(root, name, data):
    target = root / name
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(data)
    return target


def package(root, raw):
    put(root, vault.INVENTORY, raw)
    put(root, vault.INVENTORY + ".gz", gzip.compress(raw))
    names = {vault.INVENTORY, vault.INVENTORY + ".gz"}
    put(root, "manifest.sha256", "".join(
        f"{vault.digest((root / name).read_bytes())}  {name}\n" for name in sorted(names)).encode())
    return names


class ManifestTests(unittest.TestCase):
    def test_nginx_revalidates_only_originals_and_inventory(self):
        template = Path(__file__).parent / "console/deploy/chikaidol.cn.conf"
        config = template.read_text(encoding="utf-8")
        section = next(line for line in config.splitlines() if "event-posters" in line)
        pattern = section.split('"')[1]
        self.assertEqual(pattern, "^/" + vault.ORIGINAL.pattern + "$")
        for route in (section, "location = /" + vault.INVENTORY + " {"):
            rules = config.split(route, 1)[1].split("}", 1)[0]
            for rule in ("open_file_cache off;", "etag off;", "if_modified_since off;",
                         "expires -1;", "try_files $uri =404;"):
                self.assertIn(rule, rules)
            self.assertNotIn("add_header", rules)
            self.assertNotIn("public", rules)
        for name in [AVATAR, POSTER, "assets/posters/g101-1.png"]:
            self.assertTrue(re.fullmatch(pattern, "/" + name))
        for name in [AVATAR + ".gz", "assets/media-optimized/123-96.webp", "assets/avatars/g001.svg"]:
            self.assertFalse(re.fullmatch(pattern, "/" + name))

    def test_conditional_probe_uses_original_url_on_both_transports(self):
        validators = {"If-None-Match": '"1-5"'}
        for transport in (publish.fetch_https, publish.fetch_loopback_https):
            with patch.object(publish, "LocalHTTPSConnection") as local, \
                    patch.object(publish.urllib.request, "build_opener") as opener:
                if transport is publish.fetch_https:
                    response = opener.return_value.open.return_value.__enter__.return_value
                else:
                    response = local.return_value.getresponse.return_value
                response.status = 304
                with self.assertRaisesRegex(RuntimeError, "https_status"):
                    transport(AVATAR, "new-release", validators=validators)
                if transport is publish.fetch_https:
                    request = opener.return_value.open.call_args.args[0]
                    self.assertEqual(request.full_url, publish.ORIGIN + "/" + AVATAR)
                    self.assertEqual(request.get_header("If-none-match"), '"1-5"')
                else:
                    args = local.return_value.request.call_args
                    self.assertEqual(args.args, ("GET", "/" + AVATAR))
                    self.assertEqual(args.kwargs["headers"]["If-None-Match"], '"1-5"')
        self.assertEqual(publish.request_target(AVATAR, "r1", None)[0], "/" + AVATAR + "?deployment=r1")
        with self.assertRaisesRegex(RuntimeError, "original_validator"):
            publish.request_target("assets/site.js", "r1", validators)

    def test_canonical_only(self):
        raw = manifest(SAME)
        first, second = vault.parse(raw)
        for wrong in [encode([]), raw[:-1], raw.replace(b'"bytes":5', b'"bytes":5,"bytes":5'),
                      raw.replace(b'"files"', b'"other":1,"files"'), raw.replace(b":5", b":5.0"),
                      encode([second, first]), encode([first, first]), encode([first, dict(second, bytes=4)]),
                      encode([dict(first, path="assets/avatars/g001A.png"), dict(first, path="assets/avatars/g001a.png")]),
                      *[encode([dict(first, bytes=n)]) for n in (False, 0, -1, 20_000_001)],
                      *[encode([dict(first, sha256=n)]) for n in ("A" * 64, "", "a" * 65)],
                      *[encode([dict(first, path=n)]) for n in
                        ("../" + AVATAR, "/" + AVATAR, AVATAR + ".gz", AVATAR + "/../../data.js", "data.js",
                         r"assets\avatars\g001.webp", "assets/event-posters/%2e.png", "assets/avatars/g001.svg",
                         "assets/event-posters/A.png", "assets/avatars/g001.webp\n", "assets/avatars/g００１.jpg")]]:
            with self.subTest(wrong=wrong[:120]), self.assertRaises((ValueError, RuntimeError)):
                vault.parse(wrong)


@unittest.skipUnless(sys.platform.startswith("linux"), "需要 Linux 文件系统语义")
class InstallationTests(unittest.TestCase):
    def test_restrictive_umask_existing_file_and_maintenance_reader(self):
        installer = load("install-service")
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "sync_media_vault.py"
            data = b"synthetic"
            expected = vault.digest(data)
            previous = os.umask(0o077)
            try:
                installer.write_new(target, data, 0o644)
            finally:
                os.umask(previous)
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o644)
            with self.assertRaises(FileExistsError):
                installer.write_new(target, b"other", 0o644)
            self.assertEqual(target.read_bytes(), data)
            # 临时树由测试账户持有。替身仅代替 root 归属和降权，绝不操作系统用户。
            with (patch.object(installer, "trusted_ancestors") as ancestors,
                  patch.object(installer, "trusted"), patch.object(installer.subprocess, "run") as run):
                run.return_value.stdout = (expected + "  " + str(target)).encode()
                installer.check_vault_reader(target, expected, {})
                ancestors.assert_called_once_with(target)
                self.assertEqual(run.call_args.args[0], ["/usr/sbin/runuser", "-u", "idol-maint", "--",
                                                       "/usr/bin/sha256sum", "--", str(target)])
                run.return_value.stdout = b"different"
                with self.assertRaisesRegex(RuntimeError, "reader_sha"):
                    installer.check_vault_reader(target, expected, {})
                run.side_effect = subprocess.CalledProcessError(1, "synthetic")
                with self.assertRaises(subprocess.CalledProcessError):
                    installer.check_vault_reader(target, expected, {})
                target.chmod(0o600)
                with self.assertRaisesRegex(RuntimeError, "mode_requires_review"):
                    installer.check_vault_reader(target, expected, {})
                self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o600)


@unittest.skipUnless(sys.platform.startswith("linux"), "需要 Linux 文件系统语义")
class VaultTests(unittest.TestCase):
    def setUp(self):
        case = tempfile.TemporaryDirectory(prefix="idol-vault-")
        self.addCleanup(case.cleanup)
        self.base = Path(case.name)
        (self.base / "deployments").mkdir()
        self.root, self.source = self.base / "media-vault", self.base / "full"
        self.release = self.base / "releases" / "release-01"
        self.raw = manifest(SAME)
        self.version = self.root / "by-path" / vault.digest(self.raw)
        self.blob = vault.blob(self.root, vault.parse(self.raw)[0])
        for path, data in SAME.items():
            put(self.source, path, data)

    def run_tool(self, action="sync", raw=None):
        return vault.run(action, self.root, raw or self.raw, source=self.source if action == "sync" else None,
                         release=self.release if action == "attach" else None)

    def test_cli_and_same_path_replacement(self):
        package(self.release, self.raw)
        cli = [sys.executable, "-I", "-B", vault.__file__]
        common = ["--vault", str(self.root), "--manifest", str(self.release / vault.INVENTORY)]
        def call(*args):
            return subprocess.run(cli + list(args) + common, capture_output=True, timeout=5, check=False)
        before = vault.file_state(self.source / AVATAR)
        for args in (("sync", "--source", str(self.source)), ("attach", "--release", str(self.release)), ("verify",)):
            missing = call(*args)
            self.assertEqual(missing.returncode, 2)
            self.assertIn(b"--manifest-sha256", missing.stderr)
        self.assertNotEqual(call("sync", "--source", str(self.source), "--manifest-sha256", "a"*64).returncode, 0)
        self.assertFalse(self.root.exists())
        previous = os.umask(0o077)
        try:
            result = call("sync", "--source", str(self.source), "--manifest-sha256", vault.digest(self.raw))
        finally:
            os.umask(previous)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"action": "sync", "version": vault.digest(self.raw),
                                                     "paths": 2, "blobs": 1})
        self.assertEqual(before, vault.file_state(self.source / AVATAR))
        self.assertFalse(self.blob.samefile(self.source / AVATAR))
        self.assertTrue((self.version / POSTER).samefile(self.version / AVATAR))
        for action in ("attach", "verify", "attach"):
            result = call(action, "--release", str(self.release), "--manifest-sha256", vault.digest(self.raw))
            self.assertEqual(result.returncode, 0, result.stderr)
        (self.base / "current").symlink_to("releases/release-01")
        with self.assertRaisesRegex(RuntimeError, "active_release"):
            self.run_tool("attach")
        self.run_tool()
        changed = {**SAME, AVATAR: b"other"}
        put(self.source, AVATAR, changed[AVATAR])
        new = manifest(changed)
        self.run_tool(raw=new)
        self.run_tool("verify", new)
        self.run_tool("verify")
        new_version = self.root / "by-path" / vault.digest(new)
        self.assertFalse((new_version / AVATAR).samefile(self.version / AVATAR))
        self.assertTrue((new_version / POSTER).samefile(self.version / POSTER))
        self.assertEqual((new_version / AVATAR).read_bytes(), b"other")
        self.assertEqual((self.base / "current" / AVATAR).read_bytes(), b"pixel")

    def test_bad_input_duplicates_truncation_races_and_recovery(self):
        for bad in (b"", b"wrong", b"longer"):
            put(self.source, POSTER, bad)
            with self.assertRaises(ERRORS):
                self.run_tool()
            self.assertFalse(self.version.exists())
        put(self.source, POSTER, SAME[POSTER])
        verify = vault.verify_version
        def change_after_read(*args):
            verify(*args)
            put(self.source, POSTER, b"other")
        with patch.object(vault, "verify_version", change_after_read), self.assertRaisesRegex(RuntimeError, "source_changed"):
            self.run_tool()
        self.assertFalse(self.version.exists())
        put(self.source, POSTER, SAME[POSTER])
        with patch.object(vault, "commit", side_effect=OSError("模拟断写")), self.assertRaises(OSError):
            self.run_tool()
        self.assertFalse(self.version.exists())
        self.run_tool()
        with vault.lock(self.root, write=True), self.assertRaises(BlockingIOError):
            self.run_tool("verify")
        self.run_tool("verify")

    def test_writers_take_deployment_lock_before_vault_but_readers_can_verify(self):
        self.run_tool()
        package(self.release, self.raw)
        with publish.deployment_lock(self.base / "deployments"):
            with patch.object(vault, "lock", side_effect=AssertionError("先取得了仓锁")):
                for action in ("sync", "attach"):
                    with self.assertRaises(BlockingIOError):
                        self.run_tool(action)
            self.run_tool("verify")
        self.run_tool("attach")
        vault.run("verify", self.root, self.raw, release=self.release)

    def test_no_overwrite_or_automatic_repair(self):
        self.run_tool()
        put(self.version, "unregistered", b"preserve")
        for op in ("sync", "verify"):
            with self.assertRaisesRegex(RuntimeError, "file_set"):
                self.run_tool(op)
        self.assertEqual((self.version / "unregistered").read_bytes(), b"preserve")
        (self.version / "unregistered").unlink()
        (self.version / AVATAR).unlink()
        put(self.version, AVATAR, SAME[AVATAR]).chmod(0o444)
        with self.assertRaisesRegex(RuntimeError, "version_link"):
            self.run_tool("verify")
        self.blob.chmod(0o644)
        self.blob.write_bytes(b"x")
        self.blob.chmod(0o444)
        with self.assertRaisesRegex(RuntimeError, "content_mismatch"):
            self.run_tool()
        self.assertEqual(self.blob.read_bytes(), b"x")

    def test_links_traversal_unsafe_modes_and_overlap(self):
        path = self.source / POSTER
        path.unlink()
        path.symlink_to(self.source / AVATAR)
        with self.assertRaises(ERRORS):
            self.run_tool()
        path.unlink()
        os.link(self.source / AVATAR, path)
        with self.assertRaises(ERRORS):
            self.run_tool()
        path.unlink()
        os.mkfifo(path)
        with self.assertRaises(ERRORS):
            self.run_tool()
        path.unlink()
        put(self.source, POSTER, SAME[POSTER])
        for unsafe in (self.source / "subdir", self.source / ".." / "vault", self.source):
            with self.assertRaises(ERRORS):
                vault.run("sync", unsafe, self.raw, source=self.source)
        parent = self.source / "assets"
        parent.rename(self.source / "renamed")
        parent.symlink_to("renamed")
        with self.assertRaises(ERRORS):
            self.run_tool()
        parent.unlink()
        (self.source / "renamed").rename(parent)
        self.root.chmod(0o777)
        with self.assertRaises(ERRORS):
            self.run_tool()
        self.root.chmod(0o755)
        self.version.symlink_to(self.source)
        with self.assertRaises(ERRORS):
            self.run_tool()
        self.assertTrue(self.version.is_symlink())

    def test_release_conflict_is_checked_before_adding_links(self):
        self.run_tool()
        package(self.release, self.raw)
        path = put(self.release, POSTER, b"existing")
        path.chmod(0o444)
        with self.assertRaisesRegex(RuntimeError, "release_conflict"):
            self.run_tool("attach")
        self.assertFalse((self.release / AVATAR).exists())
        self.assertEqual(path.read_bytes(), b"existing")
        path.unlink()
        path.symlink_to(self.source / POSTER)
        with self.assertRaises(ERRORS):
            self.run_tool("attach")
        self.assertFalse((self.release / AVATAR).exists())
        path.unlink()
        with patch.object(vault.os, "link", side_effect=OSError("模拟跨设备")), self.assertRaises(OSError):
            self.run_tool("attach")
        self.assertFalse((self.release / AVATAR).exists())
        self.run_tool("attach")
        self.assertTrue((self.release / AVATAR).samefile(self.blob))
        for name in (AVATAR + ".gz", "assets/posters/g002.webp", "assets/avatars/unlisted.png"):
            path = put(self.release, name, b"unknown")
            with self.assertRaisesRegex(RuntimeError, "unregistered_original"):
                vault.run("verify", self.root, self.raw, release=self.release)
            self.assertEqual(path.read_bytes(), b"unknown")
            path.unlink()

    def test_manifest_race_and_stale_variant_rejected_before_install(self):
        def changed():
            raise RuntimeError("vault_input_manifest_changed")
        with self.assertRaisesRegex(RuntimeError, "manifest_changed"):
            vault.run("sync", self.root, self.raw, source=self.source, check_input=changed)
        self.assertFalse(self.version.exists())
        self.run_tool()
        package(self.release, self.raw)
        media = json.dumps({"schemaVersion":"idol-media-v1","images": {
            AVATAR: {"sha256":vault.digest(b"other"),"bytes":5}}}).encode()
        put(self.release, vault.MEDIA, media)
        with (self.release / "manifest.sha256").open("ab") as out:
            out.write((vault.digest(media) + "  " + vault.MEDIA + "\n").encode())
        with self.assertRaisesRegex(RuntimeError, "vault_media_version"):
            self.run_tool("attach")
        self.assertFalse((self.release / AVATAR).exists())
        (self.release / (vault.INVENTORY + ".gz")).write_bytes(b"cut")
        with self.assertRaisesRegex(RuntimeError, "release_checksum"):
            self.run_tool("attach")


@unittest.skipUnless(sys.platform.startswith("linux"), "需要 Linux 文件系统语义")
class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.p = p = fixture.PublicationTest()
        p.setUp()
        self.addCleanup(p.doCleanups)
        self.tool = patch.object(publish, "vault_tool", return_value=vault)
        self.tool.start()
        self.addCleanup(self.tool.stop)
        enabled = patch.dict(os.environ, {"IDOL_MEDIA_VAULT": "1"})
        enabled.start()
        self.addCleanup(enabled.stop)
        self.root = p.base / "media-vault"
        self.raw = manifest(SAME)
        self.compact = p.repo / ".build" / "site-vault"
        p.make_site(self.compact, "compact")
        self.names = publish.REQUIRED | package(self.compact, self.raw)
        p.rebuild_manifest(self.compact, self.names)
        for name, data in SAME.items():
            put(p.source, name, data)
            put(p.old, name, b"prior")
        for root in (p.source, p.old):
            p.rebuild_manifest(root, publish.REQUIRED | set(SAME))
        self.bind(self.compact, self.names)
        vault.run("sync", self.root, self.raw, source=p.source)

    def bind(self, candidate, names):
        p = self.p
        p.plan["source"] = str(candidate)
        p.plan["publicFileCount"] = len(names)
        p.plan["previousManifestSha256"] = vault.digest((p.old / "manifest.sha256").read_bytes())
        p.plan["manifestSha256"] = vault.digest((candidate / "manifest.sha256").read_bytes())
        verified = json.loads(p.verified_path.read_bytes())
        verified.update(source=str(candidate), manifestSha256=p.plan["manifestSha256"])
        p.verified_path.write_bytes(publish.encode(verified))
        p.plan["verificationSha256"] = vault.digest(p.verified_path.read_bytes())
        p.pending.write_bytes(publish.encode(p.plan))

    def compact_previous(self):
        p = self.p
        prior = {name: b"prior" for name in SAME}
        raw = manifest(prior)
        vault.run("sync", self.root, raw, source=p.old)
        # 暂存全新历史版本，先验后模拟切换；原全量发行及原图均留存。
        p.old = p.base / "releases" / "prior-compact"
        p.make_site(p.old, "prior")
        package(p.old, raw)
        p.rebuild_manifest(p.old, self.names)
        vault.run("attach", self.root, raw, release=p.old)
        p.plan["previous"] = "releases/prior-compact"
        pointer = p.base / ".temporary"
        pointer.symlink_to(p.plan["previous"])
        os.replace(pointer, p.base / "current")
        self.bind(self.compact, self.names)

    def test_full_to_compact_and_receipt_recheck(self):
        p = self.p
        with patch.dict(os.environ, {"IDOL_MEDIA_VAULT": ""}), self.assertRaisesRegex(RuntimeError, "vault_disabled"):
            p.runner()()
        self.assertFalse((p.base / "releases" / p.plan["release"]).exists())
        self.assertEqual(p.runner()()["status"], "published")
        self.assertEqual((p.base / "current" / AVATAR).read_bytes(), b"pixel")
        self.assertEqual((p.old / AVATAR).read_bytes(), b"prior")
        with patch.dict(os.environ, {"IDOL_MEDIA_VAULT": ""}):
            self.assertEqual(p.runner()()["status"], "already_published")
        (p.base / "current" / AVATAR).unlink()
        with self.assertRaises(ERRORS):
            p.runner()()

    def test_compact_to_compact_failing_https_restores_old_images(self):
        self.compact_previous()
        p = self.p
        command = [sys.executable, "-I", "-B", vault.__file__, "sync", "--vault", str(self.root),
                   "--source", str(p.source), "--manifest", str(self.compact / vault.INVENTORY),
                   "--manifest-sha256", vault.digest(self.raw)]
        attempts = []
        def fail(name, release, *, validators=None):
            if name == vault.INVENTORY and release == p.plan["release"]:
                self.assertEqual((p.base / "current" / POSTER).read_bytes(), b"pixel")
                # 独立进程试图抢占同一仓，必须在进入仓锁之前退出，不能阻塞旧版全验和回切。
                attempts.append(subprocess.run(command, capture_output=True, timeout=5, check=False))
                return b"stale"
            return p.fetch(name, release, validators=validators)
        with self.assertRaisesRegex(RuntimeError, "post_switch_verification_failed"):
            p.runner(fail)()
        self.assertEqual(len(attempts), 1)
        self.assertNotEqual(attempts[0].returncode, 0)
        self.assertIn(b"BlockingIOError", attempts[0].stderr)
        self.assertEqual(subprocess.run(command, capture_output=True, timeout=5).returncode, 0)
        self.assertEqual(p.receipt()["status"], "rolled_back")
        self.assertEqual(os.readlink(p.base / "current"), p.plan["previous"])
        self.assertEqual((p.base / "current" / POSTER).read_bytes(), b"prior")
        self.assertEqual((p.base / "releases" / p.plan["release"] / POSTER).read_bytes(), b"pixel")

    def test_compact_to_full(self):
        self.compact_previous()
        p = self.p
        self.bind(p.source, publish.REQUIRED | set(SAME))
        with patch.dict(os.environ, {"IDOL_MEDIA_VAULT": ""}):
            self.assertEqual(p.runner()()["status"], "published")
        self.assertEqual((p.base / "current" / POSTER).read_bytes(), b"pixel")
        self.assertEqual((p.old / POSTER).read_bytes(), b"prior")
        self.assertFalse((p.base / "current" / vault.INVENTORY).exists())

    def test_same_second_same_size_uses_previous_validators_in_both_directions(self):
        p = self.p
        stamp = 1_700_000_000
        # 旧图与同名新图等长同秒，第二条路径才出现错误 304，不能只抽查第一条。
        for path in [p.old / AVATAR, p.old / POSTER, vault.blob(self.root, vault.parse(self.raw)[0])]:
            os.utime(path, (stamp, stamp))
        seen = []
        def stale(name, release, *, validators=None):
            if validators:
                seen.append((release, name, validators))
                if name == POSTER and release == p.plan["release"] and "If-None-Match" in validators:
                    raise RuntimeError("https_status")
            return p.fetch(name, release, validators=validators)
        with self.assertRaisesRegex(RuntimeError, "post_switch_verification_failed"):
            p.runner(stale)()
        self.assertEqual(p.receipt()["status"], "rolled_back")
        self.assertEqual(os.readlink(p.base / "current"), p.plan["previous"])
        self.assertEqual(seen, [(release, name, headers) for release in (p.plan["release"], p.old.name)
                               for name in (AVATAR, POSTER) for headers in (
                                   {"If-Modified-Since": "Tue, 14 Nov 2023 22:13:20 GMT"},
                                   {"If-None-Match": '"6553f100-5"'})])

    def test_wrong_bytes_on_unversioned_inventory_during_rollback_require_review(self):
        self.compact_previous()
        p = self.p
        seen = []
        def stale(name, release, *, validators=None):
            if name == vault.INVENTORY and validators:
                seen.append(release)
                return b"stale"
            return p.fetch(name, release, validators=validators)
        with self.assertRaisesRegex(RuntimeError, "rollback_requires_review"):
            p.runner(stale)()
        self.assertEqual(seen, [p.plan["release"], p.old.name])
        self.assertEqual(os.readlink(p.base / "current"), p.plan["previous"])
        self.assertEqual(p.receipt()["status"], "rollback_unverified")

    def test_directory_sync_failure_after_replacement_restores_compact_release(self):
        self.compact_previous()
        p = self.p
        original = publish.fsync_directory
        targets = []
        def fail_once(path):
            if path == p.base:
                targets.append(os.readlink(p.base / "current"))
                if len(targets) == 1:
                    raise OSError("模拟切换后目录无法落盘")
            original(path)
        with patch.object(publish, "fsync_directory", fail_once), self.assertRaisesRegex(RuntimeError, "switch_persistence_failed"):
            p.runner()()
        self.assertEqual(targets, ["releases/" + p.plan["release"], p.plan["previous"]])
        self.assertEqual(p.receipt()["status"], "rolled_back")
        self.assertEqual(p.receipt()["errorCode"], "switch_persistence_failed")
        self.assertEqual((p.base / "current" / AVATAR).read_bytes(), b"prior")
        self.assertIn((AVATAR, p.old.name), p.requests)

    def test_directory_sync_failure_on_both_switches_is_unverified(self):
        p = self.p
        original = publish.fsync_directory
        def fail(path):
            if path == p.base:
                raise OSError("模拟切换及回切目录均无法落盘")
            original(path)
        with patch.object(publish, "fsync_directory", fail), self.assertRaisesRegex(RuntimeError, "rollback_requires_review"):
            p.runner()()
        self.assertEqual(os.readlink(p.base / "current"), p.plan["previous"])
        self.assertEqual(p.receipt()["status"], "rollback_unverified")
        self.assertEqual(p.receipt()["errorCode"], "switch_persistence_failed_rollback_requires_review")
        with self.assertRaisesRegex(RuntimeError, "previous_publication_failed"):
            p.runner()()

    def test_replace_failure_before_switch_does_not_attempt_recovery(self):
        p = self.p
        with patch.object(publish.os, "replace", side_effect=OSError("模拟未切换")) as replace, self.assertRaises(OSError):
            p.runner()()
        self.assertEqual(replace.call_count, 1)
        self.assertEqual(os.readlink(p.base / "current"), p.plan["previous"])
        self.assertEqual(p.requests, [])
        self.assertFalse(list((p.base / "maintenance-receipts").iterdir()))

    def test_old_image_from_cache_causes_rollback_to_full(self):
        p = self.p
        def stale(name, release, *, validators=None):
            if name == AVATAR and release == p.plan["release"]:
                return b"prior"
            return p.fetch(name, release, validators=validators)
        with self.assertRaisesRegex(RuntimeError, "post_switch_verification_failed"):
            p.runner(stale)()
        self.assertEqual(p.receipt()["status"], "rolled_back")
        self.assertIn((AVATAR, "previous-release"), p.requests)
        self.assertEqual((p.base / "current" / AVATAR).read_bytes(), b"prior")

    def test_missing_historical_url_and_mixed_packages(self):
        p = self.p
        raw = manifest({AVATAR: SAME[AVATAR]})
        vault.run("sync", self.root, raw, source=p.source)
        package(self.compact, raw)
        p.rebuild_manifest(self.compact, self.names)
        self.bind(self.compact, self.names)
        with self.assertRaisesRegex(RuntimeError, "previous_url_missing"):
            p.runner()()
        put(self.compact, POSTER, SAME[POSTER])
        for names in (self.names | {POSTER}, self.names - {vault.INVENTORY + ".gz"},
                      self.names - {vault.INVENTORY}):
            p.rebuild_manifest(self.compact, names)
            self.bind(self.compact, names)
            with self.assertRaisesRegex(RuntimeError, "mixed_or_incomplete"):
                p.runner()()
        self.assertFalse((p.base / "releases" / p.plan["release"]).exists())
        self.assertEqual(os.readlink(p.base / "current"), p.plan["previous"])

    def test_unapproved_version_and_corrupt_gzip_stop_before_switch(self):
        p = self.p
        put(self.compact, vault.INVENTORY + ".gz", gzip.compress(b"stale"))
        p.rebuild_manifest(self.compact, self.names)
        self.bind(self.compact, self.names)
        with self.assertRaisesRegex(RuntimeError, "compressed_content_mismatch"):
            p.runner()()
        package(self.compact, manifest({**SAME, AVATAR:b"other"}))
        p.rebuild_manifest(self.compact, self.names)
        self.bind(self.compact, self.names)
        with self.assertRaises(FileNotFoundError):
            p.runner()()
        self.assertFalse((p.base / "releases" / p.plan["release"]).exists())
        self.assertEqual(os.readlink(p.base / "current"), p.plan["previous"])


if __name__ == "__main__":
    unittest.main()
