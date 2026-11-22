/**
 * 会话存储的磁盘布局：索引（`sessions.json`）只放元数据，转写（`messages.jsonl`）每会话一份。
 *
 * 为什么要有这一组判据：实测 2026-11-22，一个真实的 app home 里 `.she/sessions.json` = 101 MB，
 * 一次 `JSON.stringify` + `writeFileSync` = 571 ms，期间 Node 的单线程事件循环完全停住，SSE 无法
 * flush —— 界面就停在最后一次工具调用上。根因是 `update(id,{messages})` 每次都 `save()` 整份重写，
 * 而 `persistHistory` 每个回合 tick、每条工具结果都在调它。
 *
 * 所以这里钉的不是"实现细节"，而是修完之后必须成立的三条对外性质：
 *
 *   1. **加一条消息只加一行。** 索引字节数不变，jsonl 只多出那一条消息的字节。
 *   2. **旧文件能被拆开，而且拆得住。** 逐条内容一致、原文件有备份、新索引里没有 messages；
 *      再 load 一次不重复写、不再备份（幂等）。
 *   3. **内存形状不变。** `session.messages` 仍然完整，所以调用方一行都不用改。
 *
 * 另外两条是"不变得更糟"的底线：rewind 会把那一份 jsonl 整份重写（而不是留下混合内容），
 * 删除会话会把它的 jsonl 一起带走（否则 `ensure()` 会把它当成孤儿转写捡回来）。
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { existsSync } from 'node:fs';
import { SessionStore } from '../sessions.js';
import type { ChatSession } from '../sessions.js';
import type { LLMMessage } from '@she/shared';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'she-store-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const msg = (role: LLMMessage['role'], content: string): LLMMessage => ({ role, content });

const indexFile = () => join(dir, '.she', 'sessions.json');
/*
 * 转写是**记录**，放在状态目录同级：.she/sessions/<id>.jsonl。
 * 放进 sessions/<id>/ 会让"搬到新项目"那条逻辑必然在状态目录里建文件，
 * 与 check:session 的"状态目录默认不动"冲突（见 sessions.ts 里 messagesPath 的注释）。
 */
const messagesFile = (id: string) => join(dir, '.she', 'sessions', `${id}.jsonl`);

/** Read a jsonl transcript back as messages. */
const readLines = (id: string): LLMMessage[] =>
  readFileSync(messagesFile(id), 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as LLMMessage);

/** A 0.2-format index, i.e. transcripts still inline. */
function writeLegacyIndex(sessions: Array<Partial<ChatSession> & { id: string }>): string {
  mkdirSync(join(dir, '.she'), { recursive: true });
  const text = JSON.stringify({
    schema_version: 'she-sessions/0.2',
    active_id: sessions[0]?.id ?? null,
    sessions: sessions.map((s) => ({
      title: '旧会话',
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
      messages: [],
      ...s,
    })),
  }, null, 2);
  writeFileSync(indexFile(), text, 'utf8');
  return text;
}

const splitBackups = () =>
  readdirSync(join(dir, '.she')).filter((f) => f.includes('.pre-split-'));

