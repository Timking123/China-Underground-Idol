# 服务器自动更新与维护

网站服务器通过 systemd 独立运行，无需 Codex 在线。源码、运行状态和公开 release 分开保存，站点打包白名单不会包含本目录。

## 运行安排

自 2027 年 1 月 1 日起按上海时间执行。保留旧 systemd 单元名、状态目录和 CLI 名，更新时必须同时替换两份 timer 和私有运行源码。

| 任务 | 到期时间 | 处理范围 |
| --- | --- | --- |
| 演出（daily） | 每周五 00:00 | 仅登记的免费来源。发现新演出、补充观测、应用确定时间，争议单列 |
| 团体（weekly） | 每月一日 02:00 | 重算已核实账号，优先缺证及最旧观测。每批最多 50，最多 8 批，间隔至少 2 秒 |
| 健康检查 | 每小时 30 分 | 优先补当前周演出，再处理已冻结可恢复的团体任务和当前月。每次至多一槽，保留实际观察时间，不伪造停机期间记录 |

总开关仍使用 root 管理的 maintenance-control.json。单独的 /etc/china-underground-idol/maintenance-monthly.json 仅供本项目使用。下列模板关闭收费。经负责人启用时仅将 monthlyBudgetCredits 改成字符串 "balance" 或正整数上限。reserveCredits 为非负整数，当前决定取 0。缺失、模式异常、字段非法时拒绝新收费。没有充值操作。

~~~json
{"schemaVersion":"idol-maintenance-monthly-v1","monthlyBudgetCredits":0,"reserveCredits":0}
~~~

团体每月仅使用正常登录与官方价目、命令、身份和两份余额证据。新周期两份余额必须相同，后续每批还必须等于上一批官方流水的结余。价目仍须符合已审 3C/条合同，价格改变即停。整条可支付数还受剩余月上限和批次限制。跨月恢复按本月已核实扣费占用额度，未结清时停止新请求。缺少资金的账号写入私有 monthly.deferred 和运行回执，下月重算，已查的同月账号不重复查。争议身份独立留在 scope.review，不写公开层。历史守卫照原值重放。公开 v2 日期沿用实际观测周，私有新月份使用 scheduled-YYYY-MM-01。演出执行键为 shows-周五日期，原日归档按实采日保存。

月更从正式目录构造器读取当前复核、全国补证、城市字典和旧档。生产新计划在十份基础来源之外冻结当时的公开 v2 和人工交接，应用重放仍按十份基础来源核验。档案中的数字主页必须与复核身份一致，争议、非数字主页、无来源和同代重复 UID 均不查询。已退役账号的旧观察留在原档，新团独立按团体编号与 UID 绑定。每批响应先存原件，此时尚无实扣结论。完整和部分响应均须另存官方用量、流水与结算回执，核对单价、数量、账号、时间和余额，才可继续。签收快照和服务回执提供实扣总额及最终余额，余额到保留线也通知。八批上限外的待查项目保留，后续月份优先未查和较旧记录。

### 去重与发布待办

交接时先在全局维护锁内关闭人工付费入口。root 管理的 `/etc/china-underground-idol/maintenance-recent.json` 只向维护身份开放读取，必须存在，最多 2 MiB。schemaVersion 为 `idol-maintenance-recent-v1`，records 最多 10000 行。每行只保留 groupId、数字字符串 uid、ISO UTC 毫秒 observedAt 和 64 位小写十六进制 responseSha256。只移交已核账且身份正确的最新响应，每个档案与账号对只取一行，包括资料未变化的记录。上海当月或距计划冻结不足 28 天的同代观察不再查询。旧月签收的资料队列逐一核验，缺失、错代或摘要不符均阻止新的收费。

单份活动签收通过后，发布器会失效已变更字段的旧核验，用站点原有订阅构造器从现存账本生成并验证 feed-state 和 updates。历史台账缺失或损坏时停止。核验文件及两份台账只接受程序派生的差量。Git 推送核实后同步工作副本，再写入待发布请求。

