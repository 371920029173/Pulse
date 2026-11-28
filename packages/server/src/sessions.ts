import {
  appendFileSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createLogger, type LLMMessage } from '@she/shared';
import { loadStateFile, saveStateFile } from './state-file.js';

const log = createLogger('sessions');

export interface ChatSession {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  messages: LLMMessage[];
  /**
   * Where a migrated conversation came from.
   *
   * Kept so the origin is answerable later: after importing a few hundred conversations from
   * another tool, "which file was this?" is the first question a user asks, and the answer cannot
   * be recovered from the transcript itself.
   */
  imported_from?: {
    source: string;
    /** Absolute path of the ORIGINAL record on disk, before any copying. */
    originPath: string;
    /** Workspace-relative copy of the record, when one was kept. */
    copiedTo?: string;
    importedAt: string;
    /** Turns dropped by the import cap, so a short transcript is not mistaken for a whole one. */
    truncated?: number;
  };
  /**
   * Closed sessions are hidden from the working list but kept in history.
   * Distinct from deletion: closing is reversible, deleting is not.
   */
  closed?: boolean;
  closed_at?: string;
  /**
   * Directory this conversation works in.
   *
   * Absent on older sessions: those keep following the process workspace, which
   * is what they always did. New sessions stamp the directory so a later
   * workspace switch does not drag them onto another project.
   */
  directory?: string;
  /** Set when this conversation was started by another one. */
  parent_id?: string;
  /**
   * This session runs on its own; it is not the conversation the user is watching.
   *
   * Two things set it: a child handed off to keep running after the parent stopped waiting, and
   * a session the agent created for itself (a scheduled run). The distinction that matters to
   * the rest of the code is ownership — a background session must never become the active one,
   * and the startup pick treats it as second choice.
   */
  background?: boolean;
}

/** One conversation to insert via `importMany`. */
export interface ImportedConversation {
  title: string;
  messages: LLMMessage[];
  createdAt?: string;
  updatedAt?: string;
  importedFrom?: ChatSession['imported_from'];
}

export interface SessionStoreFile {
  schema_version: string;
  active_id: string | null;
  sessions: ChatSession[];
}

/**
 * Current on-disk format for the session list.
 *
 * 0.3 split the transcript out of the index (see `SESSIONS_DIR`): a 0.2 file still carries
 * `messages` inside each session and is split on load.
 */
const SCHEMA = 'she-sessions/0.3';

/**
 * Where each conversation's transcript lives: `.she/sessions/<id>/messages.jsonl`, one `LLMMessage`
 * per line.
 *
 * The index used to carry every conversation's `messages`, so ONE save rewrote all of them — and a
 * save happens on every turn tick, on activate, on create, on a title change. Measured 2026-11-22 on
 * a real app home: `.she/sessions.json` = 101 MB, and one `JSON.stringify` + `writeFileSync` = 571 ms
 * during which Node's single thread was fully blocked, so SSE could not flush and the UI sat on the
 * last tool call. (`saveStateFile` then fsyncs and renames, so the true cost was higher still.)
 *
 * Splitting gives the two properties that fix it:
 *   - the index is metadata only (tens of bytes per session), so its 15 write sites stay cheap;
 *   - a new turn APPENDS one line to one conversation's file instead of rewriting 101 MB.
 *
 * `ChatSession.messages` in memory is unchanged, which is why every caller still reads
 * `session.messages` without knowing any of this.
 */
const SESSIONS_DIR = 'sessions';
const MESSAGES_FILE = 'messages.jsonl';

/**
 * Content fingerprint of one message — the answer to "is the new transcript the old one with more
 * on the end?".
 *
 * A digest rather than a kept copy of the text: comparing by holding a second copy of every message
 * would double the memory a long conversation occupies (the 101 MB store would become 101 MB of
 * heap). Forty hex characters per message cost nothing and are compared exactly.
 *
 * The work is bounded by ONE session's transcript, not the whole store — which is the difference
 * that matters: the old code paid for every conversation, on every tick.
 */
function fingerprint(message: LLMMessage): string {
  return createHash('sha1').update(JSON.stringify(message)).digest('hex');
}

/**
 * The directory name for a session id.
 *
 * Ids are not all ours: `ensure()` accepts an id straight from a client, and `../x` would escape
 * `.she/sessions` while a Windows-illegal character would make the write throw. Ids that need no
 * change are used verbatim, so the layout stays readable and greppable; anything else gets a hash
 * suffix, so two different ids can never fold onto one directory.
 */
function sessionDirName(id: string): string {
  const safe = id.replace(/[^A-Za-z0-9._-]/g, '_');
  if (safe === id && safe !== '.' && safe !== '..') return safe;
  return `${safe.slice(0, 40)}-${createHash('sha1').update(id).digest('hex').slice(0, 8)}`;
}

/**
 * Validate and repair a loaded session file.
 *
 * Throws when the value cannot be a session file at all, which makes the caller
 * quarantine it instead of silently starting empty. Per-session damage is
 * repaired rather than fatal: one malformed entry should not cost the user the
 * other ninety.
 */
