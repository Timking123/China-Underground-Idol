# 原图仓与紧凑发行

默认 `npm run package:site`、独立下载、开发预览和本地审定继续使用完整目录与 `.build/site`，计入 gzip 的原上限仍为 512,000,000 B。新模式只在明确选择后生效。仓库外的发布助手、维护运行副本、Web 配置和启用开关需要分别核验，提交源码不会替换主机文件。

## 目录与清单

以 `B=/srv/china-underground-idol` 为例。以下路径相对于 `B`。

| 目录 | 用途 |
| --- | --- |
| `media-vault/blobs/<摘要前两位>/<SHA-256>` | 每份不同内容一个只读文件。首次按字节复制，永远不与可写来源建立硬链接。 |
| `media-vault/by-path/<版本>/media-originals.v1.json` | 版本清单原字节，版本号为该文件的 SHA-256 小写十六进制。 |
| `media-vault/by-path/<版本>/assets/<原目录>/<文件名>` | 同版本的 URL 索引。每个地址硬链接到对应内容，即使同图也不合并地址。 |
| `releases/<发行名>/assets/<原目录>/<文件名>` | 未启用的发行目录通过全验后接入上述硬链接。浏览器继续使用原地址。 |
| `current` | 既有唯一入口，仍指向 `releases/<发行名>`。切换一次同时改变网页和原图。 |

紧凑发行的 `manifest.sha256` 登记全部随包文件，包括 `assets/media-originals.v1.json` 和其 `.gz`，不逐项登记外置位图。`publicFileCount` 仍按该校验清单的行数计算。额外出现的原图只允许在接好链接的发行目录内，并逐条校验标识、长度和文件内容。仓、站点基目录和发行目录由 root 管理，不给予维护用户写权。仓内新目录为 0755，内容为 0444。源图和输入清单必须是普通单链接文件。路径用绝对路径，不经过 `current` 等符号链接，也不含 `..`。同步源与仓不可互相嵌套。

清单为单行 UTF-8 JSON，末尾一个 LF，键顺序固定。`schemaVersion` 为 `idol-media-originals-v1`，`files` 按 ASCII 路径升序，每项键依次为 `path`、`sha256`、`bytes`。仅允许既有白名单中的原始 PNG、JPEG、WebP 和已登记活动海报。SVG、缩略图、图集及所有原有压缩副本仍留在静态包。清单只存在于紧凑候选，不扩大源码、预览或物化白名单。

## 离线准备

1. 在干净、锁定依赖的审定源码上运行 `npm run package:site -- --media-vault`。已经通过同版构建及验证时可单独运行 `node scripts/packageSite.mjs --media-vault`。结果在 `.build/site-vault`，与完整候选独立。`node scripts/rehearseMedia.mjs` 只读，输出的 `vault.totalBytes` 含校验清单，必须严格小于 60,000,000 B。`vault.version` 和 `vault.checksumSha256` 分别对应原图清单、整包校验清单。独立复核这两个摘要及相对上一版的地址差集。首轮应保留全部 1,169 个地址，后续允许新增。
2. 首轮可从已复核的完整发行实体目录或审定源码同步。以后若有新图或同路径换图，先用含全部原图的同版目录重新同步。只更新日程而未改图时直接复验已有版本。校验使用本次审定的版本摘要，不能用待检查主机文件自报的摘要作为信任依据。
3. 使用 Linux Python 3.10 以上和支持 `renameat2(RENAME_NOREPLACE)`、目录锁与硬链接的本机文件系统。先在实际发布服务的挂载命名空间确认仓与 `releases` 可互链。即使设备号一致，独立绑定挂载也可能拒绝跨目录链接。预留首次入仓的独立空间、发行包空间、旧版本及故障暂存空间。

```sh
# B、SOURCE、M、VERSION、R 均由审定记录给定。M 为紧凑候选内原图清单，R 为完整的未启用发行路径。
V="$B/media-vault"
T=/usr/local/libexec/sync_media_vault.py
python3 -I "$T" sync --vault "$V" --source "$SOURCE" --manifest "$M" --manifest-sha256 "$VERSION"
python3 -I "$T" verify --vault "$V" --manifest "$M" --manifest-sha256 "$VERSION"
# 手工预备时才需要 attach，既有发布助手会在部署锁内自行接入。
python3 -I "$T" attach --vault "$V" --release "$R" --manifest "$M" --manifest-sha256 "$VERSION"
python3 -I "$T" verify --vault "$V" --release "$R" --manifest "$M" --manifest-sha256 "$VERSION"
```