遇确定容量上限，核查 `state/publish/capacity/<runId>/blocked.json` 及日志中的 ticketSha256，保持暂停并封存失败工作树、preparing、应用结果及原始回执。复核容量修复和干净的维护仓库及远端 HEAD，保留原签收来源、派生前像和记录时间。禁止修改容量门、删除守卫、重做业务采集或重发扣费。下列操作只供获准维护人员在三只 timer 停用、服务空闲、持有维护锁、月预算为零时执行。沿用服务环境与紧凑包开关，临时启用总控制。先过 root 发布助手的 `--check-maintenance`，再于物化目录以维护身份执行

```bash
node --experimental-strip-types private/server/runner.ts resume-publication <runId> <ticketSha256> <expectedHead>
```

返回 `awaiting_publication` 表示已准备。仅接续原 supervisor 的 root 发布助手和维护身份的 `runner.ts publish-result`。取得匹配的 root 公开发布回执、消费记录与本轮完成回执，确认 HTTPS 后再恢复时钟。任何阶段出现不明结果应立即暂停，保留前像、失败码和现场，特别是已推送、待发布或已回退的情况，不能再次执行续发命令。

暂停时持全局锁以维护账户运行 node --experimental-strip-types private/server/inspectSchedule.ts 核对候选与应用账本。旧末槽与正式人工补录有差异时，由负责人独立审核两份文件及来源，保留旧账本，在 /etc/china-underground-idol/maintenance-baseline.json 绑定 schemaVersion 为 idol-maintenance-baseline-v1、priorSlot 为已签收旧槽、priorOutput 为该槽输出 SHA-256、nextInput 为新文件原字节 SHA-256。随历史保留此只读批准记录。缺失账本、未签收、任一摘要不符仍停止，不通过补空文件恢复。

发布准备只接受本轮签收的一个文件。演出仅限 events.v1.json，资料仅限 follower-observations.v2.json。维护分支 HEAD、来源及前后 SHA-256 必须一致。pending.json、preparing.json、遗留准备锁或未签收差量须先独立核销。替换后签收失败保留应用计划与前像，暂停核实，不由下轮顺带发布。月度故障仍执行独立站点探测并保留失败退出。

三个任务共用整段执行锁，采集、应用、构建、Git 推送和发布串行完成。重复成功周期复用回执；有未闭合账本或失败状态时不自动重发收费请求。外部源变化或登录失效可能需要人工处理。

