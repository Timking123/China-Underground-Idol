"""Linux 离线原图仓。只追加内容和版本，不修改源图、既有版本或 current。"""

import argparse
from contextlib import contextmanager, nullcontext
import ctypes
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import sys
import uuid

INVENTORY = "assets/media-originals.v1.json"
MEDIA = "assets/media-optimized/manifest.v1.json"
GROUP_FOLDERS = ("avatars", "posters", "group-visuals", "profile-covers",
                 "weibo-api-avatar-candidates", "weibo-avatars", "weibo-cached-visuals")
ORIGINAL = re.compile(
    r"assets/(?:(?:" + "|".join(GROUP_FOLDERS) + r")/g[0-9]{3}[a-zA-Z0-9.-]*|"
    r"event-posters/[a-z0-9][a-z0-9_-]{0,95})\.(?:png|jpe?g|webp)"
)
MAX_MANIFEST = 2_000_000


def require(valid, code):
    if not valid:
        raise RuntimeError(code)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def parse(raw):
    """按字节复算规范 JSON，同时拒绝重复键、别名、错序及不同长度的同一摘要。"""
    require(0 < len(raw) <= MAX_MANIFEST, "vault_manifest_size")
    data = json.loads(raw.decode("ascii"))
    require(isinstance(data, dict) and data.get("schemaVersion") == "idol-media-originals-v1"
            and isinstance(data.get("files"), list) and 0 < len(data["files"]) <= 10000,
            "vault_manifest_schema")
    files, sizes, names = [], {}, set()
    for item in data["files"]:
        require(isinstance(item, dict), "vault_entry")
        name, sha, size = (item.get(key) for key in ("path", "sha256", "bytes"))
        require(isinstance(name, str) and ORIGINAL.fullmatch(name) and len(Path(name).name) <= 255
                and (not files or files[-1]["path"] < name) and name.lower() not in names,
                "vault_original_path")
        require(isinstance(sha, str) and re.fullmatch("[a-f0-9]{64}", sha)
                and type(size) is int and 0 < size <= 20_000_000 and sizes.setdefault(sha, size) == size,
                "vault_original_digest_or_size")
        names.add(name.lower())
        files.append({"path": name, "sha256": sha, "bytes": size})
    canonical = json.dumps({"schemaVersion": data["schemaVersion"], "files": files}, separators=(",", ":"))
    require(raw == (canonical + "\n").encode("ascii"), "vault_manifest_encoding")
    return files


def check_index(raw, media):
    # 优化清单仅覆盖实际生成变体的原图，其余合法旧网址仍须保留。
    originals = {item["path"]: item for item in parse(raw)}
    data = json.loads(media)
    require(isinstance(data, dict) and data.get("schemaVersion") == "idol-media-v1"
            and isinstance(data.get("images"), dict), "vault_media_index")
    for name, item in data["images"].items():
        if ORIGINAL.fullmatch(name):
            require(name in originals and isinstance(item, dict) and type(item.get("bytes")) is int
                    and item["bytes"] == originals[name]["bytes"] and item.get("sha256") == originals[name]["sha256"],
                    "vault_media_version")


def trusted(info, *, ancestor=False):
    # 只允许受信任用户管理仓和发行树。测试临时根可位于带粘滞位的 /tmp 下。
    require(info.st_uid in (0, os.geteuid()) and
            (not info.st_mode & 0o022 or (ancestor and info.st_mode & stat.S_ISVTX)),
            "vault_unsafe_owner_or_permissions")


@contextmanager
def directory(path, *, secure=True):
    require(path.is_absolute() and ".." not in path.parts and path.anchor == "/", "vault_path_escape")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    fd = os.open("/", flags)
    try:
        for i, part in enumerate(path.parts[1:], 1):
            child = os.open(part, flags, dir_fd=fd)
            os.close(fd)
            fd = child
            if secure:
                trusted(os.fstat(fd), ancestor=i < len(path.parts) - 1)
        yield fd
    finally:
        os.close(fd)


def identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_nlink


def file_state(path, *, stored=False):
    with directory(path.parent, secure=stored) as fd:
        info = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
        require(stat.S_ISREG(info.st_mode), "vault_file_type")
        if stored:
            trusted(info)
            require(info.st_mode & 0o004 and not info.st_mode & 0o222, "vault_stored_mode")
        else:
            require(info.st_nlink == 1, "vault_input_hardlink")
        return identity(info)


def read(path, limit=MAX_MANIFEST, *, stored=False):
    before = file_state(path, stored=stored)
    require(before[2] <= limit, "vault_file_size")
    with directory(path.parent, secure=stored) as parent:
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as stream:
            require(identity(os.fstat(fd)) == before, "vault_open_race")
            raw = stream.read(limit + 1)
            require(len(raw) == before[2] and identity(os.fstat(fd)) == before, "vault_short_read")
    require(file_state(path, stored=stored) == before, "vault_read_race")
    return raw, before


def checked(path, item, *, stored=False):
    raw, state = read(path, item["bytes"], stored=stored)
    require(len(raw) == item["bytes"] and digest(raw) == item["sha256"], "vault_content_mismatch")
    return raw, state


def mkdir(path, *, exclusive=False):
    with directory(path.parent) as parent:
        try:
            os.mkdir(path.name, 0o755, dir_fd=parent)
        except FileExistsError:
            if exclusive:
                raise
        else:
            with directory(path) as fd:
                os.fchmod(fd, 0o755)
                os.fsync(fd)
            os.fsync(parent)
    with directory(path) as fd:
        require(os.fstat(fd).st_mode & 0o005 == 0o005, "vault_directory_not_readable")


@contextmanager
def deployment_lock(vault):
    """所有写者先取发布锁再取仓锁，避免切换至回退期间被独立同步抢占。"""
    import fcntl
    with directory(vault.parent / "deployments") as parent:
        fd = os.open(".release.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        try:
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "vault_lock_type")
            trusted(info)
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield
        finally:
            os.close(fd)


@contextmanager
def lock(vault, *, write):
    import fcntl
    with directory(vault) as fd:
        fcntl.flock(fd, (fcntl.LOCK_EX if write else fcntl.LOCK_SH) | fcntl.LOCK_NB)
        yield
        with directory(vault) as current:
            require(os.path.samestat(os.fstat(fd), os.fstat(current)), "vault_directory_replaced")


def commit(parent, temporary, name):
    """同目录原子提交，哪怕目标是空目录或坏链接也不替换。中断的暂存物留待人工复核。"""
    rename = ctypes.CDLL(None, use_errno=True).renameat2
    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    # Linux RENAME_NOREPLACE，旧内核或不支持的文件系统直接停止。
    if rename(parent, os.fsencode(temporary), parent, os.fsencode(name), 1):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    os.fsync(parent)


def store(path, raw):
    temporary = ".incoming-" + uuid.uuid4().hex
    with directory(path.parent) as parent:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
        with os.fdopen(fd, "wb") as stream:
            require(stream.write(raw) == len(raw), "vault_short_write")
            stream.flush()
            os.fchmod(fd, 0o444)
            os.fsync(fd)
        require(read(path.parent / temporary, len(raw), stored=True)[0] == raw, "vault_written_bytes")
        commit(parent, temporary, path.name)


def link(source, target):
    with directory(source.parent) as src, directory(target.parent) as dst:
        os.link(source.name, target.name, src_dir_fd=src, dst_dir_fd=dst, follow_symlinks=False)
        os.fsync(dst)
    require(file_state(source, stored=True) == file_state(target, stored=True), "vault_link_mismatch")


def blob(vault, item):
    sha = item["sha256"]
    return vault / "blobs" / sha[:2] / sha


