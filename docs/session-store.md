# 会话存储在磁盘上长什么样

> 为什么单独写：2026-11-22 之前，**每一次保存都在整份重写 `sessions.json`**。那个文件在用户的
> AGI 工作区里是 **101 MB**，实测一次 `JSON.stringify` + `writeFileSync` 要 **571 ms** ——
> 而这 571 ms 里 Node 单线程**完全停住**：SSE 不 flush，界面就停在最后一个工具卡片上。
> 用户报的「动不动就卡在工具调用」「刷新以后不加载」，有一半是这条造成的。

## 布局

```
.she/
  sessions.json                    索引：只有元数据（几十 KB）
  sessions/
    sess_3b5bc9f97b71.jsonl        转写：一行一条 LLMMessage，只追加
    sess_65c30df558ce.jsonl
    sess_3b5bc9f97b71/             状态目录（compaction.json / runs/ / trees/ …）
```

**索引与转写分开的理由**：索引小 → 任何元数据变更（改标题、置顶、切 active）都便宜；转写只追加
→ 每条消息的落盘成本与"这条会话有多长"无关。

**转写为什么放在 `<id>.jsonl` 而不是 `sessions/<id>/messages.jsonl`**：`sessions/<id>/` 是**状态
目录**，`check:session` 钉着「把一个会话搬到新项目时，状态目录默认不动」。转写是**记录**（和
`sessions.json` 同类），放进状态目录会让"搬记录"必然在那个目录里建文件，与那条不变量冲突。

## 三条硬规则

1. **追加优先**：`update(id, { messages })` 时，只有新数组是旧数组的前缀扩展才 `appendFileSync`
   尾部；长度变短或内容被改写（rewind）才整份重写**那一份** jsonl —— 永远不重写整个索引。
2. **迁移不丢数据**：老文件（0.2 / 0.1 / 无版本号）里 `messages` 是内嵌的。`load()` 里
   `splitInlineMessages()` 必须跑在**任何 save 之前** —— 瘦索引没有 messages，第一次 save 就是历史
   消失的那一刻。拆之前先把原文件**复制**成 `sessions.json.pre-split-<时间戳>`（复制而不是改名：
   在瘦索引发布之前，那个路径是完整转写唯一的所在）。
3. **写到一半不算写完**：整份重写走临时文件 + fsync + rename（见 `state-file.ts`）。半个文件比没有
   文件更坏——恢复时会把它当成一份可用的索引。

## 判据

- `packages/server/src/__tests__/sessions-store.test.ts`：5000 条消息的会话追加一条 → **索引字节数
  不变、jsonl 只多一行**；重复落盘不写任何东西；rewind 整份重写那一份；删除会话时它的 jsonl 消失；
  迁移后 jsonl 逐条一致 + 原文件有备份 + 新索引无 messages；迁移幂等；多会话各自一份。
- `pnpm check:data`：29 项，含「有消息的会话保持原样」「旧版本文件就地升级，内容完整保留」。
- `pnpm check:session`：会话隔离与搬迁（状态目录不动、带走的记在 carried 里）。