function normalizeSessionFile(raw: SessionStoreFile): SessionStoreFile {
  if (!raw || typeof raw !== 'object') throw new Error('不是对象');
  if (!Array.isArray(raw.sessions)) throw new Error('sessions 不是数组');

  const sessions: ChatSession[] = [];
  for (const entry of raw.sessions) {
    if (!entry || typeof entry !== 'object') continue;
    const s = entry as Partial<ChatSession>;
    if (typeof s.id !== 'string' || !s.id) continue;
    sessions.push({
      ...(entry as ChatSession),
      // These three are read unconditionally elsewhere, so they must exist.
      title: typeof s.title === 'string' ? s.title : 'New chat',
      /*
       * `messages` survives on the TYPE because callers read it everywhere, but on disk it is
       * optional now: a 0.3 index has none, and `load()` fills each session from its jsonl. Keeping
       * the default here is what makes a 0.2 file (transcripts inline) parse into the same shape.
       */
      messages: Array.isArray(s.messages) ? s.messages : [],
      updated_at: typeof s.updated_at === 'string' ? s.updated_at : new Date().toISOString(),
    });
  }

  const activeId = typeof raw.active_id === 'string' && sessions.some((s) => s.id === raw.active_id)
    ? raw.active_id
    : null;

  return { schema_version: SCHEMA, active_id: activeId, sessions };
}

function nowIso(): string {
  return new Date().toISOString();
}

/**
 * Refuse to write session state the loader would not read back intact.
 *
 * `normalizeSessionFile` is deliberately forgiving, because it also reads files
 * this build did not write. That forgiveness is silent, and on the write side
 * silence means loss: it DROPS a record whose `id` is not a non-empty string,
 * and it replaces a non-array `messages` with `[]`. Either one, written to disk,
 * looks like a perfectly healthy file — and the conversation is simply gone at
 * the next start, with no quarantine notice, because nothing ever looked
 * malformed.
 *
 * So the checks below are exactly the loader's silent repairs, turned into
 * refusals. Throwing here leaves the previous file untouched, which is the
 * recoverable outcome.
 *
 * Exported so the rule can be tested on its own, without a store or a disk.
 */
export function assertWritableSessions(data: SessionStoreFile): void {
  if (!data || typeof data !== 'object') throw new Error('会话状态不是对象，拒绝写入');
  if (!Array.isArray(data.sessions)) throw new Error('会话列表不是数组，拒绝写入');

  const ids = new Set<string>();
  for (const [i, s] of data.sessions.entries()) {
    if (!s || typeof s !== 'object') {
      throw new Error(`第 ${i} 条会话不是对象，写下去下次加载会被丢掉，拒绝写入`);
    }
    if (typeof s.id !== 'string' || !s.id) {
      throw new Error(`第 ${i} 条会话没有 id，写下去下次加载会被丢掉，拒绝写入`);
    }
    if (ids.has(s.id)) {
      // Two records with one id: one of them is unreachable, and which one wins
      // depends on load order.
      throw new Error(`会话 id 重复: ${s.id}，拒绝写入`);
    }
    ids.add(s.id);
    /*
     * The index no longer carries transcripts, so a MISSING `messages` is the normal (0.3) shape and
     * must not be refused. A PRESENT-but-not-array one still is: the loader repairs that to `[]`,
     * and a repair on the write side is silent loss.
     */
    if ('messages' in s && !Array.isArray((s as ChatSession).messages)) {
      throw new Error(`会话 ${s.id} 的 messages 不是数组，写下去整段对话会变成空，拒绝写入`);
    }
    if (typeof s.title !== 'string') {
      throw new Error(`会话 ${s.id} 的 title 不是字符串，写下去会被改名，拒绝写入`);
    }
    if (typeof s.updated_at !== 'string') {
      throw new Error(`会话 ${s.id} 的 updated_at 不是字符串，写下去会被改成"现在"，拒绝写入`);
    }
  }
  if (data.active_id !== null && !ids.has(data.active_id)) {
    throw new Error(`active_id 指向不存在的会话: ${data.active_id}，拒绝写入`);
  }
}

/**
 * The title a session carries before anything has named it.
 *
 * It is a sentinel, not a default: `update` uses it to tell "nobody has named this yet" (derive
 * one from the first message) from "this session has a name" (leave it alone).
 */
const UNTITLED = 'New chat';

function defaultTitle(messages: LLMMessage[]): string {
  const firstUser = messages.find((m) => m.role === 'user' && typeof m.content === 'string');
  if (firstUser && typeof firstUser.content === 'string') {
    const t = firstUser.content.trim().replace(/\s+/g, ' ');
    return t.length > 42 ? t.slice(0, 42) + '…' : t || 'New chat';
  }
  return 'New chat';
}

/**
 * Which session the user should land in on boot.
 *
 * Pure, and exported, so the RULE can be tested without starting a server. It used to be
 * inline in the server entry, which is why a real defect in it was only ever visible as an
 * intermittent end-to-end failure: `node:test` cannot reach a module-private function, so the
 * interesting part had no direct test at all.
 *
 * The rule, in order:
 *   1. The stored active session, if it has messages — the user's own last conversation.
 *   2. Otherwise the most recently updated session that has messages, so an empty "New chat"
 *      created afterwards (by a stray tab, a test, or an abandoned click) cannot make a healthy
 *      history look deleted. This is the original reason this function exists.
 *   3. Preferring a session the user owns over one the agent created for itself. A scheduled
 *      run writes its transcript into its own session, and being the most recent it would
 *      otherwise win the boot — replacing the user's chat with a job log. Background sessions
 *      are second, not excluded: opening a job log still beats opening nothing.
 *   4. Failing all of that, whatever was stored (possibly nothing, for the caller to replace).
 */