describe('索引与转写分离：追加一条消息不该重写索引', () => {
  /*
   * 这一条是整个改动的验收判据。5000 条消息足够让"整份重写"露出马脚：旧实现里这一步会把整份
   * 索引（含全部转写）写一遍，索引字节数会随消息增长；新实现里索引根本不含 messages，所以
   * 它的字节数必须**一个字节都不变**，而 jsonl 只多出那一条消息。
   */
  it('【关键】5000 条消息的会话追加一条：索引字节数不变，jsonl 只多一行', () => {
    const store = new SessionStore(dir);
    const s = store.create('长会话');
    const messages = Array.from({ length: 5000 }, (_, i) => msg(
      i % 2 === 0 ? 'user' : 'assistant',
      `第 ${i} 条消息 — 用来把转写撑到"整份重写会痛"的规模，内容本身没有语义`,
    ));
    store.update(s.id, { messages });

    const indexBefore = statSync(indexFile()).size;
    const jsonlBefore = statSync(messagesFile(s.id)).size;
    assert.ok(indexBefore > 0 && jsonlBefore > 0, '前提：索引和 jsonl 都已经落盘');

    const added = msg('assistant', '新的一条');
    store.update(s.id, { messages: [...messages, added] });

    // 1. 索引：字节数不变，且里面根本没有 messages。
    assert.equal(statSync(indexFile()).size, indexBefore, '索引被重写成了不同的大小');
    const indexText = readFileSync(indexFile(), 'utf8');
    assert.ok(!indexText.includes('"messages"'), '索引里仍然带着 messages 字段');
    assert.ok(!indexText.includes('新的一条'), '索引里出现了消息内容');

    // 2. jsonl：只多出那一条消息那一行的字节数（末尾换行算在里面）。
    const expected = Buffer.byteLength(JSON.stringify(added) + '\n', 'utf8');
    assert.equal(
      statSync(messagesFile(s.id)).size - jsonlBefore,
      expected,
      'jsonl 的增长量不是"恰好一行"——说明它被整份重写了',
    );

    // 3. 内存里仍然是完整的 5001 条，调用方看到的形状没有变。
    assert.equal(store.get(s.id)?.messages.length, 5001);
    assert.deepEqual(store.get(s.id)?.messages.at(-1), added);
    // 4. 重开后从 jsonl 读回来，内容逐条一致。
    const reopened = new SessionStore(dir);
    assert.deepEqual(reopened.get(s.id)?.messages, [...messages, added]);
  });

  it('同一个转写重复落盘（回合 tick 里没有新内容）不写任何东西', () => {
    const store = new SessionStore(dir);
    const s = store.create('空转');
    const messages = [msg('user', '一'), msg('assistant', '二')];
    store.update(s.id, { messages });
    const before = statSync(messagesFile(s.id)).size;

    store.update(s.id, { messages });
    store.update(s.id, { title: '改个名' });

    assert.equal(statSync(messagesFile(s.id)).size, before, '内容没变却改了文件');
    assert.deepEqual(readLines(s.id), messages);
  });

  it('rewind：消息变短时那一份 jsonl 被整份重写（不是留下混合内容）', () => {
    const store = new SessionStore(dir);
    const s = store.create('要回退的');
    store.update(s.id, { messages: [msg('user', '一'), msg('assistant', '二'), msg('user', '三')] });
    assert.equal(readLines(s.id).length, 3);

    const kept = [msg('user', '一')];
    store.update(s.id, { messages: kept });

    assert.deepEqual(readLines(s.id), kept, 'jsonl 里还留着被回退掉的消息');
    assert.equal(statSync(messagesFile(s.id)).size, Buffer.byteLength(JSON.stringify(kept[0]) + '\n', 'utf8'));
  });

  it('改写一条消息（长度不变、内容变了）也会整份重写那一份 jsonl', () => {
    const store = new SessionStore(dir);
    const s = store.create('改写');
    store.update(s.id, { messages: [msg('user', '原文')] });
    store.update(s.id, { messages: [msg('user', '改过的')] });

    assert.deepEqual(readLines(s.id), [msg('user', '改过的')], '指纹比较没认出内容被改写');
  });

  it('删除会话时它的 jsonl 一起消失（否则会被 ensure 当成孤儿转写捡回来）', () => {
    const store = new SessionStore(dir);
    const s = store.create('要删的');
    store.update(s.id, { messages: [msg('user', '这段要被删掉')] });
    assert.ok(existsSync(messagesFile(s.id)), '前提：jsonl 已经存在');

    store.remove(s.id);

    /*
     * 删的是**这份转写**。`sessions/` 目录同时承载会话状态目录（compaction.json / runs/），
     * 它不该因为删了一条会话就消失 —— 那是别的会话与检查脚本还在用的东西。
     */
    assert.equal(existsSync(messagesFile(s.id)), false, '转写文件还在');
    assert.equal(store.get(s.id), undefined);
    const reopened = new SessionStore(dir);
    assert.equal(reopened.get(s.id), undefined);
  });
});

