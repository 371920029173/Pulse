import Database from 'better-sqlite3';
import type { Group, MemoryNode, Edge, GroupStats, EdgeKind } from '@she/shared';
import { randomUUID } from 'node:crypto';
import { encodeVector } from './vectors.js';

// ─── Row types for SQLite serialization ───

interface GroupRow {
  id: string;
  name: string;
  name_is_group_ref: number;
  parent_group_id: string | null;
  child_group_ids: string;
  memory_ids: string;
  weak_edge_ids: string;
  cross_group_edge_ids: string;
  competition_subgroup_ids: string;
  is_competition_subgroup: number;
  local_index: string;
  hormone_marker: number;
  trust_constant: number;
  is_dormant: number;
  stats: string;
  max_children_before_split: number;
  created_at: number;
  updated_at: number;
}

interface MemoryRow {
  id: string;
  kind: string;
  title: string;
  content: string;
  metadata: string;
  group_ids: string;
  access_count: number;
  last_accessed_at: number;
  created_at: number;
  updated_at: number;
  is_dormant: number;
}

interface EdgeRow {
  id: string;
  kind: string;
  source_id: string;
  target_id: string;
  weight: number;
  direction: string;
  evidence: string | null;
  falsifiers: string | null;
  created_at: number;
}

// ─── Conversion helpers ───

