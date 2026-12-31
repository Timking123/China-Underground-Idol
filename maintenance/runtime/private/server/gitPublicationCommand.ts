import { performance } from "node:perf_hooks";
/**
 * 发布子命令只在维护侧记录固定分类。原始命令、错误文本、路径与远端地址绝不写日志。
 * 仅允许同一主分支引用的纯读取在确定的瞬时传输错误后再读一次，沿用总时限。
 */
const operations = new Set([
  "branch",
  "status",
  "rev-parse",
  "ls-files",
  "ls-remote",
  "fetch",
  "diff",
  "add",
  "commit",
  "push",
]);
const readMain = [
  "-c",
  "core.hooksPath=/dev/null",
  "ls-remote",
  "origin",
  "refs/heads/main",
];
type Report = {
  gitOperation: string;
  reason: string;
  attempt: number;
  retry: boolean;
  blocked?: "maintenance_paused" | "maintenance_control_invalid";
};
class GitRetryStopped extends Error {}
function category(error: unknown): string {
  if (
    !error ||
    typeof error !== "object" ||
    !("stderr" in error) ||
    typeof error.stderr !== "string" ||
    !("code" in error) ||
    error.code !== 128 ||
    ("killed" in error && error.killed) ||
    ("signal" in error && error.signal)
  )
    return "other";
  const s = error.stderr;
  // 认证、权限、证书、对端拒绝、混合错误与未知错误都只报告。
  if (
    /certificate|authentication|authoriz|permission|password|credential|denied|forbidden|access rights|not found|could not read|returned error|proxy|HTTP\/[0-9]|SSL|TLS|unable to get|redirect|username|publickey|host key/i.test(
      s,
    )
  )
    return "refused_or_unverified";
  if (!/^fatal: unable to access '[^'\r\n]+': [^\r\n]+\r?\n?$/i.test(s))
    return "other";
  const tail = s.slice(s.lastIndexOf("': ") + 3).trim();
  if (/^Could not resolve host: [a-z0-9.-]+$/i.test(tail))
    return "name_resolution";
  if (
    /^(?:Failed to connect to [a-z0-9.-]+ port \d+(?: after \d+ ms)?: (?:Connection timed out|Timeout was reached)|Connection timed out after \d+ milliseconds|Operation timed out after \d+ milliseconds with \d+ bytes received)$/i.test(
      tail,
    )
  )
    return "transport_timeout";
  if (/^Recv failure: Connection reset by peer$/i.test(tail))
    return "transport_reset";
  return "other";
}
export async function guardedGit(
  args: readonly string[],
  execute: (timeout: number) => Promise<string>,
  check: () => void,
  report: (x: Report) => void = (x) => console.error(JSON.stringify(x)),
  clock: () => number = () => performance.now(),
) {
  const prefix = args[0] === "-c" && args[1] === "core.hooksPath=/dev/null";
  const gitOperation = prefix && operations.has(args[2]) ? args[2] : "other";
  const canRetry =
    args.length === readMain.length && readMain.every((s, i) => args[i] === s);
  const deadline = clock() + 600_000;
  let timeout = 600_000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await execute(timeout);
    } catch (error) {
      const reason = category(error);
      const remaining = Math.floor(deadline - clock());
      const retry =
        attempt === 1 &&
        canRetry &&
        remaining >= 2_000 &&
        ["transport_timeout", "transport_reset", "name_resolution"].includes(
          reason,
        );
      if (!retry) {
        report({ gitOperation, reason, attempt, retry: false });
        throw error;
      }
      try {
        check();
      } catch (cause) {
        const blocked =
          cause instanceof Error && cause.message === "maintenance_paused"
            ? "maintenance_paused"
            : "maintenance_control_invalid";
        report({ gitOperation, reason, attempt, retry: false, blocked });
        throw new GitRetryStopped(blocked, { cause });
      }
      timeout = Math.min(Math.floor(deadline - clock()), 30_000);
      if (timeout < 2_000) {
        report({ gitOperation, reason, attempt, retry: false });
        throw error;
      }
      report({ gitOperation, reason, attempt, retry: true });
    }
  }
}

// 只有真实控制检查拒绝才能保留暂停码，外部命令即使同名也作普通失败处理。
export async function publicationGit(...args: Parameters<typeof guardedGit>) {
  try {
    return await guardedGit(...args);
  } catch (cause) {
    if (cause instanceof GitRetryStopped) throw cause;
    throw new Error("publication_command_failed_git", { cause });
  }
}