def paths(root, files):
    """检查完整版本的目录、文件和层级，不容许未登记的副本或孤立链接。"""
    expected = {"": {"assets", Path(INVENTORY).name}, "assets": set()}
    for item in files:
        path = Path(item["path"])
        expected["assets"].add(path.parent.name)
        expected.setdefault(path.parent.as_posix(), set()).add(path.name)
    for name, names in expected.items():
        with directory(root / name) as fd:
            require(set(os.listdir(fd)) == names, "vault_version_file_set")


def verify_version(vault, root, raw, files, release=None):
    paths(root, files)
    require(read(root / Path(INVENTORY).name, stored=True)[0] == raw, "vault_version_manifest")
    states = {}
    for item in files:
        sha, name = item["sha256"], item["path"]
        if sha not in states:
            states[sha] = checked(blob(vault, item), item, stored=True)[1]
        require(file_state(root / name, stored=True) == states[sha], "vault_version_link")
        if release is not None:
            require(file_state(release / name, stored=True) == states[sha], "vault_release_link")
    for item in files:
        require(file_state(blob(vault, item), stored=True) == states[item["sha256"]], "vault_blob_changed")
    if release is not None:
        check_release(release, raw)


def sync(vault, source, raw, files, check_input):
    require(source != vault and source not in vault.parents and vault not in source.parents,
            "vault_source_overlap")
    with directory(source, secure=False):
        pass
    mkdir(vault)
    with lock(vault, write=True):
        versions = vault / "by-path"
        mkdir(versions)
        mkdir(vault / "blobs")
        root = versions / digest(raw)
        existing = os.path.lexists(root)
        if existing:
            verify_version(vault, root, raw, files)
        inputs = {}
        for item in files:
            path, target = source / item["path"], blob(vault, item)
            # 同内容的每个来源独立核验，绝不从可写来源硬链接到仓中。
            contents, inputs[path] = checked(path, item)
            if not existing:
                mkdir(target.parent)
                if not os.path.lexists(target):
                    store(target, contents)
                checked(target, item, stored=True)
        if not existing:
            stage = versions / (".incoming-" + uuid.uuid4().hex)
            mkdir(stage, exclusive=True)
            mkdir(stage / "assets")
            store(stage / Path(INVENTORY).name, raw)
            for item in files:
                target = stage / item["path"]
                mkdir(target.parent)
                link(blob(vault, item), target)
            verify_version(vault, stage, raw, files)
        require(all(file_state(path) == before for path, before in inputs.items()), "vault_source_changed")
        check_input()
        if not existing:
            with directory(versions) as parent:
                commit(parent, stage.name, root.name)
        verify_version(vault, root, raw, files)


def check_release(release, raw):
    with directory(release / "assets"):
        pass
    require(read(release / INVENTORY)[0] == raw, "vault_release_manifest")
    checksums = {}
    for line in read(release / "manifest.sha256")[0].decode("ascii").splitlines():
        match = re.fullmatch(r"([a-f0-9]{64})  ([A-Za-z0-9_./-]+)", line)
        require(match and match[2] not in checksums and all(
            part not in ("", ".", "..") for part in match[2].split("/")), "vault_release_checksum")
        require(not ORIGINAL.fullmatch(match[2].removesuffix(".gz")), "vault_mixed_package")
        checksums[match[2]] = match[1]
    compressed = read(release / (INVENTORY + ".gz"))[0]
    require(checksums.get(INVENTORY) == digest(raw) and checksums.get(INVENTORY + ".gz") == digest(compressed),
            "vault_release_checksum")
    with gzip.GzipFile(fileobj=io.BytesIO(compressed)) as stream:
        require(stream.read(len(raw) + 1) == raw, "vault_release_gzip")
    # 单独使用 attach/verify 时也拒绝混入的旧图、压缩旁路和未知链接。原有 SVG 留在主包。
    allowed = {item["path"] for item in parse(raw)}
    for folder in (*GROUP_FOLDERS, "event-posters"):
        parent = release / "assets" / folder
        if os.path.lexists(parent):
            with directory(parent) as fd:
                for filename in os.listdir(fd):
                    name = f"assets/{folder}/{filename}"
                    if name in allowed:
                        continue
                    require(folder != "event-posters" and name in checksums
                            and re.fullmatch(r"g[0-9]{3}[a-zA-Z0-9.-]*\.svg(?:\.gz)?", filename)
                            and digest(read(release / name, 20_000_000)[0]) == checksums[name],
                            "vault_unregistered_original")
    if MEDIA in checksums:
        media = read(release / MEDIA, 20_000_000)[0]
        require(checksums[MEDIA] == digest(media), "vault_media_checksum")
        check_index(raw, media)


