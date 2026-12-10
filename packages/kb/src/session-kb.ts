/*
 * 会话级独立库（2026-12-06，r4）。
 *
 * 用户口径：「一个 chat 一个库」——会话的记忆跟会话走，全局库只放"要跨会话的知识"。
 * 为什么这比"一个大库 + 过滤条件"更好：
 *   · 隔离是**物理的**，不是靠每处查询都记得加 where session_id = ?；
 *   · 一个会话的写入不会污染另一个会话的召回（串味是真实故障，不是理论风险）；
 *   · 会话结束 = 关一个连接，不用清理；
 *   · 删会话不会误删全局知识。
 *
 * 跨会话**不靠混合检索**：要在另一个会话看到，就把那条显式写进全局库（或 kb_link 过去）。
 *
 * 这个文件只做"库的分配与池化"，不碰检索逻辑 —— 检索行为在 engine 里，一层不变。
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { GroupKBEngine } from './engine.js';

/** 会话库放在 `<workspace>/.she/kb-sessions/<安全 id>.sqlite`。 */
export function sessionKbPath(workspaceRoot: string, sessionId: string): string {
  return join(workspaceRoot, '.she', 'kb-sessions', safeSessionId(sessionId) + '.sqlite');
}

/**
 * 把会话 id 变成安全文件名。
 *
 * 必须有：sessionId 来自 URL 参数，直接用会拼出 `../..` 之类的路径 —— 那是往工作区外写文件。
 * 只保留 `[A-Za-z0-9_-]`，其余替换成 `_`，并限制长度（Windows 路径长度限制）。
 */
export function safeSessionId(sessionId: string): string {
  const cleaned = String(sessionId ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return cleaned || 'unknown';
}

export interface SessionKBPoolOptions {
  workspaceRoot: string;
  /** 打开一个引擎；由调用方注入，池不关心 kb 包内部怎么构造。 */
  open: (dbPath: string) => GroupKBEngine;
  /** 池里最多同时开几个连接（默认 4：够用，且不会把文件句柄吃满）。 */
  maxOpen?: number;
}

/**
 * 会话库连接池（按 LRU 关闭）。
 *
 * 为什么需要池：每个引擎握着 sqlite 连接与若干缓存，一个会话开一次没问题，
 * 但一个进程里来回切十个会话就会积累连接。池负责"用过就留着、太久了就关"。
 */
export class SessionKBPool {
  private readonly openEngines = new Map<string, { engine: GroupKBEngine; lastUsed: number }>();

  private readonly maxOpen: number;

  constructor(private readonly opts: SessionKBPoolOptions) {
    this.maxOpen = Math.max(1, opts.maxOpen ?? 4);
  }

  pathFor(sessionId: string): string {
    return sessionKbPath(this.opts.workspaceRoot, sessionId);
  }

  /** 取（或打开）某个会话的库。目录不存在会自动建。 */
  get(sessionId: string): GroupKBEngine {
    const id = safeSessionId(sessionId);
    const hit = this.openEngines.get(id);
    if (hit) {
      hit.lastUsed = Date.now();
      return hit.engine;
    }
    const dbPath = this.pathFor(id);
    mkdirSync(join(this.opts.workspaceRoot, '.she', 'kb-sessions'), { recursive: true });
    const engine = this.opts.open(dbPath);
    this.openEngines.set(id, { engine, lastUsed: Date.now() });
    this.evictIfNeeded();
    return engine;
  }

  /** 会话库是否已经有内容（用于"要不要把全局库的东西带过来"的判断）。 */
  exists(sessionId: string): boolean {
    return existsSync(this.pathFor(sessionId));
  }

  size(): number {
    return this.openEngines.size;
  }

  /** 关掉某个会话（会话删除时用）。 */
  close(sessionId: string): void {
    const id = safeSessionId(sessionId);
    const hit = this.openEngines.get(id);
    if (!hit) return;
    try { (hit.engine as unknown as { store?: { close: () => void } }).store?.close(); } catch { /* 关不掉就算了 */ }
    this.openEngines.delete(id);
  }

  closeAll(): void {
    for (const id of [...this.openEngines.keys()]) this.close(id);
  }

  private evictIfNeeded(): void {
    while (this.openEngines.size > this.maxOpen) {
      let oldestId: string | null = null;
      let oldest = Number.POSITIVE_INFINITY;
      for (const [id, v] of this.openEngines) {
        if (v.lastUsed < oldest) { oldest = v.lastUsed; oldestId = id; }
      }
      if (!oldestId) return;
      this.close(oldestId);
    }
  }
}

/**
 * 这个会话该不该用独立库。
 *
 * 规则：会话**创建时间晚于**会话库启用时间才用。老会话继续走全局库 ——
 * 它们的记忆都在那里，一旦切到空库就等于失忆（实测过：50 条判据红）。
 *
 * 三个边界都是刻意的：
 *   · enabledAt 缺失或非法 → 不用会话库（宁可维持现状，也不能悄悄把记忆搬走）；
 *   · sessionCreatedAt 缺失 → 不用（无法判断新旧，就当成老的）；
 *   · 显式 force=true → 用（测试与手动迁移需要）。
 */
export function shouldUseSessionKb(
  sessionCreatedAt: number | undefined,
  enabledAt: number | undefined,
  force = false,
): boolean {
  if (force) return true;
  if (!Number.isFinite(enabledAt) || (enabledAt ?? 0) <= 0) return false;
  if (!Number.isFinite(sessionCreatedAt) || (sessionCreatedAt ?? 0) <= 0) return false;
  return (sessionCreatedAt as number) > (enabledAt as number);
}