活动发现只使用已登记的[当前汇总](https://weibo.com/7716940453/Rjxbxzfrn)的完整新观测。旧帖仅用于历史核验，账号下其他帖子不能替代主帖。推荐区日期和正式年月段冲突、占位题名、跨号详情及同日同城共用详情的不同场次进入人工复核。缺失的时间、场地、地址和阵容保持空值，页面显示待公布；每条保留实际观测来源。单条身份冲突进入复核，不阻止其余明确条目；链接无法与正文可靠对应时停止该来源应用。推荐重复行去重，同一详情链接的不同日期仍分别保存，不从缺席推断取消。

`private/discovery-bindings.v1.json` 保存已逐条核对原帖的详情链接与既有活动对应关系，应用时再核对日期和城市；自动新增的绑定由成功应用回执保留。新条目不会按模糊标题覆盖旧活动，也不会把聚合投稿当作官宣。已完成的演出采集可用独立补录入口处理新归档，原运行回执不删除或重写。现有团官号入口仍为已核验预告帖，未启用的候选账号不代表已经覆盖。

在服务器维护锁内以 `idol-maint` 从物化运行目录执行 `npm run pipeline -- discover-events`，只处理当天最新的完整揭示板归档，网络请求数为零；固定日补录回执防止重复应用。有变化时应保留独立补录号、应用前后摘要和待核记录，不能再次启动已完成的周更。补录成功仅代表数据已应用，仍须通过正常构建、发布和核销。

在获准的维护窗口内暂停定时器并关闭月预算，等待在途服务结束，核清历史未决与当前有效版本。由维护负责人保持原全局维护锁，使用同一服务环境、身份与工作目录。仅对已审核的当天完整归档使用既有补录入口。零变化时查当天独立结果即可。有变更时按下列顺序操作。

1. 比对补录结果、活动应用意图、真实应用回执、前后像、公开来源与待审。运行号为 `server-discovery-bootstrap-YYYY-MM-DD`，与周、月运行号分开。冻结 `state/daily/applied/<运行号>.json` 的逐字节 SHA-256 和当前已核的远端及维护仓共同 HEAD。
2. 用维护身份执行 `node --experimental-strip-types private/server/runner.ts prepare-discovery <运行号> <应用回执 SHA-256> <HEAD>`。仅在受控执行窗口中启用维护，月预算仍为零。只有签收通过并产生待发布请求才允许进入发布。原始采集与应用回执保持不变。容量受阻沿用已签收的发布待办，不能再次采集或应用。
3. 使用与服务相同的根发布助手和降权后的 `publish-result`。逐项确认维护回执、已验证提交、根发布回执、消费回执和官网内容。之后恢复原预算、维护开关和定时器，核下次时间。异常时保留原件、首错和中间状态，按同代回退方案收口。

遇 Git 错误，日志中的 `gitOperation` 只记录受控子命令与固定原因分类。仅针对主分支的 `ls-remote` 在明确的瞬时连接错误后允许在原时限内再读取一次。不会重发推送、业务或付费请求。

团体月更遇到个别账号受限、缺失或粉丝值无效时，保留该账号的原值和原观察时间。程序先通过官方只读账单及使用记录核对已请求批次，再追加处置记录并仅查询剩余账号；同轮最多处理 8 批，支持多批中不同账号不可用。完成后通过 Server 酱告知跳过情况，私有应用回执保存账号清单与原因。未知或重复 UID、损坏的整体响应、费用不一致仍停止收费步骤并告警。

官方只读核账请求对网络异常、429 和 5xx 最多尝试 3 次，间隔 1 秒、2 秒，整组请求共用 90 秒上限；身份和格式错误不重试。收费账号查询绝不按网络异常盲目重发。

每轮准备和每笔收费前均在维护锁内只读比对远端主分支与本地 HEAD。远端不可用、漂移或返回多条记录时停止本轮。实际发布仍须重新抓取并核对前像。实扣未知、超出本批上限、账号或单价不符均保留核账错误码并停止，不能按部分响应自动重试。原有部分响应与已批准的价格读取故障恢复中若再失败，单独追加 `weekly-recoveries/<运行号>/blocked.json` 并绑定原始回执，等待人工核销。跨月恢复只能查询尚未实查的账号，费用归实际执行月。

核账后、应用与打包前通知预算顺延和余额耗尽。同轮同类通知合并，渠道故障不阻断发布。成功和失败回执均保留 `monthly`、`notices` 及 `notificationFailures`，检查时按发送结果与错误码分别处置。零查询时采用本次读取的真实余额，未读到余额则保持未知。

### 月度资料复核

私有队列 `state/monthly-profile-review/scheduled-YYYY-MM-01.json` 仅复用同批已核账的用户根对象，不读取正文中的嵌套用户、不下载头像、不增加查询。档案号与账号共同标识一代。昵称、头像地址、简介和明确的活动状态用语仅留字段摘要与原件定位。首次见到的资料线索标作 first，已建基线发生变化标作 changed。仅有状态词不能直接判定解散、休止或恢复。候选不写公开目录，原有粉丝观察仍须独立通过身份、时间及异常变化检查。

在受控物化目录中以维护身份执行 `node --experimental-strip-types private/server/inspectMonthlyProfiles.ts scheduled-2027-01-01`，日期换成待核月份。该命令只读核对签收回执、队列及响应摘要，返回档案号、字段、日期、批次与从零开始的行号。授权复核人可按 `private/weekly-runtime/runs/weekly-responses/<批次>/files/response.json` 的 stdout 解析并核查 users 对应行。仅在原受控环境核对头像使用范围、官号归属及官宣原文，勿导出原始响应。经独立审查确认后走原有全国补证流程，争议资料继续待审。随同代状态备份队列、原件和回执。

## 目录与权限

- `/srv/china-underground-idol/maintenance/repo`：维护用户的 Git 主分支检出；普通推送，不强制覆盖远端。
- `/srv/china-underground-idol/maintenance/workspace`：物化后的兼容工作目录，含私有证据及费用账本。
- `/srv/china-underground-idol/maintenance/state`：调度回执、浏览器正常登录配置、通知去重状态与发布计划。
- `/srv/china-underground-idol/maintenance/seed`：首次迁移的封存私有种子。
- `/etc/china-underground-idol/maintenance.env`：root 持有的 `0600` 配置，保存 Server 酱 SendKey；不要提交或输出文件内容。
- `/usr/local/libexec/idol-maintenance-*`：root 持有的已审核 supervisor 和固定静态发布助手。
- `/srv/china-underground-idol/maintenance-receipts`：root 写入的发布回执；运行用户只读。

业务 Node、浏览器、npm 和 Git 始终以 `idol-maint` 运行。root 发布助手仅校验并复制固定站点的静态白名单、原子切换 release、核验 HTTPS；不执行仓库命令。

## 首次安装与升级

如需显式启用紧凑包，先按[原图仓与紧凑发行](MEDIA_VAULT.md)复核仓库版本、同卷硬链接、两级发布器及回退。默认仍用完整包。

首次按 `bootstrap-server.sh` 建立专用用户和固定依赖；`configure-git.sh` 生成专用部署公钥并固定 GitHub 主机密钥。部署公钥必须由仓库管理员正常授权。官方 CLI 与价格页面分别走正常登录流程，禁止复制旧时间戳冒充新凭据或价格证据。

从已审核提交检出源后，以维护用户执行 `materialize.mjs`，再用 `install-seed.py` 核验种子 tar 的 SHA 与每个文件。种子必须在旧写入者停止、没有未决锁和计费请求时生成；历史账本不可用空目录替代。安装脚本拒绝覆盖不同的既有字节。

`install-service.py` 只从 root 持有的审核快照安装固定文件，并验证传入的 SHA 清单。安装完成不会自动启用 timer；先运行本机确定性测试、服务器免费采集、管理查询、通知和发布验证，再启用三个 timer。

升级代码须先停止三个 timer、等待当前服务退出并保留运行态，审核新提交及其变更；根目录安装器发现已有文件不同会停止，需单独进行版本化替换和回滚准备。不要通过重跑首次安装覆盖工作目录或清空账本。

全国地图首次上线须同步静态站点、维护运行目录的 `private/server/publisher.ts` 与 `/usr/local/libexec/idol-maintenance-publish.py`，不能把仓库源码更新视作已安装。TypeScript 运行副本位于 `/srv/china-underground-idol/maintenance/workspace/work/phase3-20260909/private/server/publisher.ts`。两级发布器只新增 `geography.html`、`styles/geography.css`、`assets/geography.js` 三项公开文件，源数据随独立脚本打包，不开放整个地理数据目录。

新候选必须含完整地图资产。首次迁移校验前版时，仅兼容地图三项全部不存在且其他原必需文件齐全的旧清单；地图只缺一项或两项的半套发布会停止。回滚仍校验旧清单全部文件哈希，并通过 HTTPS 核验该版已声明的关键脚本。升级前在 Linux 隔离临时目录运行 `python3 -m unittest maintenance.test_publish`，并在 `maintenance/runtime` 运行 `node --experimental-strip-types --test private/tests/serverPublisher.test.mjs`；站点 `npm run verify` 同时检查构建与两级发布清单一致。测试只使用临时目录与网络替身，不操作实际发布路径。

维护包对明确白名单中的 UTF-8 源码统一 CRLF/LF 换行后校验和复制，原始来源 SHA 保留，公开文件与私有种子不做字节转换。站点格式检查保留检出文件现有换行，避免 Windows 与 Linux 检出的换行差异阻断发布；其余格式检查仍执行。

## 日常查看

```bash
systemctl list-timers 'idol-maintenance-*' --all
systemctl status idol-maintenance@daily.service idol-maintenance@weekly.service
journalctl -u idol-maintenance@daily.service --since '8 days ago' --no-pager
journalctl -u idol-maintenance@weekly.service --since '32 days ago' --no-pager
```

人工执行 `systemctl start idol-maintenance@daily.service` 同样经过锁与周期幂等检查。团体月更只能在已授权排期和费用门内执行。不要删除 attempt、收费账本、应用计划或通知回执来“重试”；先核对外部账单、公开文件前像及已有回执。

只读价格登录、HTTP、超时或暂不可用故障，负责人先暂停并持锁复核原失败回执、已签收账目及实际请求。月度重试仅限原月。确认后仅为该槽配置 root 管理的 `/etc/china-underground-idol/maintenance-retry-weekly-YYYY-MM-DD.json`，四个字段为 schemaVersion 取 `idol-maintenance-price-retry-v1`、runId 取原 weekly-YYYY-MM-DD、code 取原失败码、receiptSha256 取原 receipt.json 的字节 SHA-256。当前槽重新评估，已有计划仅按原账续未查部分。核账异常、价差、业务调用超时及不明实扣不能用此方式恢复。暂停检查拒绝非法月配置，合法零额度仅关闭收费。

已过期的月度首次空槽保留原失败回执和待查依据。仅当核清旧批零付费请求、零实扣且无计划、恢复或应用残件，才可按 `maintenanceControl.ts` 的 `idol-maintenance-monthly-rollover-v1` 十项字段，在独立的 `/etc/china-underground-idol/maintenance-rollover-weekly-YYYY-MM-01.json` 留存 root 管理的双摘要复核证明，禁止重复键。适用范围限下述原月首日种子缺失及前述四类只读价目故障。价目读取可在原月最后一天开始、次月首日结束。旧月重试许可不得代替跨月证明，已完成恢复的旧月按有效完成回执处理。新月按实际身份、近期观察、实时价目和余额独立排队，不重放旧批。

还原归档时保留原价目文件及历史观察的内容与修改时间。若恢复导致旧时间戳漂移，即使内容相同也继续停发。先在暂停、持锁状态按可信备份和原始记录重新核证，还原可追溯的原始元数据并复验。无可靠依据时保留待审，禁止手工回拨时间或用新证明绕过检查。

已有 `incomplete_weekly_response` 失败时，升级后的团体服务可追加与原 attempt、receipt 字节 SHA 绑定的恢复请求；核账、应用与发布准备通过后追加完成回执，原始失败记录不变。恢复档案位于 `state/weekly-recoveries`。后续预检与健康检查读取有效回执，并继续核验真实应用档案；恢复请求本身不代表完成。跨月恢复的公开记录按实际观察周归槽，旧缓存和缺失账号的旧值、观察时间保持不变。

### 月度运行缺少旧档案输入时的处置

如果服务器已启动本月任务，尚未生成业务计划就报 `weekly_runtime_failed`，先保留原回执并停止收费。该错误本身不证明原因。维护人要在服务身份下禁网复查，确认实际缺失旧档案原件，按历史审核摘要补齐并复验旧账本、月度来源、近期查重及到期账号。核对计费平台、历史价目与观察时间，查清本期计划、守卫、请求、响应、回执、核账及采集结果均为空。任何不确定项继续阻断。

仅当上述原因已经复现、原件已恢复、当月首日尝试与失败均可核实且未产生费用时，才可在暂停、零预算与维护锁内为同一槽写入只读的 root 核准文件。路径沿用 `/etc/china-underground-idol/maintenance-retry-weekly-YYYY-MM-01.json`。选用独立格式 `idol-maintenance-unstarted-retry-v1`，以原始尝试和失败文件的 SHA-256、运行编号及明确原因签收，具体八项字段见 `maintenanceControl.ts`。不得将实际账号、凭据、观察材料或该文件提交到公开仓库。

恢复原有时钟和预算后，由自然健康检查复核主分支与应用账本，申请一次恢复。原尝试和失败保留不变。若已有未完成申请或新故障，先检查 `state/weekly-recoveries/<运行号>/`，禁止重发已开始的查询。容量阻断沿用只续发流程。完成后验收本期核销、公开版本和健康回执，再移回本次临时核准文件并复核有效历史。只读价格读取失败仍用其原有独立流程。

## 告警与人工处理

自动处理不了的错误、来源访问问题和待审变更通过 Server 酱通知。通知仅传递固定分类、运行编号和处理提示；详情留在私有回执，不能包含原始正文、个人资料或凭据。同类故障在 24 小时内去重，每个上海自然日最多 4 次发送尝试；请求结果未知时不立即重发。通知渠道自身失败写入私有账本；资料更新另记 `notificationFailures` 并继续发布，健康告警渠道失败仍会令健康服务失败，需要从 journal 排查。

活动待审及未完成应用 intent 位于 `workspace/work/phase3-20260909/private/store`；周期结果位于 `state/runs`。缺席不当作取消；未完整读取的来源不刷新观察日期。新增官方来源或页面模板需更新注册与测试后发布代码，不自动放宽策略。

发布验证失败会保留冻结计划；已切换时尝试回到上一个 release，并保留 root 回执。构建通过、Git 已推送与 HTTPS 已发布是不同状态，应以对应回执确认。

停止自动维护：

```bash
systemctl disable --now idol-maintenance-daily.timer idol-maintenance-weekly.timer idol-maintenance-health.timer
```

该操作保留站点、历史 release 和全部账本。旧 Codex 定时任务已经退出本套调度，不作为服务器故障的自动替代写入者。

## 独立补录在构建失败后的同日续发

仅限已签收并应用的独立补录发生 `publication_command_failed_npm`。保留原 `state/runs/<runId>/attempt.json`、同目录的 `receipt.json` 和 `state/publish/preparing.json`。先停三个时钟，在零预算和维护锁内核清全部差量，封存失败现场。只还原维护仓中可逐项核对的构建输出，物化站点保留已应用的活动和其余四份输入原件。原提交或经过复核的单一直接修复子提交须与远端、维护仓及运行源码相符。正式操作前务必用同一输入、身份和时限在隔离副本中通过构建。

负责人签收原编号、尝试、失败、准备记录和目标提交。将下列六行按 ASCII 编码，每行含一个结尾 LF，计算整段的小写 SHA-256。摘要和运行材料只留在维护侧。

```text
idol-discovery-npm-retry-v1
<runId>
<attempt.json 的 SHA-256>
<receipt.json 的 SHA-256>
<preparing.json 的 SHA-256>
<目标提交的完整 SHA>
```

按正式发布环境和原紧凑包开关，用维护身份执行一次 `runner.ts resume-publication <runId> <签收摘要> <目标提交>`。保留原记录时间和业务编号，不重做采集、应用或计费。申请目录 `state/publish/discovery-npm/<runId>/` 只允许创建一次。若已存在或再遇异常，保留现场，先查最后成功阶段和远端，禁止重放。旧失败回执保留原义。

续发准备通过后，核对申请目录下的 `request.json`、原样封存的 `preparing.json`、`prepared.json` 和全局待发布、推送验证记录。沿用原 root 发布和 `publish-result` 核销。以正式回执、线上同版和访客实测确认交付，单独记录周期任务的状态。
