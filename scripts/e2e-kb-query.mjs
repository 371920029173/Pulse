/*
 * 端到端确认（2026-12-09，用户「确认这个逻辑真的能用」）。
 *
 * 走产品真正的入口：createKBTools → tools.execute('kb_query', {...}) → 看渲染出来的文本。
 * 三件事必须成立：
 *   ① 有结果
 *   ② "across N groups" 里 N 真实（> 0）
 *   ③ score 全在 0–1
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GroupKBEngine, KBStore } from '../packages/kb/dist/index.js';
import { createKBTools } from '../packages/agent-runtime/dist/kb-tools.js';

const dir = mkdtempSync(join(tmpdir(), 'e2e-'));
const dbPath = join(dir, 'x.sqlite');
const store = new KBStore(dbPath);
const engine = new GroupKBEngine(store, {
  dbPath, maxChildrenBeforeSplit: 100, dormancyThresholdDays: 30,
  activationBudget: 100, boostOnAccess: 1.5,
  pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 },
});

const g1 = engine.createGroup('project/build');
const g2 = engine.createGroup('project/network');
engine.addMemoryMaintained(g1.id, 'fact', '构建超时的处理', '增量构建超过 90 秒时先看 sass 与缓存，再考虑分包。');
engine.addMemoryMaintained(g1.id, 'fact', '打包体积告警', 'chunk 超过 500KB 时按路由拆分。');
engine.addMemoryMaintained(g2.id, 'fact', '推送连接被重置', 'HTTPS 被重置时先确认代理，再试 ssh 443。');
engine.addMemoryMaintained(g2.id, 'fact', '端口被占用', 'EADDRINUSE 时先找进程再换端口。');

const tools = createKBTools(engine, {});
const out = await tools.execute('kb_query', { query: '构建超时怎么处理', limit: 3 });

console.log('=== kb_query 渲染结果 ===');
console.log(out);
console.log('=== 断言 ===');
const head = out.split('\n')[0] ?? '';
const m = head.match(/across (\d+) groups/);
const groups = m ? Number(m[1]) : -1;
const scores = [...out.matchAll(/score=([\d.]+)/g)].map((x) => Number(x[1]));
console.log('① 有命中：', out.includes('构建超时') ? '是' : '否');
console.log('② across N groups，N =', groups, groups > 0 ? '（真实）' : '（❌ 0 或解析不到）');
console.log('③ score 范围：', scores.length ? Math.min(...scores).toFixed(3) + ' – ' + Math.max(...scores).toFixed(3) : '(无 score)',
  scores.every((v) => v >= 0 && v <= 1.0001) ? '（全部 0–1）' : '（❌ 越界）');

store.close();
rmSync(dir, { recursive: true, force: true });