工具只离线处理清单和对应文件，不切换 `current`，不操作远端。`verify --release` 核对仓、原图链接、清单、压缩副本及已登记的优化图来源。整站文件集合、其他内容和 gzip、容量、发布前像及回执另由 `publish.py` 核对。独立 `attach` 需要已有 `B/deployments`，与发布器使用同一把 `.release.lock`。只能对未启用的新发行目录操作。中断后先复核清单和已接入文件，只有仍属同版硬链接时才可续接。任何链接失败、内容不符或权限异常都应停止，保持旧版。`.incoming-*` 为未提交的暂存项，留待人工复核。无自动清理、修复覆盖或删除旧版本的流程。

## 维护发布与回退

维护进程和 root 发布助手都须在本次服务环境中显式收到 `IDOL_MEDIA_VAULT=1`，单凭请求中的 `site-vault` 路径不能启用。关闭后仍可核对既有紧凑回执及发布完整包。独立同步、复验与手工接入不读取这个开关。

- `install-service.py` 的审核快照需包含 `sync_media_vault.py` 的摘要。固定安装目标为 `/usr/local/libexec/sync_media_vault.py`，与 `idol-maintenance-publish.py` 一同核准。安装器仍拒绝覆盖不同的既有文件。升级按原版本化变更流程另行审批，严禁 root 从维护账户的工作树导入脚本。
- 经 `materialize.mjs` 更新运行副本 `maintenance/workspace/work/phase3-20260909/private/server/publisher.ts` 及相关维护源。同步两级发布器和相应依赖后，在测试发行目录完成原图全验、静态与动态路径、审定流程和回退演练，再显式选择维护环境 `IDOL_MEDIA_VAULT=1`。未设置时仍生成全量候选。维护账户只在已有变更时打包，并在浏览器检查和提交前调用固定安装工具只读全验。若新版本尚未入仓，保留 `preparing.json` 与现场，按现有失败处置核对后再继续。
- 发布助手先验旧发行和新候选。紧凑版与完整包之间转换时也检查原地址无遗漏。新目录完成全部接入与复核后才允许原子切换。既有 HTTPS 复核增加原图清单和一个原图地址，优先检查同名换图。失败时重新全验旧目录，再按既有流程切回、复核回退和记录回执。验证过的历史完整包可直接回退，历史紧凑版须保留对应版本和链接。在线切换的父目录与仓不能分开回退。不要对发行树递归改权限、就地覆盖、解压覆盖、删除或使用跟随硬链接的同步工具。
- 同路径换图必须实测旧客户端的条件请求。建议在 `maintenance/console/deploy/chikaidol.cn.conf` 的 HTTPS server 内先于通用图片规则使用下列配置，保留 `current` 根目录及顶层 HSTS、CSP，不在 location 新增 `add_header`。避免同秒等长换图得到旧缓存。实际配置由发布负责人核准，不设指向可变共享原图目录的回退。

```nginx
location ~ "^/assets/(?:avatars|posters|group-visuals|profile-covers|weibo-api-avatar-candidates|weibo-avatars|weibo-cached-visuals|event-posters)/[^/]+\.(?:png|jpe?g|webp)$" {
    open_file_cache off;
    etag off;
    if_modified_since off;
    expires -1;
    try_files $uri =404;
}
location = /assets/media-originals.v1.json {
    open_file_cache off;
    etag off;
    if_modified_since off;
    expires -1;
    try_files $uri =404;
}
```

首轮由发布负责人分别验收全部原始 URL 的状态、内容长度和 SHA-256，抽查静态档案“查看原图”、动态团页和日历。确认 gzip 协商解压后字节正确，直访 `.gz`、仓内路径及未知图片均不可用，哈希缩略图保留既有缓存。当前源码无 `robots.txt` 条目，默认模板未知路径返回 404，主机独有规则须另行核对。切换与回退都要用旧验证器复测同名换图，避免收到旧图或错误的 304。以上主机步骤均不由离线命令代行。
