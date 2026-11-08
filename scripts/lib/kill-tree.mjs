/**
 * Kill a spawned process AND everything it spawned.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THIS EXISTS
 *
 * `child.kill()` kills one process. The server spawns tool children of its own — the MCP proxy plus
 * its per-server processes — and those survive their parent. Windows delivers no signal to a
 * terminating process, so the dying server gets no chance to clean up after itself: the parent is the
 * only party that can.
 *
 * Measured on this machine (2026-09-27): three suites' leftovers were still running with dead
 * parents — `mcp-on-demand` plus six tool servers each, seven processes and ~480 MB per tree. Killing
 * the three trees returned 20 processes and 1307 MB. Every gate run adds more, which is the kind of
 * growth that only shows up later as "the machine is out of memory and I do not know why".
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * USAGE
 *
 *   const killed = killTree(child.pid);   // best effort, never throws
 *
 * Call it wherever a spawned server is torn down. `child.kill()` alone is not enough.
 * ─────────────────────────────────────────────────────────────────────────────
 */
import { spawnSync } from 'node:child_process';

const IS_WINDOWS = process.platform === 'win32';

/*
 * 绝不能杀的名字 —— 这一条是**用蓝屏换来的**（2026-11-08 12:40，0xEF CRITICAL_PROCESS_DIED，
 * MEMORY.DMP 落在 C:\Windows，前后 7 分钟正是 check:offline 在批量拆服务）。
 *
 * 根因不变式：`taskkill /PID <n> /T /F` **不校验这个 PID 现在是谁**。我们 spawn 的子进程退出后，
 * Windows 会把它的 PID 复用给别的进程 —— 只要复用给 svchost / wininit 这类关键进程，
 * 一条 taskkill 就能把系统送进 0xEF。这不是理论：本机此前已有"关掉关键进程 = 按设计蓝屏"的先例。
 *
 * 所以杀之前必须做两件事：① 它还在吗；② 它的映像名是不是我们**绝不该碰**的那种。
 * 宁可漏杀一个孤儿服务，也不要杀错一次系统进程 —— 漏杀只是慢一点，杀错是整个系统掉线。
 */
const CRITICAL_IMAGES = new Set([
  'system', 'smss.exe', 'csrss.exe', 'wininit.exe', 'winlogon.exe', 'services.exe', 'lsass.exe',
  'svchost.exe', 'fontdrvhost.exe', 'dwm.exe', 'sihost.exe', 'taskhostw.exe', 'memory compression',
]);

/** 进程的映像名（小写）；查不到返回空串。 */
function imageNameOf(pid) {
  // tasklist 只在 Windows 上存在；POSIX 侧没有"映像名"这个概念，交给 process.kill 那条路。
  if (!IS_WINDOWS) return '';
  const out = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true });
  const text = String(out.stdout ?? '').trim();
  if (!text || text.startsWith('INFO:')) return '';
  const m = text.match(/^"([^"]+)"/);
  return m ? m[1].toLowerCase() : '';
}

/**
 * Terminate `pid` and its descendants. Returns whether the direct process is gone.
 *
 * `taskkill /T` is the only Windows way to walk the child tree (Node has no equivalent), and it is
 * also what the sandbox and the launcher already use for the same reason. On POSIX the child is only
 * covered when it was spawned `detached` (its own process group); otherwise the group kill is a
 * no-op and the direct kill still lands, which is exactly the old behaviour rather than a regression.
 */
export function killTree(pid) {
  if (!pid) return true;
  /*
   * 先认人，再动手：PID 会被复用，直接 taskkill 等于闭着眼睛按下扳机。
   *
   * 只在**确证**是系统进程时才拒杀：第一版写成"查不到映像名就当它已经不在"（return true），
   * 代价是孤儿服务不再被回收 —— packages/server 的 mcp-optin 测试当场红了
   * （EBUSY: rmdir …\she-mcp-optin-ws-…，子进程占着 cwd）。正确口径：
   * **能被证明是关键进程 → 拒；证不出来 → 按老办法杀**。蓝屏要防的是 svchost 这一类，
   * 而它们在 tasklist 里永远是可见的。
   */
  if (IS_WINDOWS) {
    // /T includes the tree, /F forces it. Errors (already gone) are not interesting.
    const image = imageNameOf(pid);
    if (CRITICAL_IMAGES.has(image)) return false;
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return true;
  }
  try { process.kill(-pid, 'SIGTERM'); } catch { /* no group of its own, or already gone */ }
  try { process.kill(pid, 'SIGTERM'); } catch { return true; /* already gone */ }
  return true;
}