function rowToGroup(row: GroupRow): Group {
  return {
    id: row.id,
    name: row.name,
    nameIsGroupRef: !!row.name_is_group_ref,
    parentGroupId: row.parent_group_id,
    childGroupIds: JSON.parse(row.child_group_ids),
    memoryIds: JSON.parse(row.memory_ids),
    weakEdgeIds: JSON.parse(row.weak_edge_ids),
    crossGroupEdgeIds: JSON.parse(row.cross_group_edge_ids),
    competitionSubgroupIds: JSON.parse(row.competition_subgroup_ids),
    isCompetitionSubgroup: !!row.is_competition_subgroup,
    localIndex: JSON.parse(row.local_index),
    hormoneMarker: row.hormone_marker,
    trustConstant: row.trust_constant,
    isDormant: !!row.is_dormant,
    stats: JSON.parse(row.stats),
    maxChildrenBeforeSplit: row.max_children_before_split,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMemory(row: MemoryRow): MemoryNode {
  return {
    id: row.id,
    kind: row.kind as MemoryNode['kind'],
    title: row.title,
    content: row.content,
    metadata: JSON.parse(row.metadata),
    groupIds: JSON.parse(row.group_ids),
    accessCount: row.access_count,
    lastAccessedAt: row.last_accessed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    isDormant: !!row.is_dormant,
  };
}

function rowToEdge(row: EdgeRow): Edge {
  return {
    id: row.id,
    kind: row.kind as EdgeKind,
    sourceId: row.source_id,
    targetId: row.target_id,
    weight: row.weight,
    direction: row.direction as Edge['direction'],
    evidence: row.evidence ?? undefined,
    falsifiers: row.falsifiers ? JSON.parse(row.falsifiers) : undefined,
    createdAt: row.created_at,
  };
}

function defaultStats(): GroupStats {
  return {
    totalMemories: 0,
    directMemories: 0,
    compressedMemories: 0,
    totalChildren: 0,
    accessCount: 0,
  };
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;

/**
 * Tokenize a query for entry-point lookup.
 *
 * Latin words are kept whole (length > 1 to avoid noise). CJK runs are split
 * into character bigrams because they are not space-delimited, so an exact
 * whole-run match would almost never hit.
 */
export function tokenizeQuery(query: string): string[] {
  const lowered = query.toLowerCase();
  const out = new Set<string>();

  for (const part of lowered.split(/[^\p{L}\p{N}_.\-/]+/u)) {
    if (!part) continue;
    const cjkRuns = part.match(CJK_RE);
    if (cjkRuns?.length) {
      for (const run of cjkRuns) {
        if (run.length >= 2) {
          out.add(run);
          for (let i = 0; i + 2 <= run.length; i++) out.add(run.slice(i, i + 2));
        }
      }
      const rest = part.replace(CJK_RE, ' ').trim();
      if (rest.length > 1) out.add(rest);
    } else if (part.length > 1) {
      out.add(part);
    }
  }
  return [...out];
}

// ─── Lexical (BM25) index ───
//
// The structural channel handles *where* knowledge lives and how it relates.
// It is weak at "which exact document is about this term" — that is what
// traditional IR is good at. This index supplies the classic BM25 ranking so
// the two channels can be fused (hybrid retrieval) instead of relying on
// substring matching.

/** 段级索引：把长正文切成重叠窗口，让短短语与它所在的段同尺度竞争。 */
interface PassageIndex {
  /** token -> [[passageIndex, tf], ...] */
  postings: Map<string, Array<[number, number]>>;
  /** passageIndex -> 所属记忆 */
  owner: string[];
  len: number[];
  avgLen: number;
}

interface LexicalIndex {
  /** token -> (memoryId -> weighted term frequency) */
  postings: Map<string, Map<string, number>>;
  docLen: Map<string, number>;
  avgDocLen: number;
  docCount: number;
  /** 段级索引（懒建，见 getLexicalIndex） */
  passage?: PassageIndex;
}

const BM25_K1 = 1.2;
const BM25_B = 0.75;
/** Title terms count for more than body terms (field weighting). */
const BM25_TITLE_WEIGHT = 2.5;

export interface LexicalHit {
  mem: MemoryNode;
  score: number;
}

/** A pre-tokenised, weighted query term for `bm25Search` (see `retrieval-lexicon.ts`). */
export interface WeightedQueryTerm {
  token: string;
  weight: number;
}

// ─── Input types for creation ───

export interface CreateGroupInput {
  name: string;
  nameIsGroupRef?: boolean;
  parentGroupId?: string | null;
  maxChildrenBeforeSplit?: number;
}

export interface CreateMemoryInput {
  kind: MemoryNode['kind'];
  title: string;
  content: string;
  metadata?: Record<string, unknown>;
  groupIds?: string[];
}

export interface CreateEdgeInput {
  kind: EdgeKind;
  sourceId: string;
  targetId: string;
  weight?: number;
  direction?: Edge['direction'];
  evidence?: string;
  falsifiers?: string[];
}

// ─── KBStore class ───

/**
 * Open a connection with the pragmas this store requires.
 *
 * Shared by the constructor and by the reopen path below, because a connection rebuilt after a
 * close must be configured exactly like the first one — notably `journal_mode = DELETE`, without
 * which a reopened base would start leaving its rows in a `-wal` sidecar and every copy of the
 * file ("look at kb.sqlite") would silently read an empty database.
 */
function openConnection(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  // DELETE, not WAL: the bytes live in kb.sqlite itself. WAL leaves the real
  // rows in a sidecar, so a copy or a look at the main file sees an empty base.
  db.pragma('journal_mode = DELETE');
  /*
   * 默认 FULL（掉电也不丢已提交的写）。允许通过环境变量降到 NORMAL：
   * NORMAL 在掉电时可能丢最后几次写、但**不会损坏库**，换来明显的写吞吐。
   * 默认不降级 —— 记忆是长期资产，宁可慢一点。
   */
  db.pragma(process.env.SHE_KB_SYNC === 'normal' ? 'synchronous = NORMAL' : 'synchronous = FULL');
  db.pragma('foreign_keys = ON');
  /*
   * 纯读/内存侧的三项，不改变持久化语义：
   *   cache_size 默认只有 2MB —— 知识库稍大就一直在读页；
   *   mmap_size 让读路径少一次拷贝；
   *   temp_store=MEMORY 把排序/临时表放内存。
   */
  db.pragma('cache_size = -16000');
  db.pragma('mmap_size = 268435456');
  db.pragma('temp_store = MEMORY');
  return db;
}

export class KBStore {
  private conn: Database.Database;
  private readonly dbPath: string;
  /** How many times a connection somebody else closed had to be rebuilt. See `db`. */
  private reopens = 0;
  /** Lazily built BM25 index; invalidated on any memory mutation. */
  private lexical: LexicalIndex | null = null;
  /**
   * Bumped on every group or memory write. Lets a caller cache something derived from the
   * structure (the engine's group vocabulary) and know when it is stale, without the store having
   * to know what was derived. Access-count updates do not bump it: they change no text or membership.
   */
  private writeGeneration = 0;

  /** See `writeGeneration`. */
  get generation(): number {
    return this.writeGeneration;
  }
  /**
   * Group object cache.
   *
   * Query paths previously called getGroup() once per memory per token, which
   * is an N+1 against SQLite and dominated retrieval time on larger KBs. Groups
   * change rarely compared to how often they are read, so cache them and
   * invalidate on every group write.
   */
  private groupCache = new Map<string, Group>();
  /**
   * Memory object cache.
   *
   * Instrumentation showed a single query issued ~6400 single-row SELECTs via
   * getMemory() (group-sibling scans during propagation), which was ~58% of
   * total query time. Memories change far less often than they are read, so
   * cache them and invalidate on write. Bounded to keep RAM sane on huge KBs.
   */
  private memCache = new Map<string, MemoryNode>();
  private static readonly MEM_CACHE_MAX = 20000;
  /** Memoized prepared statements (prepare() re-parses on every call). */
  private stmtCache = new Map<string, Database.Statement>();

  /**
   * The live connection, reopened on demand.
   *
   * This store is shared and long-lived: an Agent is built with the engine for its session's
   * directory and holds that reference for the whole session. The store itself, meanwhile, can be
   * closed by lifecycle events that know nothing about that holder — remounting the knowledge base
   * when the workspace or the KB path changes, `share`/`merge` closing it before copying the file,
   * and worktree cleanup releasing the handle so Windows can delete the directory. Each of those
   * closed a store a live holder still pointed at, and better-sqlite3's answer to using a closed
   * connection is a bare `The database connection is not open` — on every subsequent call,
   * permanently, with no recovery short of restarting the process.
   *
   * That is not hypothetical: on 2026-09-27 a workspace switch at 16:34 closed the store a
   * then 14-hour-old session was using, and for the rest of the day `kb_query`, `kb_upsert`,
   * `kb_edit` and `errorbook_lookup` all failed with that message while the UI, which reads the
   * freshly mounted store, worked perfectly. It reads like a corrupted database; it was a closed
   * handle.
   *
   * Reopening is safe because the path never changes: a session pinned to a directory must keep
   * seeing that directory's knowledge base, which is exactly what reopening re-establishes.
   * (The other half of the fix is not closing a store that is still in use — see the server's
   * `mountWorkspace` and `disposeWorkspace`.)
   */
  private get db(): Database.Database {
    if (this.conn.open) return this.conn;
    this.conn = openConnection(this.dbPath);
    /*
     * Prepared statements belong to the connection that prepared them and throw once it is gone,
     * and the caches describe rows read through it — so none of them may outlive a reopen.
     */
    this.stmtCache.clear();
    this.memCache.clear();
    this.groupCache.clear();
    this.lexical = null;
    this.reopens++;
    return this.conn;
  }

  /** Whether the connection is currently usable. Read before handing this store to somebody else. */
  get isOpen(): boolean {
    return this.conn.open;
  }

  /**
   * How many times a closed connection has been rebuilt (0 in a healthy process).
   *
   * Exposed so "somebody closed my handle" is observable instead of silently papered over: a
   * non-zero value means a lifecycle path closed a store that was still in use.
   */
  get reopenCount(): number {
    return this.reopens;
  }

  private cacheMemory(mem: MemoryNode): MemoryNode {
    if (this.memCache.size >= KBStore.MEM_CACHE_MAX) this.memCache.clear();
    this.memCache.set(mem.id, mem);
    return mem;
  }

  private invalidateMemories(): void {
    this.memCache.clear();
  }

  private invalidateMemory(id: string): void {
    this.memCache.delete(id);
  }

  private stmt(sql: string): Database.Statement {
    /*
     * Touch the connection before the cache. The getter reopens a closed connection and clears the
     * cache when it does; reading the cache first would hand out a Statement belonging to the dead
     * connection — which throws `The database connection is not open` and, worse, never gives the
     * reopen a chance to happen at all.
     */
    const db = this.db;
    let s = this.stmtCache.get(sql);
    if (!s) {
      s = db.prepare(sql);
      this.stmtCache.set(sql, s);
    }
    return s;
  }

  private invalidateGroups(): void {
    this.groupCache.clear();
  }

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.conn = openConnection(dbPath);
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS groups (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        name_is_group_ref INTEGER NOT NULL DEFAULT 0,
        parent_group_id TEXT,
        child_group_ids TEXT NOT NULL DEFAULT '[]',
        memory_ids TEXT NOT NULL DEFAULT '[]',
        weak_edge_ids TEXT NOT NULL DEFAULT '[]',
        cross_group_edge_ids TEXT NOT NULL DEFAULT '[]',
        competition_subgroup_ids TEXT NOT NULL DEFAULT '[]',
        is_competition_subgroup INTEGER NOT NULL DEFAULT 0,
        local_index TEXT NOT NULL DEFAULT '{}',
        hormone_marker REAL NOT NULL DEFAULT 1.0,
        trust_constant REAL NOT NULL DEFAULT 1.0,
        is_dormant INTEGER NOT NULL DEFAULT 0,
        stats TEXT NOT NULL DEFAULT '${JSON.stringify(defaultStats())}',
        max_children_before_split INTEGER NOT NULL DEFAULT 12,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}',
        group_ids TEXT NOT NULL DEFAULT '[]',
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        is_dormant INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS edges (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        weight REAL NOT NULL DEFAULT 1.0,
        direction TEXT NOT NULL DEFAULT 'bidirectional',
        evidence TEXT,
        falsifiers TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id);
      CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id);
      CREATE INDEX IF NOT EXISTS idx_groups_parent ON groups(parent_group_id);
      CREATE INDEX IF NOT EXISTS idx_memories_dormant ON memories(is_dormant);
  /*
   * 轻量向量第三通道的存储（2026-11-28）。
   *
   * 不引 sqlite-vec：那扩展没有预编译二进制时会让**整个 KB 起不来**，而这个通道默认是关的。
   * 向量就是 Float32 的字节（dim 记下来，换 embedding 模型后维度不同的旧向量不参与比较）。
   * 这张表为空时（默认情况）对现有查询零影响。
   */
  CREATE TABLE IF NOT EXISTS vec_memories (
    memory_id TEXT PRIMARY KEY,
    dim INTEGER NOT NULL,
    model TEXT NOT NULL DEFAULT '',
    vec BLOB NOT NULL,
    updated_at INTEGER NOT NULL
  );
    `);
  }

  // ─── Group CRUD ───

  getGroup(id: string): Group | undefined {
    const cached = this.groupCache.get(id);
    if (cached) return cached;
    const row = this.stmt('SELECT * FROM groups WHERE id = ?').get(id) as GroupRow | undefined;
    if (!row) return undefined;
    const group = rowToGroup(row);
    this.groupCache.set(id, group);
    return group;
  }

  getAllGroups(): Group[] {
    const rows = this.stmt('SELECT * FROM groups').all() as GroupRow[];
    const groups = rows.map(rowToGroup);
    // Warm the cache — callers almost always follow up with getGroup().
    for (const g of groups) this.groupCache.set(g.id, g);
    return groups;
  }

  getRootGroups(): Group[] {
    const rows = this.stmt('SELECT * FROM groups WHERE parent_group_id IS NULL').all() as GroupRow[];
    return rows.map(rowToGroup);
  }

  getMemoriesByGroup(groupId: string): MemoryNode[] {
    const group = this.getGroup(groupId);
    if (!group) return [];
    return group.memoryIds.map(id => this.getMemory(id)).filter((m): m is MemoryNode => m !== undefined);
  }

  /**
   * Every memory CREATED at or after `since`, oldest first.
   *
   * Exists for the harvest a delegated child's notes go through: a child works on a private copy of
   * this database, and when it ends the parent needs to know what it wrote before the copy is
   * deleted. `created_at` and not `updated_at` on purpose — group maintenance moves memories
   * between groups with `updateMemory`, which stamps `updated_at`, so an updated-since filter would
   * report the parent's own older notes as "written by the child" and invite the parent to absorb
   * things it already had.
   *
   * The caller supplies the timestamp it took BEFORE the copy was made, so the boundary is its
   * own decision rather than something inferred here.
   */
  memoriesCreatedSince(since: number): MemoryNode[] {
    const rows = this.stmt('SELECT * FROM memories WHERE created_at >= ? ORDER BY created_at ASC')
      .all(since) as MemoryRow[];
    return rows.map(rowToMemory);
  }

  getEdgesBetween(a: string, b: string): Edge[] {
    const rows = this.db.prepare(
      'SELECT * FROM edges WHERE (source_id = ? AND target_id = ?) OR (source_id = ? AND target_id = ?)'
    ).all(a, b, b, a) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  getStats(): { totalGroups: number; totalMemories: number; totalEdges: number } {
    const groups = (this.db.prepare('SELECT COUNT(*) as c FROM groups').get() as { c: number }).c;
    const memories = (this.db.prepare('SELECT COUNT(*) as c FROM memories').get() as { c: number }).c;
    const edges = (this.db.prepare('SELECT COUNT(*) as c FROM edges').get() as { c: number }).c;
    return { totalGroups: groups, totalMemories: memories, totalEdges: edges };
  }

  createGroup(input: CreateGroupInput): Group {
    const now = Date.now();
    const id = randomUUID();
    const stats = defaultStats();

    this.invalidateGroups();
    this.writeGeneration++;
    this.db.prepare(`
      INSERT INTO groups (id, name, name_is_group_ref, parent_group_id, child_group_ids,
        memory_ids, weak_edge_ids, cross_group_edge_ids, competition_subgroup_ids,
        is_competition_subgroup, local_index, hormone_marker, trust_constant,
        is_dormant, stats, max_children_before_split, created_at, updated_at)
      VALUES (?, ?, ?, ?, '[]', '[]', '[]', '[]', '[]', 0, '{}', 1.0, 1.0, 0, ?, ?, ?, ?)
    `).run(
      id,
      input.name,
      input.nameIsGroupRef ? 1 : 0,
      input.parentGroupId ?? null,
      JSON.stringify(stats),
      input.maxChildrenBeforeSplit ?? 12,
      now,
      now,
    );

    return this.getGroup(id)!;
  }

  updateGroup(id: string, partial: Partial<Group>): Group {
    const existing = this.getGroup(id);
    if (!existing) throw new Error(`Group not found: ${id}`);

    const now = Date.now();
    const merged = { ...existing, ...partial, updatedAt: now };

    // Drop the cached copy before writing so the read-back at the end is fresh.
    this.invalidateGroups();
    this.writeGeneration++;
    this.db.prepare(`
      UPDATE groups SET
        name = ?, name_is_group_ref = ?, parent_group_id = ?,
        child_group_ids = ?, memory_ids = ?, weak_edge_ids = ?,
        cross_group_edge_ids = ?, competition_subgroup_ids = ?,
        is_competition_subgroup = ?, local_index = ?,
        hormone_marker = ?, trust_constant = ?, is_dormant = ?,
        stats = ?, max_children_before_split = ?, updated_at = ?
      WHERE id = ?
    `).run(
      merged.name,
      merged.nameIsGroupRef ? 1 : 0,
      merged.parentGroupId,
      JSON.stringify(merged.childGroupIds),
      JSON.stringify(merged.memoryIds),
      JSON.stringify(merged.weakEdgeIds),
      JSON.stringify(merged.crossGroupEdgeIds),
      JSON.stringify(merged.competitionSubgroupIds),
      merged.isCompetitionSubgroup ? 1 : 0,
      JSON.stringify(merged.localIndex),
      merged.hormoneMarker,
      merged.trustConstant,
      merged.isDormant ? 1 : 0,
      JSON.stringify(merged.stats),
      merged.maxChildrenBeforeSplit,
      merged.updatedAt,
      id,
    );

    return this.getGroup(id)!;
  }

  deleteGroup(id: string): void {
    this.invalidateGroups();
    this.writeGeneration++;
    this.db.prepare('DELETE FROM groups WHERE id = ?').run(id);
  }

  // ─── Memory CRUD ───

  getMemory(id: string): MemoryNode | undefined {
    const cached = this.memCache.get(id);
    if (cached) return cached;
    const row = this.stmt('SELECT * FROM memories WHERE id = ?').get(id) as MemoryRow | undefined;
    return row ? this.cacheMemory(rowToMemory(row)) : undefined;
  }

  /**
   * Score memories against explicit anchors and/or query tokens.
   * Anchors are exact (@group / #title / id); tokens are fuzzy containment.
   */
  private scoreMemories(
    query: string,
    opts: { useAnchors: boolean; useTokens: boolean },
  ): { mem: MemoryNode; score: number }[] {
    const raw = query.trim();
    if (!raw) return [];

    const anchors = opts.useAnchors
      ? raw.match(/@group:[^\s]+|@[^\s]+|#[^\s]+|\b(?:node|grp|group|mem|seed)_[a-zA-Z0-9-]+\b/g) ?? []
      : [];
    const tokens = opts.useTokens ? tokenizeQuery(raw) : [];
    if (!anchors.length && !tokens.length) return [];

    const allMems = this.stmt('SELECT * FROM memories').all() as MemoryRow[];
    const scored: { mem: MemoryNode; score: number }[] = [];

    for (const row of allMems) {
      const mem = rowToMemory(row);
      const titleLower = mem.title.toLowerCase();
      const titleStem = titleLower.replace(/\.[^.]+$/, '');
      const contentLower = mem.content.toLowerCase();
      const groupNames = mem.groupIds
        .map((gid) => this.getGroup(gid))
        .filter((g): g is NonNullable<typeof g> => Boolean(g))
        .map((g) => g.name.toLowerCase());
      let score = 0;

      // Explicit anchors are the strongest signal.
      for (const a of anchors) {
        if (a.startsWith('#')) {
          const t = a.slice(1).toLowerCase();
          if (titleLower === t || titleStem === t) score += 8;
        } else if (a.startsWith('@')) {
          const name = a.replace(/^@group:/, '').replace(/^@/, '').toLowerCase();
          if (groupNames.includes(name)) score += 8;
        } else if (a === mem.id) {
          score += 8;
        }
      }

      // Token containment. Titles/group names rank above body text so the
      // propagation starts from the most structurally relevant entry points.
      for (const tok of tokens) {
        if (titleLower === tok) score += 5;
        else if (titleStem === tok) score += 4;
        else if (titleLower.includes(tok)) score += 3;

        if (groupNames.some((n) => n === tok)) score += 3;
        else if (groupNames.some((n) => n.includes(tok))) score += 2;

        if (contentLower.includes(tok)) score += 1;
      }

      if (score > 0) scored.push({ mem, score });
    }

    scored.sort((a, b) => b.score - a.score || a.mem.createdAt - b.mem.createdAt);
    return scored;
  }

  /**
   * Bootstrap lookup: locate ENTRY POINTS into the group structure for a query.
   *
   * Mixes explicit anchors with fuzzy token containment. `findExplicitAnchors`
   * is the stricter variant used by hybrid retrieval, where fuzzy matches must
   * NOT be treated as high-confidence anchors.
   *
   * Hard rules preserved: no embeddings, no cosine similarity, no FTS index,
   * no automatic promotion of edge kinds.
   */
  findSeedNodes(query: string): MemoryNode[] {
    return this.scoreMemories(query, { useAnchors: true, useTokens: true }).map((s) => s.mem);
  }

  /** Only true anchors: `@group:name`, `@name`, `#title`, or an explicit node id. */
  findExplicitAnchors(query: string): MemoryNode[] {
    return this.scoreMemories(query, { useAnchors: true, useTokens: false }).map((s) => s.mem);
  }

  createMemory(input: CreateMemoryInput): MemoryNode {
    const now = Date.now();
    const id = randomUUID();

    this.db.prepare(`
      INSERT INTO memories (id, kind, title, content, metadata, group_ids,
        access_count, last_accessed_at, created_at, updated_at, is_dormant)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0)
    `).run(
      id,
      input.kind,
      input.title,
      input.content,
      JSON.stringify(input.metadata ?? {}),
      JSON.stringify(input.groupIds ?? []),
      now,
      now,
      now,
    );
    this.lexical = null;
    this.writeGeneration++;
    this.invalidateMemory(id);
    this.invalidateMemories();

    return this.getMemory(id)!;
  }

  updateMemory(id: string, partial: Partial<MemoryNode>): MemoryNode {
    const existing = this.getMemory(id);
    if (!existing) throw new Error(`Memory not found: ${id}`);

    const now = Date.now();
    const merged = { ...existing, ...partial, updatedAt: now };

    this.db.prepare(`
      UPDATE memories SET
        kind = ?, title = ?, content = ?, metadata = ?, group_ids = ?,
        access_count = ?, last_accessed_at = ?, updated_at = ?, is_dormant = ?,
        /*
         * created_at 必须在这里：签名收 Partial<MemoryNode>（含 createdAt），merged 也合了它，
         * 但列清单里漏了这一列 —— 传了等于没传、还不报错。memoriesCreatedSince() 是子代理成果
         * 收割的边界判据（server 侧在用），任何想回填创建时间的调用方都会静默失效。
         */
        created_at = ?
      WHERE id = ?
    `).run(
      merged.kind,
      merged.title,
      merged.content,
      JSON.stringify(merged.metadata),
      JSON.stringify(merged.groupIds),
      merged.accessCount,
      merged.lastAccessedAt,
      merged.updatedAt,
      merged.isDormant ? 1 : 0,
      /* 与 UPDATE 里的 created_at = ? 对应。缺了这一行就是 "Too few parameter values"。 */
      merged.createdAt,
      id,
    );
    this.lexical = null;
    this.writeGeneration++;
    this.invalidateMemories();

    return this.getMemory(id)!;
  }

  /**
   * Remove a memory — and everything that still names it.
   *
   * A bare `DELETE FROM memories` leaves the graph inconsistent, and nothing downstream repairs it:
   *
   *   - **Edges** keep a `source_id` / `target_id` for a row that no longer exists. These are the
   *     dangerous half. Resonance traversal follows an edge and then looks up its far end, so a
   *     dangling edge is either a step that lands on nothing or a crash, depending on the caller —
   *     and the `co_occurrence` edges the error book writes mean every deletion of a book entry
   *     leaves some behind.
   *   - **The group still lists the id** in `memory_ids`, so counts and any UI reading the group
   *     disagree with the table. Nodes in a group the delete did not go through — a dormant sweep,
   *     a merge — leave it behind with no code path that would ever clean it.
   *
   * Found by deleting rows out of a live database and then asking it what it thought it had: five
   * edges pointed at four memories that were gone, and the group they were filed under still named
   * all four. Deleting one node has to mean one node.
   */
  /**
   * 写入/覆盖一条向量。失败由调用方吞掉（embedding 是**可选**能力，不能阻塞写库）。
   */
  putVector(memoryId: string, vec: Float32Array, model = ''): void {
    this.db.prepare(
      `INSERT INTO vec_memories (memory_id, dim, model, vec, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(memory_id) DO UPDATE SET dim = excluded.dim, model = excluded.model,
         vec = excluded.vec, updated_at = excluded.updated_at`,
    ).run(memoryId, vec.length, model, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength), Date.now());
  }

  getVector(memoryId: string): { vec: Float32Array; dim: number; model: string } | null {
    const row = this.db.prepare('SELECT dim, model, vec FROM vec_memories WHERE memory_id = ?')
      .get(memoryId) as { dim: number; model: string; vec: Buffer } | undefined;
    if (!row) return null;
    const vec = new Float32Array(row.dim);
    for (let i = 0; i < row.dim; i++) vec[i] = row.vec.readFloatLE(i * 4);
    return { vec, dim: row.dim, model: row.model };
  }

  /** 扫描用：只取“有向量的记忆”，并带上它的 id。 */
  /**
   * 批量写向量：500 条一个事务。
   *
   * 为什么必须包事务：单条 putVector 每次 autocommit，2.5 万条回填实测 600 秒没写完 ——
   * 那不是"慢一点"，是回填这条路走不通。包事务后同样的量是秒级（见 s3 的实测数字）。
   * 一只包 500 条而不是一次全包：事务太大时 WAL 会涨得很厉害，而 500 条已经摊薄了开销。
   */
  putVectorsBulk(rows: Array<{ id: string; vec: Float32Array; model: string }>): number {
    if (rows.length === 0) return 0;
    const stmt = this.db.prepare(
      "INSERT INTO vec_memories (memory_id, dim, model, vec, updated_at) VALUES (?, ?, ?, ?, ?) "
      + "ON CONFLICT(memory_id) DO UPDATE SET dim = excluded.dim, model = excluded.model, vec = excluded.vec, updated_at = excluded.updated_at",
    );
    const now = Date.now();
    let written = 0;
    const BATCH = 500;
    for (let i = 0; i < rows.length; i += BATCH) {
      const slice = rows.slice(i, i + BATCH);
      const run = this.db.transaction(() => {
        for (const r of slice) {
          stmt.run(r.id, r.vec.length, r.model, encodeVector(Array.from(r.vec)), now);
          written += 1;
        }
      });
      run();
    }
    return written;
  }
  /**
   * 按 id 批量取向量 —— 结构通道筛出候选后，只取这两三百条。
   *
   * 为什么必须分块：SQLite 的变量上限是 999，2.5 万条候选直接 IN 会报
   * "too many SQL variables"；400 一块留足余量。
   */
  getVectorsByIds(ids: readonly string[]): Array<{ id: string; dim: number; model: string; vec: Float32Array }> {
    if (ids.length === 0) return [];
    const out: Array<{ id: string; dim: number; model: string; vec: Float32Array }> = [];
    const CHUNK = 400;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const chunk = ids.slice(i, i + CHUNK);
      const holes = chunk.map(() => '?').join(',');
      const rows = this.db.prepare(
        'SELECT memory_id, dim, model, vec FROM vec_memories WHERE memory_id IN (' + holes + ')',
      ).all(...chunk) as Array<{ memory_id: string; dim: number; model: string; vec: Buffer }>;
      for (const r of rows) {
        const vec = new Float32Array(r.dim);
        for (let k = 0; k < r.dim; k++) vec[k] = r.vec.readFloatLE(k * 4);
        out.push({ id: r.memory_id, dim: r.dim, model: r.model, vec });
      }
    }
    return out;
  }

  listVectors(limit = 200_000): Array<{ id: string; dim: number; model: string; vec: Float32Array }> {
    const rows = this.db.prepare(
      'SELECT memory_id, dim, model, vec FROM vec_memories ORDER BY updated_at DESC LIMIT ?',
    ).all(limit) as Array<{ memory_id: string; dim: number; model: string; vec: Buffer }>;
    return rows.map((r) => {
      const vec = new Float32Array(r.dim);
      for (let i = 0; i < r.dim; i++) vec[i] = r.vec.readFloatLE(i * 4);
      return { id: r.memory_id, dim: r.dim, model: r.model, vec };
    });
  }

  /**
   * 标了 embedding_pending 的节点（写入时算失败的那些）。
   *
   * 用 JSON1 在 SQL 里筛，而不是把全部记忆读进内存再过滤 —— 后者在 2.5 万节点的库上每次补算
   * 都要反序列化整个库。
   */
  listPendingEmbeddings(limit = 16): Array<{ id: string; title: string; content: string }> {
    const rows = this.db.prepare(
      `SELECT id, title, content FROM memories
        WHERE json_extract(metadata, '$.embedding_pending') = 1
        ORDER BY updated_at DESC LIMIT ?`,
    ).all(limit) as Array<{ id: string; title: string; content: string }>;
    return rows;
  }

  deleteVector(memoryId: string): void {
    this.db.prepare('DELETE FROM vec_memories WHERE memory_id = ?').run(memoryId);
  }

  deleteMemory(id: string): void {
    /* 硬删一条记忆，向量也必须走 —— 否则扫描会一直带着一条已经不存在的节点的向量。 */
    this.deleteVector(id);
    const doomedEdges = this.db.prepare(
      'SELECT id FROM edges WHERE source_id = ? OR target_id = ?',
    ).all(id, id) as { id: string }[];
    const cut = new Set(doomedEdges.map((e) => e.id));
    this.db.prepare('DELETE FROM edges WHERE source_id = ? OR target_id = ?').run(id, id);

    // Snapshot first: `updateGroup` invalidates the group cache on every call.
    for (const group of this.getAllGroups()) {
      const member = group.memoryIds.includes(id);
      const weak = group.weakEdgeIds.some((e) => cut.has(e));
      const cross = group.crossGroupEdgeIds.some((e) => cut.has(e));
      if (!member && !weak && !cross) continue;
      this.updateGroup(group.id, {
        memoryIds: group.memoryIds.filter((m) => m !== id),
        weakEdgeIds: group.weakEdgeIds.filter((e) => !cut.has(e)),
        crossGroupEdgeIds: group.crossGroupEdgeIds.filter((e) => !cut.has(e)),
      });
    }

    this.db.prepare('DELETE FROM memories WHERE id = ?').run(id);
    this.lexical = null;
    this.writeGeneration++;
    this.invalidateMemory(id);
  }

  // ─── Lexical (BM25) retrieval ───

  private getLexicalIndex(): LexicalIndex {
    if (this.lexical) return this.lexical;
    const postings = new Map<string, Map<string, number>>();
    const docLen = new Map<string, number>();

    const rows = this.stmt('SELECT id, title, content FROM memories').all() as {
      id: string;
      title: string;
      content: string;
    }[];

    /* 段：240 字窗口 / 80 字重叠。窗口与重叠是实测选出来的第一组，未扫参。 */
    const PASSAGE_W = 240;
    const PASSAGE_OV = 80;
    const pPostings = new Map<string, Array<[number, number]>>();
    const pOwner: string[] = [];
    const pLen: number[] = [];
    let pTotal = 0;

    let totalLen = 0;
    for (const row of rows) {
      const tf = new Map<string, number>();
      for (const t of tokenizeQuery(row.title ?? '')) {
        tf.set(t, (tf.get(t) ?? 0) + BM25_TITLE_WEIGHT);
      }
      for (const t of tokenizeQuery(row.content ?? '')) {
        tf.set(t, (tf.get(t) ?? 0) + 1);
      }
      let len = 0;
      for (const v of tf.values()) len += v;
      const safeLen = len || 1;
      docLen.set(row.id, safeLen);
      totalLen += safeLen;

      /* ── 段级：把这条记忆的正文切成重叠窗口，各自入索引 ── */
      const body = row.content ?? '';
      for (let off = 0; off < body.length; off += PASSAGE_W - PASSAGE_OV) {
        const piece = body.slice(off, off + PASSAGE_W);
        if (piece.length < 40) break;
        const ptoks = tokenizeQuery(piece);
        const pIdx = pOwner.length;
        pOwner.push(row.id);
        pLen.push(ptoks.length || 1);
        pTotal += ptoks.length || 1;
        const ptf = new Map<string, number>();
        for (const t of ptoks) ptf.set(t, (ptf.get(t) ?? 0) + 1);
        for (const [t, f] of ptf) {
          let pl = pPostings.get(t);
          if (!pl) { pl = []; pPostings.set(t, pl); }
          pl.push([pIdx, f]);
        }
      }

      for (const [token, freq] of tf) {
        let posting = postings.get(token);
        if (!posting) {
          posting = new Map<string, number>();
          postings.set(token, posting);
        }
        posting.set(row.id, freq);
      }
    }

    const docCount = rows.length;
    this.lexical = {
      postings,
      passage: {
        postings: pPostings,
        owner: pOwner,
        len: pLen,
        avgLen: pOwner.length ? pTotal / pOwner.length : 1,
      },
      docLen,
      avgDocLen: docCount ? totalLen / docCount : 1,
      docCount,
    };
    return this.lexical;
  }

  /**
   * Classic BM25 ranking over memory title + content.
   *
   * This is the "traditional RAG" half of hybrid retrieval: real IDF weighting
   * instead of substring containment, so a rare exact term is not drowned out
   * by common words. It returns ranked ENTRY POINTS; the structural pulse still
   * decides what else gets pulled in via the group graph.
   */
  bm25Search(query: string, opts?: { limit?: number; terms?: WeightedQueryTerm[]; passage?: boolean }): LexicalHit[] {
    const limit = Math.max(1, opts?.limit ?? 20);
    /*
     * `terms` lets the engine pass the query already understood (function words dropped, concept
     * words added at a lower weight). Without it this is the plain BM25 it always was — which is
     * what `evals/retrieval` uses as its honest baseline, so the default must not change.
     */
    const weights = new Map<string, number>();
    if (opts?.terms?.length) {
      for (const t of opts.terms) if (t.weight > 0) weights.set(t.token, Math.max(weights.get(t.token) ?? 0, t.weight));
    } else {
      for (const t of tokenizeQuery(query)) weights.set(t, 1);
    }
    const tokens = [...weights.keys()];
    if (!tokens.length) return [];

    const idx = this.getLexicalIndex();
    if (!idx.docCount) return [];

    const scores = new Map<string, number>();
    for (const token of tokens) {
      const posting = idx.postings.get(token);
      if (!posting) continue;
      const df = posting.size;
      // BM25 idf with the +1 guard so a term in every doc still contributes a little.
      const idf = Math.log(1 + (idx.docCount - df + 0.5) / (df + 0.5));
      for (const [memId, tf] of posting) {
        const dl = idx.docLen.get(memId) ?? 1;
        const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / idx.avgDocLen));
        const termScore = (weights.get(token) ?? 1) * idf * ((tf * (BM25_K1 + 1)) / (denom || 1));
        scores.set(memId, (scores.get(memId) ?? 0) + termScore);
      }
    }

    /*
     * 段级：同一个查询在**段**上打分，再按文档取 max。
     * 为什么这样能救回"埋在长文档里的短语"：整块打分时 BM25 的 dl/avgDocLen 会惩罚长文档，
     * 3000 字块里 4–8 字短语的贡献被压到接近 0；段让短语与它所在的 240 字段同尺度竞争。
     */
    let passageScore: Map<string, number> | null = null;
    if (opts?.passage && idx.passage) {
      const pi = idx.passage;
      passageScore = new Map<string, number>();
      for (const token of tokens) {
        const posting = pi.postings.get(token);
        if (!posting) continue;
        const df = posting.length;
        const idf = Math.log(1 + (pi.owner.length - df + 0.5) / (df + 0.5));
        for (const [pIdx, tf] of posting) {
          const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (pi.len[pIdx] / pi.avgLen));
          const sc = (weights.get(token) ?? 1) * idf * ((tf * (BM25_K1 + 1)) / (denom || 1));
          const memId = pi.owner[pIdx];
          const prev = passageScore.get(memId) ?? 0;
          if (sc > prev) passageScore.set(memId, sc); /* max-pooling */
        }
      }
    }
    const hits: LexicalHit[] = [];

    // Rank FIRST, then batch-load only the winners.
    // The previous version called getMemory() once per scoring hit, which is an
    // N+1 — a query matching every row issued one SELECT per row and accounted
    // for essentially 100% of query time.
    const source = passageScore && passageScore.size ? passageScore : scores;
    const ranked = [...source.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit);
    if (!ranked.length) return [];

    const ids = ranked.map(([id]) => id);
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.stmt(`SELECT * FROM memories WHERE id IN (${placeholders})`).all(...ids) as MemoryRow[];
    const byId = new Map<string, MemoryNode>();
    for (const row of rows) {
      const mem = this.cacheMemory(rowToMemory(row));
      byId.set(mem.id, mem);
    }

    for (const [id, score] of ranked) {
      const mem = byId.get(id);
      if (mem) hits.push({ mem, score });
    }
    hits.sort((a, b) => b.score - a.score || a.mem.createdAt - b.mem.createdAt);
    return hits;
  }

  /**
   * BM25 idf of one token over the current index. A token no document contains gets the idf it
   * would have with a document frequency of zero — the rarest possible — because "nothing here uses
   * this word" is exactly what makes a query weakly matched.
   */
  termIdf(token: string): number {
    const idx = this.getLexicalIndex();
    const df = idx.postings.get(token)?.size ?? 0;
    return Math.log(1 + (idx.docCount - df + 0.5) / (df + 0.5));
  }

  // ─── Edge CRUD ───

  getEdge(id: string): Edge | undefined {
    const row = this.stmt('SELECT * FROM edges WHERE id = ?').get(id) as EdgeRow | undefined;
    return row ? rowToEdge(row) : undefined;
  }

  getEdgesForNode(nodeId: string): Edge[] {
    const rows = this.stmt(
      'SELECT * FROM edges WHERE source_id = ? OR target_id = ?'
    ).all(nodeId, nodeId) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  createEdge(input: CreateEdgeInput): Edge {
    const now = Date.now();
    const id = randomUUID();

    this.db.prepare(`
      INSERT INTO edges (id, kind, source_id, target_id, weight, direction, evidence, falsifiers, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      input.kind,
      input.sourceId,
      input.targetId,
      input.weight ?? 1.0,
      input.direction ?? 'bidirectional',
      input.evidence ?? null,
      input.falsifiers ? JSON.stringify(input.falsifiers) : null,
      now,
    );

    return this.getEdge(id)!;
  }

  deleteEdge(id: string): void {
    this.db.prepare('DELETE FROM edges WHERE id = ?').run(id);
  }

  // ─── Access tracking ───

  boostAccess(memoryId: string): void {
    const now = Date.now();
    this.stmt(`
      UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?
    `).run(now, memoryId);
    // access_count changed, so the cached copy is stale.
    this.invalidateMemory(memoryId);
  }

  getDormantMemories(thresholdDays: number): MemoryNode[] {
    const cutoff = Date.now() - thresholdDays * 24 * 60 * 60 * 1000;
    const rows = this.db.prepare(
      'SELECT * FROM memories WHERE last_accessed_at < ? AND is_dormant = 0'
    ).all(cutoff) as MemoryRow[];
    return rows.map(rowToMemory);
  }

  // ─── Transaction helper ───

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /**
   * Release the connection.
   *
   * A later use reopens it (see `db`), so this means "let go of the file for now" rather than
   * "never use this store again" — which is exactly what callers need: Windows refuses to delete
   * or copy a directory that holds a live sqlite handle, and the handle has to come back the
   * moment its session needs it again.
   */
  /** 这个库实际落在哪个文件上（回滚要按它做"关→覆盖→重挂"）。 */
  get path(): string {
    return this.dbPath;
  }

  /**
   * 整库快照：SQLite 的**在线备份** API —— 库正被本进程打开时也能拿到一致副本
   * （直接拷文件在 WAL 下可能拿到半套内容）。返回目标路径。
   */
  snapshotTo(destPath: string): Promise<string> {
    return this.db.backup(destPath).then(() => destPath);
  }

  close(): void {
    this.conn.close();
  }
}