export function chooseStartupSession(
  active: ChatSession | null,
  all: ChatSession[],
): ChatSession | null {
  if (active && (active.messages?.length ?? 0) > 0) return active;

  const withMessages = all
    .filter((s) => (s.messages?.length ?? 0) > 0)
    .sort((a, b) => (b.updated_at || '').localeCompare(a.updated_at || ''));

  const own = withMessages.filter((s) => !s.background);
  return own[0] ?? withMessages[0] ?? active ?? null;
}

export class SessionStore {
  private path: string;
  /** `<root>/.she` — holds the index and the per-session transcript directories. */
  private stateDir: string;
  /** Project directory this file belongs to (`<root>/.she/sessions.json`). */
  readonly rootDir: string;
  private data: SessionStoreFile;
  /** Set when the previous file could not be used and was moved aside. */
  private recovery: { backup: string; reason: string } | null = null;
  /** Set when the previous file was upgraded in place. */
  private migratedFrom: string | null = null;
  /**
   * What each session's jsonl is known to hold: its line count, and one fingerprint per line.
   *
   * This is the precondition that makes an append safe — "this file holds exactly these N lines"
   * — so line N+1 can be added without reading the file back. `count: -1` means "not in sync"
   * (a torn last line, an unreadable file, a session adopted from elsewhere): the next write
   * rewrites that one file instead of appending onto a guess.
   */
  private written = new Map<string, { count: number; fp: string[] }>();
  /**
   * 本 store 发出去的最后一个时间戳（毫秒）。见 `stamp()`。
   *
   * 懒加载：第一次用到时才去已加载的数据里取最大值，所以不用去动 `load()`。
   */
  private lastStamp = 0;

  /**
   * 单调递增的"现在时刻"，用于 `created_at` / `updated_at`。
   *
   * 为什么不能直接用 `new Date().toISOString()`：它的粒度是毫秒，而"两条会话在同一毫秒里各自被碰到
   * 一次"在真实使用里是常态 —— 一次激活会先 `persistHistory()`（碰到正在看的那条）再 `setActive()`
   * （碰到被点开的那条），两次调用通常落在同一毫秒。于是两边的 `updated_at` 完全相等，"谁更近"这个
   * 问题就没有答案了。
   *
   * 后果不是理论上的：会话栈拿 `created_at` 当平手时的次序，而 store 是靠位置（`hoist`）表达的。
   * 平手时两者会给出**不同**的顺序 —— 实测 4 次跑出 3 次红：`store: 甲,丙,乙` 而 `rail: 丙,甲,乙`。
   * 界面上就是"我点了那条，它没跳到最上面"。
   *
   * 所以时间戳必须是严格递增的：撞上同一毫秒（或时钟被往回调）就往后借 1 毫秒。差额小于一毫秒，
   * 对任何展示都没有影响，但它让"最后一次被碰到"永远有唯一答案。
   */
  private stamp(): string {
    if (this.lastStamp === 0) {
      // 接着磁盘上的最大值走，免得重启后新会话排到老会话前面去（时间戳被往回调时）。
      for (const s of this.data.sessions) {
        const t = Date.parse(s.updated_at || '') || 0;
        if (t > this.lastStamp) this.lastStamp = t;
      }
    }
    const t = Date.now();
    const next = t > this.lastStamp ? t : this.lastStamp + 1;
    this.lastStamp = next;
    return new Date(next).toISOString();
  }

  constructor(baseDir: string) {
    const dir = join(baseDir, '.she');
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    this.rootDir = baseDir;
    this.stateDir = dir;
    this.path = join(dir, 'sessions.json');
    this.data = { schema_version: SCHEMA, active_id: null, sessions: [] };
    this.load();
  }

  /**
   * Load the session file.
   *
   * The previous implementation replaced the in-memory state with an empty list
   * on ANY parse failure and then saved it, so a truncated or hand-edited file
   * destroyed every conversation the user had. Failures now quarantine the file
   * and the data stays recoverable on disk — see `state-file.ts`.
   */
  private load(): void {
    const outcome = loadStateFile<SessionStoreFile>({
      path: this.path,
      version: SCHEMA,
      empty: () => ({ schema_version: SCHEMA, active_id: null, sessions: [] }),
      parse: (raw) => normalizeSessionFile(raw as SessionStoreFile),
      migrations: {
        // 0.2 and 0.1 stored the same shape (messages inline); the version bump exists so the
        // format can move without stranding anyone who already has a file. Pulling the transcripts
        // out is a separate, idempotent step — see `splitInlineMessages`.
        'she-sessions/0.2': (raw) => ({ ...raw, schema_version: SCHEMA }),
        'she-sessions/0.1': (raw) => ({ ...raw, schema_version: SCHEMA }),
        // A file with no version at all is treated as 0.1, which is what every
        // build before this one wrote.
        '*': (raw) => ({ ...raw, schema_version: SCHEMA }),
      },
    });

    this.data = outcome.data;
    /*
     * BEFORE any save below. Every save writes the thin index, and the thin index has no
     * `messages` in it — so if a 0.2 file's transcripts are still only in memory at that point,
     * the first save is the moment the user's history is gone. This is also why the split makes a
     * copy of the old file instead of renaming it away.
     */
    this.splitInlineMessages();
    /*
     * **不要**在这里把转写全读回来。
     *
     * 2026-11-22 的 OOM 就是这么来的：拆分存储之后仍然在 load() 里 loadMessages()，45 个会话
     * 105 MB 转写全反序列化进堆，Electron 直接 `Reached heap limit`，界面变成空壳、刷新再撞一次。
     * 改成惰性：谁读 `session.messages` 才读那一条（读一次记住）。调用方一行没改。
     */
    this.attachLazyMessages();

    if (outcome.recovered) {
      this.recovery = outcome.recovered;
      /*
       * This MUST be reported. A silent quarantine is indistinguishable from the
       * user's history having been deleted — the exact complaint that started
       * this work. Saying where the file went turns an apparent data loss into a
       * recoverable situation.
       */
      log.error(
        `会话文件无法读取，已保留为备份而不是丢弃。原因: ${outcome.recovered.reason}；`
        + `备份: ${outcome.recovered.backup}`,
      );
      // Do not write over the quarantined file's former location until the caller
      // has had a chance to see the notice; the file is safe either way.
      this.save();
    }
    if (outcome.migratedFrom) {
      this.migratedFrom = outcome.migratedFrom;
      log.info(`会话文件已从版本 ${outcome.migratedFrom} 升级到 ${SCHEMA}`);
      this.save();
    }
    if (!existsSync(this.path)) this.save();
    this.pinMissingDirectories();
  }

