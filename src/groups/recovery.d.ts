// typecheck 早于首次构建，目录生成器在打包详情脚本前写入此临时索引。
declare module "*/.build/group-recovery.json" {
  const index: import("../media/pageData").GroupRecovery;
  export default index;
}
