"""本机编辑快照的只读校验入口。在隔离 Python 子进程中按路径加载同版发布校验器。"""

from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import sys


def sibling(name):
    spec = spec_from_file_location(name, Path(__file__).with_name(name + ".py"))
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def verify(site, manifest_sha, count, originals_sha):
    publish = sibling("publish")
    publish.require(site.parent.name == ".build" and site.is_absolute()
                    and ".." not in site.parts, "local_site_path")
    if originals_sha == "-":
        publish.require(site.name == "site", "local_full_site")
        publish.verify_site(site, manifest_sha, count)
        return

    publish.require(site.name == "site-vault", "local_vault_site")
    media = sibling("sync_media_vault")
    source = site.parent.parent

    class SealedOriginals:
        # verify_site 仍调用正式的索引交叉校验。仅将 Linux 原图仓读取换为封口源码读取。
        MEDIA = media.MEDIA
        check_index = staticmethod(media.check_index)

        @staticmethod
        def run(action, vault, raw, *, release):
            publish.require(action == "verify" and vault == source and release is None,
                            "local_read_only")
            publish.require(publish.digest(raw) == originals_sha, "local_inventory_changed")
            images = {}
            for item in media.parse(raw):
                contents = publish.read_regular(source / item["path"], item["bytes"])
                publish.require(len(contents) == item["bytes"]
                                and publish.digest(contents) == item["sha256"],
                                "local_original_changed")
                images[item["path"]] = item["sha256"]
            return images

    # 仅本子进程私有模块实例，不导入部署工具、不修改生产安装或全局模块缓存。
    publish.vault_tool = lambda: SealedOriginals
    _, records = publish.verify_site(site, manifest_sha, count, vault=source)
    publish.require(media.MEDIA in records, "local_media_index_missing")


if __name__ == "__main__":
    _, directory, manifest, files, originals = sys.argv
    verify(Path(directory), manifest, int(files), originals)
    print("Python candidate verification: PASS")