  /** Where one session's transcript lives. */
  private messagesPath(id: string): string {
    /*
     * 同级文件，不是 `sessions/<id>/messages.jsonl`：`sessions/<id>/` 是**会话状态目录**
     * （compaction.json、runs/…），`check:session` 钉着"adopt 把会话搬到新项目时状态目录默认不动"。
     * 转写是**记录**（与 sessions.json 同类），放进状态目录会让 adopt 必然在那里建出目录，
     * 与那条不变量冲突。放成同级之后：记录跟着会话走，状态目录照旧留在原项目。
     */
    return join(this.stateDir, SESSIONS_DIR, `${sessionDirName(id)}.jsonl`);
  }

  /**
   * Move transcripts out of the index, once.
   *
   * A file written by an older build has every conversation's `messages` inline. Those must reach
   * their own jsonl files before this build writes the thin index (every `save()` drops
   * `messages`), or the first save silently deletes the history.
   *
   * Idempotent by construction: the second run finds no inline messages at all and returns without
   * touching a file — no second backup, no rewritten jsonl. That is also why the backup is a COPY:
   * if the process dies between the copy and the thin write, the next start sees the old file
   * again, backs it up again, and rewrites the same content into the same jsonl.
   */
  private splitInlineMessages(): void {
    const inline = this.data.sessions.filter((s) => (s.messages?.length ?? 0) > 0);
    if (inline.length === 0) return;

    const backup = this.backupBeforeSplit();
    for (const s of this.data.sessions) {
      // A session with no messages gets no file: an empty transcript needs no storage, and one
      // directory per abandoned "New chat" is noise nobody asked for.
      if (s.messages.length > 0) this.writeMessages(s.id, s.messages);
    }
    log.info(
      `会话文件里内嵌了 ${inline.length} 段对话，已拆到 .she/${SESSIONS_DIR}/<id>/${MESSAGES_FILE}；`
      + `原文件备份: ${backup ?? '(原文件不存在)'}`,
    );
    // Publishes the thin index. Safe now: the transcripts are already on disk.
    this.save();
  }

