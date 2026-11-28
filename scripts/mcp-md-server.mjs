#!/usr/bin/env node
/*
 * md 上下文消化的 MCP server（stdio，逐行 JSON-RPC 2.0）。
 *
 * 为什么要有它：`fs_read` 只能按行读、`grep` 只能正则匹配。面对一份 2000 行的设计文档，
 * 模型既不知道结构、也不知道该读哪一段，于是"先整篇读进来"—— 那是最贵的读法，而且读完没重点。
 *
 * 三个动作：
 *   md_outline(path)          标题树 + 每节起止行 + 每节 token 估算（一次调用看清结构，不塞全文）
 *   md_section(path, heading) 按标题精确取一节（含子节），有字符上限并明说截断
 *   md_links(path)            内部链接 / 引用清单（[x](#anchor)、相对 md 路径），用于跳读
 *
 * 设计约束（都是判据）：一次 outline 的输出必须远小于原文；取节必须能唯一定位；不许把全文塞回上下文。
 */
import { createReadStream, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { resolve, relative } from 'node:path';

const ROOT = process.env.SHE_WORKSPACE || process.cwd();
const OUTLINE_MAX_CHARS = 6000;
const SECTION_MAX_CHARS = 24_000;
const CHARS_PER_TOKEN = 3.47;

/** 相对路径校验：只允许工作区内。 */
function safePath(p) {
  const abs = resolve(ROOT, String(p ?? ''));
  const rel = relative(ROOT, abs);
  if (rel.startsWith('..') || rel.includes(':')) throw new Error(`路径必须在工作区内: ${p}`);
  return abs;
}

async function readLines(path) {
  const abs = safePath(path);
  const st = statSync(abs);
  if (!st.isFile()) throw new Error(`不是文件: ${path}`);
  const lines = [];
  const rl = createInterface({ input: createReadStream(abs, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) lines.push(line);
  return { abs, rel: relative(ROOT, abs), lines };
}

/** ATX 标题（# … ######）。代码块里的 # 不算标题 —— 这是"精准"的一半。 */
function headings(lines) {
  const out = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s*(```|~~~)/.test(l)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = l.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (m) out.push({ level: m[1].length, text: m[2].trim(), line: i + 1 });
  }
  return out;
}

function tokenEstimate(text) {
  return Math.round(text.length / CHARS_PER_TOKEN);
}

function outlineOf(lines, hs) {
  const res = [];
  for (let i = 0; i < hs.length; i++) {
    const h = hs[i];
    // 一节 = 到下一条同级或更高级标题为止
    let end = lines.length;
    for (let j = i + 1; j < hs.length; j++) {
      if (hs[j].level <= h.level) { end = hs[j].line - 1; break; }
    }
    const body = lines.slice(h.line, end).join('\n');
    res.push({ ...h, end, chars: body.length, tokens: tokenEstimate(body) });
  }
  return res;
}

function renderOutline(rel, lines, hs) {
  const head = `${rel} · ${lines.length} 行 · 约 ${tokenEstimate(lines.join('\n'))} tokens`;
  const rows = hs.map((h) => `${'  '.repeat(h.level - 1)}${'#'.repeat(h.level)} ${h.text}  (L${h.line}-${h.end} · ${h.tokens}t)`);
  let text = [head, '', ...rows].join('\n');
  if (text.length > OUTLINE_MAX_CHARS) {
    text = `${text.slice(0, OUTLINE_MAX_CHARS)}\n…（结构本身超过 ${OUTLINE_MAX_CHARS} 字符，已截断：用 md_section 按标题取）`;
  }
  return text;
}

/** 按标题取一节；标题可以带 # 前缀，也可以只写文字。 */
function findSection(hs, want) {
  const norm = want.replace(/^#+\s*/, '').trim().toLowerCase();
  const exact = hs.filter((h) => h.text.toLowerCase() === norm);
  if (exact.length === 1) return exact[0];
  const partial = hs.filter((h) => h.text.toLowerCase().includes(norm));
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) {
    throw new Error(`标题「${want}」命中 ${partial.length} 节，请写得更具体：${partial.slice(0, 5).map((h) => `${'#'.repeat(h.level)} ${h.text}`).join(' / ')}`);
  }
  throw new Error(`没有这个标题：「${want}」。先 md_outline 看结构。`);
}

const TOOLS = [
  {
    name: 'md_outline',
    description: 'Structure of a Markdown file without reading it all: heading tree with line ranges and a token estimate per section. Use this FIRST on any .md you were asked to digest.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'Markdown file path (workspace-relative)' } }, required: ['path'] },
  },
  {
    name: 'md_section',
    description: 'Read ONE section of a Markdown file by its heading (case-insensitive; may omit the leading #). Includes sub-sections. Bounded and says so when truncated.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        heading: { type: 'string', description: 'Heading text, e.g. "7. Storage" or "## 7. Storage"' },
      },
      required: ['path', 'heading'],
    },
  },
  {
    name: 'md_links',
    description: 'Internal links and cross-references of a Markdown file: [text](#anchor), [text](other.md). Use it to jump between documents instead of reading them whole.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
];

async function callTool(name, args) {
  if (name === 'md_outline') {
    const { rel, lines } = await readLines(args.path);
    return renderOutline(rel, lines, outlineOf(lines, headings(lines)));
  }
  if (name === 'md_section') {
    const { rel, lines } = await readLines(args.path);
    const hs = outlineOf(lines, headings(lines));
    const h = findSection(hs, String(args.heading ?? ''));
    const body = lines.slice(h.line - 1, h.end).join('\n');
    const text = body.length > SECTION_MAX_CHARS
      ? `${body.slice(0, SECTION_MAX_CHARS)}\n…（本节 ${body.length} 字符，已截断到 ${SECTION_MAX_CHARS}；用 md_outline 看子节再分段取）`
      : body;
    return `${rel} › ${'#'.repeat(h.level)} ${h.text}  (L${h.line}-${h.end})\n\n${text}`;
  }
  if (name === 'md_links') {
    const { rel, lines } = await readLines(args.path);
    const found = [];
    lines.forEach((l, i) => {
      for (const m of l.matchAll(/\[([^\]]{1,80})\]\(([^)\s]{1,200})\)/g)) {
        const target = m[2];
        if (target.startsWith('#') || /\.md(#|$)/i.test(target)) found.push(`L${i + 1}  ${m[1]} → ${target}`);
      }
    });
    return found.length ? `${rel} 的内部引用（${found.length} 条）：\n${found.join('\n')}` : `${rel} 没有内部链接。`;
  }
  throw new Error(`unknown tool: ${name}`);
}

/* ── JSON-RPC over stdio ── */
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', async (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { return; }
  const { id, method, params } = req;
  if (id === undefined) return; // notification
  try {
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'md-tools', version: '1.0.0' } } });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const text = await callTool(params?.name, params?.arguments ?? {});
      send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method: ${method}` } });
  } catch (err) {
    send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }], isError: true } });
  }
});