describe('旧格式迁移：把 messages 从 sessions.json 里拆出来', () => {
  const legacyMessages = [
    msg('user', '你好'),
    msg('assistant', '在'),
    msg('tool', '命令输出：ok'),
    msg('assistant', '好了'),
  ];

  it('【关键】拆开之后：jsonl 逐条一致、原文件有备份、新索引里没有 messages', () => {
    const original = writeLegacyIndex([{ id: 'sess_legacy', title: '旧会话', messages: legacyMessages }]);

    const store = new SessionStore(dir);

    // 1. 内存形状不变：调用方读到的还是完整转写。
    assert.deepEqual(store.get('sess_legacy')?.messages, legacyMessages);

    // 2. jsonl 内容与原 messages 逐条相同。
    assert.deepEqual(readLines('sess_legacy'), legacyMessages);

    // 3. 原文件被备份，且备份里就是原文（不能删、不能覆盖）。
    const backups = splitBackups();
    assert.equal(backups.length, 1, `备份数量不对: ${backups.join(', ')}`);
    assert.equal(
      readFileSync(join(dir, '.she', backups[0]), 'utf8'),
      original,
      '备份内容不是原文件原文',
    );

    // 4. 新索引里没有 messages 字段，元数据还在。
    const onDisk = JSON.parse(readFileSync(indexFile(), 'utf8')) as {
      schema_version: string;
      sessions: Array<Record<string, unknown>>;
    };
    assert.equal(onDisk.sessions.length, 1);
    assert.ok(!('messages' in onDisk.sessions[0]), '新索引里还留着 messages');
    assert.equal(onDisk.sessions[0].title, '旧会话');
    assert.equal(onDisk.schema_version, 'she-sessions/0.3');

    // 5. 重开一次仍然读得到（迁移不是"只在内存里成立"）。
    const reopened = new SessionStore(dir);
    assert.deepEqual(reopened.get('sess_legacy')?.messages, legacyMessages);
  });

  it('迁移幂等：再 load 一次不重复写 jsonl、不再备份', () => {
    writeLegacyIndex([{ id: 'sess_legacy', messages: legacyMessages }]);
    new SessionStore(dir);

    const jsonl = readFileSync(messagesFile('sess_legacy'), 'utf8');
    const backups = splitBackups();
    assert.equal(backups.length, 1);

    const reopened = new SessionStore(dir);
    const again = new SessionStore(dir);

    assert.equal(readFileSync(messagesFile('sess_legacy'), 'utf8'), jsonl, 'jsonl 被重复写了一次');
    assert.equal(splitBackups().length, 1, '又备份了一次');
    assert.deepEqual(reopened.get('sess_legacy')?.messages, legacyMessages);
    assert.deepEqual(again.get('sess_legacy')?.messages, legacyMessages);
  });

  it('多会话的旧文件：每个有消息的会话各得一份 jsonl，空会话不建目录', () => {
    writeLegacyIndex([
      { id: 'a', messages: [msg('user', '只有一句')] },
      { id: 'b', messages: [] },
      { id: 'c', messages: [msg('user', 'c1'), msg('assistant', 'c2')] },
    ]);

    const store = new SessionStore(dir);

    assert.deepEqual(readLines('a'), [msg('user', '只有一句')]);
    assert.deepEqual(readLines('c'), [msg('user', 'c1'), msg('assistant', 'c2')]);
    assert.equal(existsSync(messagesFile('b')), false, '空会话不该建转写文件');
    assert.equal(store.get('b')?.messages.length, 0);
  });

  it('迁移之后继续追加，只加一行（迁移与增量是同一套状态）', () => {
    writeLegacyIndex([{ id: 'sess_legacy', messages: legacyMessages }]);
    const store = new SessionStore(dir);
    const before = statSync(messagesFile('sess_legacy')).size;

    store.update('sess_legacy', { messages: [...legacyMessages, msg('user', '后续')] });

    assert.equal(
      statSync(messagesFile('sess_legacy')).size - before,
      Buffer.byteLength(JSON.stringify(msg('user', '后续')) + '\n', 'utf8'),
    );
    assert.deepEqual(readLines('sess_legacy'), [...legacyMessages, msg('user', '后续')]);
  });

  /*
   * 2026-11-22 的 OOM 回归：`load()` **不许**读转写。
   *
   * 证法：构造 store 之后把 jsonl 换掉，再读 `.messages` —— 读到的是新内容，说明读发生在构造之后。
   * 老实现会在 load() 期间把每个会话的转写都读进内存（45 个会话 105 MB → Electron 堆爆掉）。
   */
  it('【关键】load() 不读转写：构造之后换掉文件，读到的是新内容', () => {
    const a = new SessionStore(dir);
    const s = a.create('懒加载');
    a.update(s.id, { messages: [msg('user', '旧内容')] });

    const b = new SessionStore(dir);
    /* 构造之后再改盘上的转写：谁在这时才读，读到的一定是新内容。 */
    writeFileSync(messagesFile(s.id), JSON.stringify(msg('user', '新内容')) + '\n', 'utf8');

    const loaded = b.get(s.id);
    assert.equal(loaded?.messages?.length, 1);
    assert.equal(loaded?.messages?.[0]?.content, '新内容',
      '读到旧内容说明 load() 期间就读过转写了');
  });
});
