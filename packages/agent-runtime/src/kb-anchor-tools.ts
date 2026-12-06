/*
 * 锚点与设计文档：两个工具的实现（2026-12-06）。
 *
 * 单独成文件是为了不在 kb-tools.ts 里再塞一段带大量转义的注册代码 —— 这一轮的教训是
 * "生成带引号的代码"最容易写坏，写坏了还看不出来。注册在 kb-tools 里只留两行调用。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** kb_check_anchors 的正文：扫全库锚点，报出文件已改的事实。 */
export function checkAnchorsText(engine: {
  checkAnchors: () => { scanned: number; suspect: Array<{ id: string; title: string; changed: string[] }> };
}): string {
  const r = engine.checkAnchors();
  if (!r.scanned) {
    return "没有带文件锚点的事实。写入时用 kb_upsert 的 files 参数记下这条事实描述哪些文件，之后文件一改它就会变成存疑。";
  }
  if (!r.suspect.length) return "扫描 " + r.scanned + " 条带锚点的事实，没有发现文件改动。";

  const lines = ["扫描 " + r.scanned + " 条带锚点的事实，" + r.suspect.length + " 条存疑（文件已改）："];
  for (const it of r.suspect.slice(0, 20)) {
    const names = it.changed.map((f) => f.split(/[\\/]/).pop() ?? f).join(", ");
    lines.push("- " + it.title + " [Node: " + it.id + "] ← " + names);
  }
  if (r.suspect.length > 20) lines.push("… 还有 " + (r.suspect.length - 20) + " 条");
  lines.push("存疑不等于错了：文件改了，结论需要重新核对。核对用 kb_review（confirmed / refuted），改了结论用 kb_edit。");
  return lines.join("\n");
}

/** docs_list 的正文：设计文档索引按需取，不占提示词。 */
export function listDocsText(root: string): string {
  const dir = join(root, "docs");
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  } catch {
    return "读不到 docs/（工作区：" + root + "）。";
  }
  if (!files.length) return "docs/ 下没有文档。";

  const lines = ["docs/ 下有 " + files.length + " 篇设计文档（先 read 相关那篇，别从代码猜设计意图）："];
  for (const f of files) {
    let title = "";
    try {
      const head = readFileSync(join(dir, f), "utf8").split(/\r?\n/).slice(0, 8).join("\n");
      const m = head.match(/^#\s+(.+)$/m);
      title = m ? m[1].trim() : "";
    } catch { /* 读不到标题就只给文件名 */ }
    lines.push("- " + f + (title ? " —— " + title : ""));
  }
  return lines.join("\n");
}