def attach(vault, release, raw, files):
    """只补齐同卷未激活发行目录，不写 current。中断可在同版校验后续接。"""
    require(release.parent == vault.parent / "releases" and re.fullmatch("[a-z0-9][a-z0-9-]{1,90}", release.name),
            "vault_release_path")
    with lock(vault, write=True):
        root = vault / "by-path" / digest(raw)
        verify_version(vault, root, raw, files)
        check_release(release, raw)
        current = vault.parent / "current"
        if os.path.lexists(current):
            require(current.is_symlink(), "vault_current_type")
            active = os.readlink(current)
            require(re.fullmatch("releases/[a-z0-9][a-z0-9-]{1,90}", active), "vault_current_path")
            with directory(vault.parent / active) as current_fd, directory(release) as next_fd:
                require(not os.path.samestat(os.fstat(current_fd), os.fstat(next_fd)), "vault_active_release")
        pending = []
        for item in files:
            src, dst = root / item["path"], release / item["path"]
            if os.path.lexists(dst.parent):
                with directory(dst.parent):
                    pass
            if os.path.lexists(dst):
                require(file_state(dst, stored=True) == file_state(src, stored=True), "vault_release_conflict")
            else:
                pending.append((src, dst))
        for src, dst in pending:
            mkdir(dst.parent)
            link(src, dst)
        verify_version(vault, root, raw, files, release)


def run(action, vault, raw, *, source=None, release=None, check_input=lambda: None, deployment_locked=False):
    files = parse(raw)
    if action in ("sync", "attach"):
        # 只有发布器在持锁事务中接入新发行时复用外层锁，命令行没有绕过选项。
        held = action == "attach" and deployment_locked
        with nullcontext() if held else deployment_lock(vault):
            if action == "sync":
                sync(vault, source, raw, files, check_input)
            else:
                check_input()
                attach(vault, release, raw, files)
    else:
        require(action == "verify", "vault_unknown_operation")
        with lock(vault, write=False):
            verify_version(vault, vault / "by-path" / digest(raw), raw, files, release)
    return {item["path"]: item["sha256"] for item in files}


def main():
    require(sys.platform.startswith("linux") and sys.flags.isolated, "vault_requires_linux_python_isolated")
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("action", choices=("sync", "verify", "attach"))
    for name in ("manifest", "vault", "source", "release"):
        parser.add_argument("--" + name, type=Path, required=name in ("manifest", "vault"))
    parser.add_argument("--manifest-sha256", required=True)
    args = parser.parse_args()
    require((args.action == "sync") == bool(args.source)
            and (args.action != "attach" or args.release) and (args.action != "sync" or not args.release),
            "vault_command_arguments")
    raw, before = read(args.manifest)
    require(digest(raw) == args.manifest_sha256, "vault_version_mismatch")

    def check_input():
        require(file_state(args.manifest) == before, "vault_input_manifest_changed")

    result = run(args.action, args.vault, raw, source=args.source, release=args.release, check_input=check_input)
    check_input()
    print(json.dumps({"action": args.action, "version": digest(raw), "paths": len(result),
                      "blobs": len(set(result.values()))}))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        code = str(error) if isinstance(error, RuntimeError) else type(error).__name__
        print("原图仓操作停止：" + code, file=sys.stderr)
        sys.exit(1)