  /**
   * Copy the index aside before the split rewrites it.
   *
   * A copy, not a rename and not a delete: until the thin index is published this file is the only
   * place the full transcripts exist, so it must stay readable at its old path the whole time. The
   * name is made unique for the same reason `quarantine()` does it — two splits in one millisecond
   * must not land on top of each other and destroy the copy that is the point.
   */
  private backupBeforeSplit(): string | null {
    if (!existsSync(this.path)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let backup = `${this.path}.pre-split-${stamp}`;
    for (let n = 1; existsSync(backup); n++) backup = `${this.path}.pre-split-${stamp}-${n}`;
    copyFileSync(this.path, backup);
    return backup;
  }

  /** Read every session's transcript back into memory and into `written`. */
  /**
   * 给每个会话装一个惰性的 `messages` 访问器。
   *
   * 为什么用访问器而不是"打开时再改字段"：调用方到处直接读 `session.messages`（选中会话、恢复
   * agent、导出转写），改调用方是几十处；装一个访问器只有一处，而且语义完全一样（读到的是完整数组）。
   *
   * `written` 的记账也在这里补：只有真的读过那一条才知道"磁盘上现在是第几条、指纹对不对"，
   * 没读过时按 count: -1 处理（= 不确定），于是下一次 update 会走整份重写而不是盲追加。
   */
  private attachLazyMessages(): void {
    for (const s of this.data.sessions) {
      const id = s.id;
      let cached: LLMMessage[] | null = null;
      Object.defineProperty(s, 'messages', {
        configurable: true,
        /*
         * **enumerable: false 是安全边界，不是疏忽。**
         *
         * 曾经为了修"详情接口没有 messages"把它设成 true，结果：**任何**对这个会话对象的
         * JSON.stringify（包括列表接口）都会触发访问器，把每条会话的整份转写读进堆 ——
         * 45 个会话 95.8 MB 转写，2026-11-22 14:33 实测撞死：堆 4039 / 上限 4148 MB。
         *
         * 现在改成"惰性 + 不可枚举"：序列化永不触发它；需要 messages 的地方**显式**读
         * （`/api/sessions/:id` 两条分支都显式给 messages）。
         */
        enumerable: false,
        get: () => {
          if (cached) return cached;
          const { messages, count } = this.readMessages(id);
          cached = messages;
          this.written.set(id, { count, fp: count < 0 ? [] : messages.map(fingerprint) });
          return cached;
        },
        set: (next: LLMMessage[]) => {
          cached = next ?? [];
          /* 写侧记账由 commitMessages 负责；这里只保证读回来的是刚写进去的那一份。 */
        },
      });
      this.written.set(id, { count: -1, fp: [] });
    }
  }

  /** 全量读（导出、迁移、测试用）。**不在 load() 里调用** —— 那是 OOM 的来源。 */
  private loadMessages(): void {
    for (const s of this.data.sessions) {
      const { messages, count } = this.readMessages(s.id);
      s.messages = messages;
      this.written.set(s.id, {
        count,
        fp: count < 0 ? [] : messages.map(fingerprint),
      });
    }
  }

  /**
   * Read one transcript.
   *
   * `count: -1` means "the file is not exactly what we can see" — a torn tail left by an
   * interrupted append, or a file we could not open. The messages that CAN be read are kept (losing
   * a whole conversation to a truncated last line is the failure this project already paid for
   * once), and the next write rewrites that session's file instead of appending onto a half line.
   */
  private readMessages(id: string): { messages: LLMMessage[]; count: number } {
    const file = this.messagesPath(id);
    if (!existsSync(file)) return { messages: [], count: 0 };

    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch (err) {
      log.warn(`读取会话 ${id} 的消息失败，将按不同步处理: ${(err as Error).message}`);
      return { messages: [], count: -1 };
    }

    const messages: LLMMessage[] = [];
    let torn = false;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        messages.push(JSON.parse(line) as LLMMessage);
      } catch {
        torn = true;
      }
    }
    if (torn) {
      log.warn(`会话 ${id} 的消息文件末尾不完整（追加被中断），已保留能读的部分`);
    }
    return { messages, count: torn ? -1 : messages.length };
  }

  /**
   * Replace one session's transcript as a whole — temp file, fsync, rename.
   *
   * Same rule as `state-file.ts`: the published name must never point at a half-written file. A
   * crash in the middle leaves the previous transcript still readable and a `.tmp` beside it, which
   * the next write overwrites rather than mistaking for state.
   *
   * The fsync is what makes the rename mean "this content is durable" instead of "this name
   * exists" — the distinction a power cut in 2026-10-11 turned into a 21 MB file of NULs.
   */
  private writeMessages(id: string, messages: LLMMessage[]): void {
    const file = this.messagesPath(id);
    const text = messages.map((m) => JSON.stringify(m) + '\n').join('');
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, text, 'utf8');
      const fd = openSync(tmp, 'r+');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Nothing further to do; the previous transcript is still in place.
      }
      throw err;
    }
    this.written.set(id, { count: messages.length, fp: messages.map(fingerprint) });
  }

  /**
   * Add lines to the end of one session's transcript.
   *
   * This IS the fix: a turn adds one or two messages, so the cost is proportional to what changed
   * instead of to the transcript. The previous code rewrote the whole store here — 571 ms of a
   * blocked event loop for one tool result, which is what the user saw as the UI hanging on the
   * last tool call.
   *
   * `JSON.stringify` never emits a raw newline (they are escaped), so one message is always exactly
   * one line — which is what makes the file line-addressable at all.
   */
  private appendMessages(id: string, tail: LLMMessage[]): void {
    const file = this.messagesPath(id);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, tail.map((m) => JSON.stringify(m) + '\n').join(''), 'utf8');
    const state = this.written.get(id) ?? { count: 0, fp: [] };
    for (const m of tail) state.fp.push(fingerprint(m));
    state.count = state.fp.length;
    this.written.set(id, state);
  }

  /**
   * Put `next` on disk for one session, choosing append over rewrite.
   *
   * Append is allowed only when the file provably holds a PREFIX of `next`: the same number of lines
   * we last wrote, each fingerprint-identical to the one we have for it. Anything else — a rewind,
   * an edited message, a file we could not fully read — rewrites that ONE session's jsonl (tens of
   * KB to a few MB), never the index.
   */
  private commitMessages(id: string, next: LLMMessage[]): void {
    const state = this.written.get(id);
    if (!state || state.count < 0 || next.length < state.count) {
      this.writeMessages(id, next);
      return;
    }
    for (let i = 0; i < state.count; i++) {
      if (fingerprint(next[i]) !== state.fp[i]) {
        this.writeMessages(id, next);
        return;
      }
    }
    // Same transcript again (a turn tick with nothing new): writing anything would be pure cost.
    if (next.length === state.count) return;
    this.appendMessages(id, next.slice(state.count));
  }

  /** Older chats had no directory and followed whichever project was open. */
  private pinMissingDirectories(): void {
    let changed = false;
    for (const s of this.data.sessions) {
      if (!s.directory) {
        s.directory = this.rootDir;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  /** The recovery notice from load, if the last file was unusable. */
  get recoveryNotice(): { backup: string; reason: string } | null {
    return this.recovery;
  }

  /** The schema version the last file was upgraded from, if any. */
  get migratedNotice(): string | null {
    return this.migratedFrom;
  }

  /**
   * Persist the INDEX.
   *
   * Metadata only — transcripts live in their own jsonl files (see `SESSIONS_DIR`). This is the
   * other half of the fix: fifteen call sites rewrite this file on ordinary actions (create,
   * activate, close, retitle, mark background), and every one of them used to rewrite every
   * conversation with it. A 101 MB file becomes a few tens of KB.
   *
   * Validated before the file is touched: the alternative — writing state the loader would then
   * repair — is how a healthy-looking `sessions.json` ends up holding fewer conversations than the
   * user had. See `assertWritableSessions`.
   */
  private save(): void {
    saveStateFile(this.path, this.indexSnapshot(), { validate: assertWritableSessions });
  }

  /** This store's metadata as it goes on disk: every session without its `messages`. */
  private indexSnapshot(): SessionStoreFile {
    return {
      schema_version: SCHEMA,
      active_id: this.data.active_id,
      sessions: this.data.sessions.map((s) => {
        /*
         * `messages` is dropped here and nowhere else — this projection is the split.
         *
         * **逐键复制并跳过 messages**：不能用 spread（`{ ...s }`），也不能解构 —— 两者都会**读**
         * 这个属性，而它现在是惰性访问器，一读就把整条转写读进内存（那正是 OOM 的来源）。
         */
        const meta: Record<string, unknown> = {};
        for (const k of Object.keys(s as unknown as Record<string, unknown>)) {
          if (k === 'messages') continue;
          meta[k] = (s as unknown as Record<string, unknown>)[k];
        }
        return meta as unknown as ChatSession;
      }),
    };
  }

  /**
   * List sessions.
   * `includeClosed` returns everything still on disk (i.e. not deleted), which
   * is what the history view needs.
   */
  /**
   * 会话列表，**最近用过的在最前面**。
   *
   * 这个顺序不是在这里排出来的，而是被维护出来的：`create` 把新会话放到最前面，`update` 和
   * `setActive`（也就是"被用到"的两条路径）把它移回最前面。
   *
   * 为什么不在读的时候按 `updated_at` 排：`importMany` 有一条刻意的规则 —— 导入的对话**没有来源
   * 时间戳时保持调用方给出来的顺序**（那是用户选择它们的顺序），因为每个条目的"现在"是逐条算的，
   * 按它排等于按亚毫秒的偶然差别重排这一批。读时排序会让那条规则失效（实测：`importMany` 的
   * 顺序测试转红），而且同一份数据在 `/api/sessions` 和会话栈上会出现两种顺序。维护顺序没有
   * 这个问题：它只改变"哪一条被碰到了"，不改变没被碰到的那一批的相对位置。
   */
  list(includeClosed = false): {
    active_id: string | null;
    sessions: Omit<ChatSession, 'messages'>[];
  } {
    const all = this.data.sessions.filter((s) => includeClosed || !s.closed);
    return {
      active_id: this.data.active_id,
      // `imported_from` is carried through so the origin of a migrated conversation survives into
      // the list — it is the answer to "where did this come from", and dropping it here would make
      // the field write-only.
      sessions: all.map(({ id, title, created_at, updated_at, closed, closed_at, imported_from, directory, parent_id, background }) => ({
        id,
        title,
        created_at,
        updated_at,
        closed,
        closed_at,
        imported_from,
        directory,
        parent_id,
        background,
      })),
    };
  }

  /** Sessions that are closed (for the history view). */
  listClosed(): Omit<ChatSession, 'messages'>[] {
    return this.list(true).sessions.filter((s) => s.closed);
  }

  /**
   * Both the open list and the closed list, for the history panel.
   */
  listAll(): Omit<ChatSession, 'messages'>[] {
    return this.list(true).sessions;
  }

  /** Hide a session without losing it. */
  close(id: string): ChatSession | null {
    const s = this.get(id);
    if (!s) return null;
    s.closed = true;
    s.closed_at = nowIso();
    s.updated_at = s.closed_at;
    // Never leave a closed session as the active one.
    if (this.data.active_id === id) {
      this.data.active_id = this.data.sessions.find((x) => !x.closed)?.id ?? null;
    }
    this.save();
    return s;
  }

  /** Bring a closed session back into the working list. */
  reopen(id: string): ChatSession | null {
    const s = this.get(id);
    if (!s) return null;
    delete s.closed;
    delete s.closed_at;
    s.updated_at = nowIso();
    this.data.active_id = s.id;
    this.save();
    return s;
  }

  /**
   * The session with this id, created if it is not there yet — without becoming the active one.
   *
   * Written for a measured data loss. `persistHistory` had no branch for an id it did not
   * recognise, so it fell through to `syncActive` — which writes into whichever conversation is
   * ACTIVE. A caller that addressed a session id the store did not have (a script, a stale page, a
   * typo in `session_id`) therefore OVERWROTE the transcript of the chat the user was reading with
   * its own four messages. Measured twice in one day: `POST /api/chat {"session_id":"sess_harvest_probe"}`
   * replaced a 29-message conversation, and the file went from 786KB to 290KB.
   *
   * The id a client addressed is a session, whether or not anyone created it first: give it a home
   * rather than writing over someone else's. It stays out of `active_id` for the same reason
   * `background` sessions do — a session nobody asked to open must not replace the one on screen.
   */
  ensure(id: string, opts?: { title?: string; directory?: string }): ChatSession {
    const existing = this.get(id);
    if (existing) return existing;
    /*
     * A transcript already on disk for this id (an index that failed to save, a crash between the
     * jsonl write and the index write) is adopted rather than started over: the alternative is a
     * file we know about and would append to on top of content we pretended was not there.
     */
    const onDisk = this.readMessages(id);
    const s: ChatSession = {
      id,
      title: opts?.title?.trim() || UNTITLED,
      created_at: nowIso(),
      updated_at: nowIso(),
      messages: onDisk.messages,
      directory: opts?.directory || this.rootDir,
    };
    this.written.set(id, {
      count: onDisk.count,
      fp: onDisk.count < 0 ? [] : onDisk.messages.map(fingerprint),
    });
    this.data.sessions.unshift(s);
    this.save();
    return s;
  }

  get(id: string): ChatSession | undefined {
    return this.data.sessions.find((s) => s.id === id);
  }

  create(title?: string, opts?: { directory?: string; parentId?: string; background?: boolean }): ChatSession {
    /*
     * 一次取一个时间戳给两个字段用：分开取会让 `created_at` 和 `updated_at` 差 1 毫秒，而
     * "没被碰过"的会话两者本该相等 —— 有代码和测试依赖这个等式。
     */
    const ts = this.stamp();
    const s: ChatSession = {
      id: `sess_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      title: title?.trim() || UNTITLED,
      created_at: ts,
      updated_at: ts,
      messages: [],
      directory: opts?.directory || this.rootDir,
    };
    if (opts?.parentId) s.parent_id = opts.parentId;
    if (opts?.background) s.background = true;
    this.data.sessions.unshift(s);
    // A brand-new id: no transcript file yet, and the first messages arrive by append.
    this.written.set(s.id, { count: 0, fp: [] });
    /*
     * A child must not steal whichever conversation the user is reading — and neither must a
     * session the AGENT created for itself.
     *
     * This used to be guarded only by `parentId`, so a scheduled run (which passes a name and
     * no parent) took over `active_id` every time it fired. The visible effect arrived a boot
     * later: the run leaves messages in its own session, `pickStartupSession` prefers the most
     * recently updated session that has any, and the user's conversation is replaced by a job
     * log. Passing `background: true` says the session is a side effect of other work rather
     * than something to open.
     */
    if (!opts?.parentId && !opts?.background) this.data.active_id = s.id;
    this.save();
    return s;
  }

  /** Sessions started by `parentId`, including ones already sent to the background. */
  childrenOf(parentId: string): ChatSession[] {
    return this.data.sessions.filter((s) => s.parent_id === parentId);
  }

  markBackground(id: string): ChatSession | null {
    const s = this.get(id);
    if (!s) return null;
    s.background = true;
    s.updated_at = nowIso();
    this.save();
    return s;
  }

  /**
   * Remove a session and return it, for a move onto another project.
   * The caller inserts it into the destination store.
   */
  extract(id: string): ChatSession | null {
    const s = this.get(id);
    if (!s) return null;
    const copy: ChatSession = { ...s, messages: [...s.messages] };
    this.remove(id);
    return copy;
  }

  /** Insert a session that already has an id (the other half of `extract`). */
  adopt(session: ChatSession): ChatSession {
    if (this.get(session.id)) throw new Error(`session already exists: ${session.id}`);
    /*
     * Validate BEFORE anything is written. `writeMessages` would otherwise create a directory for a
     * record the index then refuses (a missing id, a duplicate) — a stray transcript directory that
     * the next `ensure()` would happily adopt, i.e. a session nobody can list but that keeps
     * growing.
     */
    assertWritableSessions({
      schema_version: SCHEMA,
      active_id: session.id,
      sessions: [session, ...this.data.sessions],
    });
    this.writeMessages(session.id, session.messages);
    this.data.sessions.unshift(session);
    this.data.active_id = session.id;
    this.save();
    return session;
  }

  /**
   * Insert conversations migrated from another tool.
   *
   * Deliberately NOT a loop over `create()`. That method is for a user starting a chat: it makes
   * the new session ACTIVE and rewrites the whole file. Importing 500 conversations through it
   * would therefore (a) leave the active session pointing at whichever import finished last —
   * hijacking whatever the user was reading, (b) write the index 500 times, and
   * (c) stamp every imported conversation with "now", destroying the original dates that are the
   * only reason the list is usable after a migration.
   *
   * This writes the index once, keeps `active_id` untouched, preserves the original timestamps, and
   * puts the imported conversations at the top in date order so the list reads naturally.
   */
  importMany(items: ImportedConversation[]): ChatSession[] {
    /*
     * 没有来源时间戳的条目共用**同一个**"现在"，而不是各算各的。
     *
     * 逐条 `nowIso()` 会让同一批里的条目相差 0–2 毫秒，于是"这批该是什么顺序"变成了对亚毫秒差
     * 别的赌博：`list()` 维护顺序时它们算平手（保持调用方顺序），而按 `updated_at` 排的地方
     * （会话栈）会按那个偶然差别重排 —— 同一批数据两种顺序。给它们同一个时间戳，两边就同解。
     */
    const batchStamp = this.stamp();
    const created: ChatSession[] = [];
    for (const item of items) {
      const messages = Array.isArray(item.messages) ? item.messages : [];
      const created_at = item.createdAt || batchStamp;
      const s: ChatSession = {
        id: `sess_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        title: item.title?.trim() || defaultTitle(messages),
        created_at,
        updated_at: item.updatedAt || created_at,
        messages,
      };
      if (item.importedFrom) s.imported_from = item.importedFrom;
      created.push(s);
    }

    /*
     * Newest first — but only when the items actually carry dates.
     *
     * With no source timestamps every item defaults to "now", computed per item, so sorting by it
     * reorders the batch according to accidental sub-millisecond differences. The caller's order is
     * the meaningful one in that case (it is the order the user selected them in), and a
     * nondeterministic order is worse than none: it makes a test flaky and makes two identical runs
     * produce different lists.
     *
     * When dates ARE present, sorting is the point — a year of history must not arrive reversed.
     */
    const anyDated = items.some((i) => Boolean(i.updatedAt || i.createdAt));
    if (anyDated) {
      created.sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : 0));
    }
    /*
     * Imported transcripts go to their own files. They arrive in bulk (up to the import cap), so
     * they pay one full write each exactly once instead of living in the index forever and being
     * rewritten by every unrelated save.
     */
    for (const s of created) {
      if (s.messages.length > 0) this.writeMessages(s.id, s.messages);
      else this.written.set(s.id, { count: 0, fp: [] });
    }
    this.data.sessions.unshift(...created);
    this.save();
    return created;
  }

  update(
    id: string,
    patch: { title?: string; messages?: LLMMessage[]; directory?: string },
  ): ChatSession {
    const s = this.get(id);
    if (!s) throw new Error(`session not found: ${id}`);
    if (typeof patch.title === 'string' && patch.title.trim()) s.title = patch.title.trim();
    if (typeof patch.directory === 'string' && patch.directory.trim()) s.directory = patch.directory;
    if (Array.isArray(patch.messages)) {
      s.messages = patch.messages;
      /*
       * The transcript goes to its own file — appended when it is the old transcript plus new
       * turns, rewritten when it is not (a rewind, an edited message). Either way only THAT
       * session's file is touched; the index below carries no messages at all.
       */
      this.commitMessages(id, patch.messages);
      /*
       * Only name an UNNAMED session. Overwriting unconditionally renamed anything a caller had
       * deliberately titled, because this branch runs on every transcript persist — not just once.
       *
       * `persistHistory` writes messages (and nothing else) on every turn tick, on session
       * activate, and when settings change. Re-deriving the title there meant:
       *
       *   - a delegated child lost the name its parent gave it and became the first line of its
       *     handoff brief ("## 交接单 - 交付物：…"), because the brief is the child's first user
       *     message and the child's own titled write happens earlier;
       *   - a rename by the user survived only until the next message in that conversation.
       *
       * Both were invisible in normal use: for an ordinary chat the derived title already equals
       * what was stored, so the corruption only showed on sessions whose title came from somewhere
       * other than their own first message.
       */
      if (!patch.title && s.title === UNTITLED) s.title = defaultTitle(s.messages);
    }
    s.updated_at = this.stamp();
    /*
     * 被碰到就移到最前面 —— "最近用过的在最上面"是这个 store 维护出来的，不是读的时候排出来的。
     *
     * 之前这里只改 `updated_at` 而不动位置：一分钟前刚说过话的会话还待在它当初被创建的地方，
     * 列表看起来是乱的（用户的原话是"chat 的排序不该按活跃排序吗"）。而会话栈是按 `updated_at`
     * 排的，同一批数据两种顺序。
     *
     * 放在 `update` 里是因为它是"这条会话被用到了"的唯一入口：`persistHistory` 每轮都在调它。
     * 逐条重排而不是读时排序，是为了不打断 `importMany` 刻意保留的导入顺序（见 `list`）。
     */
    this.hoist(s.id);
    this.save();
    return s;
  }

  /** 把一条会话移到数组最前面（已经是第一条时什么都不做）。 */
  private hoist(id: string): void {
    const i = this.data.sessions.findIndex((s) => s.id === id);
    if (i <= 0) return;
    const [s] = this.data.sessions.splice(i, 1);
    this.data.sessions.unshift(s);
  }

  remove(id: string): void {
    this.data.sessions = this.data.sessions.filter((s) => s.id !== id);
    if (this.data.active_id === id) {
      this.data.active_id = this.data.sessions[0]?.id ?? null;
    }
    this.written.delete(id);
    /*
     * The transcript goes with the record. Leaving it behind would be worse than clutter: `ensure()`
     * adopts an orphaned transcript, so a deleted conversation could come back the next time a
     * client addressed its id.
     */
    rmSync(this.messagesPath(id), { force: true });
    this.save();
  }

  setActive(id: string | null): ChatSession | null {
    if (id === null) {
      this.data.active_id = null;
      this.save();
      return null;
    }
    const s = this.get(id);
    if (!s) throw new Error(`session not found: ${id}`);
    this.data.active_id = id;
    /*
     * 选中也算"用到过"：用户点开一条会话却不说话，它也该排到最上面去 —— Cursor 就是这样，而
     * 列表的顺序应该反映用户看到的东西的顺序，不是"只有发过消息才算数"。
     *
     * `updated_at` 必须一起抬：顺序有两处读它 —— 这个 store 自己靠 `hoist` 维护位置，会话栈
     * （`/api/conversations`）靠 `updated_at` 排序。只 hoist 不抬时间戳，会话栈就仍把这条留在
     * 原位，同一批数据两种顺序（实测 2026-10-01：激活最早那条后 `/api/sessions` 把它排到第一，
     * 会话栈排第三）。要一致就得两条路都走。
     */
    s.updated_at = this.stamp();
    this.hoist(id);
    this.save();
    return s;
  }

  getActive(): ChatSession | null {
    if (!this.data.active_id) return null;
    return this.get(this.data.active_id) ?? null;
  }
}
