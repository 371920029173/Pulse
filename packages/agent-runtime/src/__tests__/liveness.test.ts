/*
 * 判据（2026-11-22 用户报的那个 bug）：**工具运行期间**生命迹象必须是 tool:<name>，
 * 不能还停在 model —— 否则期望静默按提示词量算，180 秒的工具会被判成"等模型超时"。
 *
 * 做法：工具自己的 execute 在**运行中**读一次 getLiveness()，把那一刻的 phase 记下来。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Agent } from '../agent.js';
import type { LLMMessage, LLMProvider, StreamChunk, ToolDefinition } from '@she/shared';

const dir = mkdtempSync(join(tmpdir(), 'she-live-'));

function makeConfig() {
  return {
    llm: {
      provider: 'openai', model: 'stub', baseUrl: 'http://x', apiKey: 'k',
      maxTokens: 100, temperature: 0, thinkingLevel: 'low', contextWindow: 40_000,
    },
    workspace: { root: dir },
    kb: { dbPath: join(dir, 'kb.sqlite'), maxChildrenBeforeSplit: 12, dormancyThresholdDays: 30, activationBudget: 100, boostOnAccess: 1.5, pulseSeed: { initialEnergy: 1, decayRate: 0.3, resonanceThreshold: 0.15, maxHops: 6 } },
    skills: { profile: 'dev' },
    automationMode: false,
    server: { port: 0, host: '127.0.0.1' },
    sandbox: { shell: 'auto', timeout: 1000, maxOutputBytes: 1000, denyDestructiveByDefault: true, allowAllCommands: true },
    context: { compression: 'off', allowHistoryReduction: false, autoCompact: true, compactAtShare: 0.8, pricing: { inputPerMillion: 0, outputPerMillion: 0, cachedInputPerMillion: 0 } },
  } as never;
}

test('【关键】工具运行期间，生命迹象说"在等 tool:<name>"，不是"在等模型"', async () => {
  const seen: Array<{ phase: string; expectedMs: number }> = [];
  let agentRef: Agent | null = null;
  let turn = 0;

  const provider: LLMProvider = {
    name: 'stub',
    async chat(): Promise<LLMMessage> {
      turn += 1;
      if (turn === 1) {
        return {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'slow_tool', arguments: '{}' } }],
        } as LLMMessage;
      }
      return { role: 'assistant', content: 'ok' } as LLMMessage;
    },
  };

  const tools = {
    definitions: [{ name: 'slow_tool', description: '慢工具', parameters: { type: 'object', properties: {} } } as ToolDefinition],
    async execute(): Promise<string> {
      // 工具**运行中**此刻的生命迹象
      const live = agentRef!.getLiveness();
      seen.push({ phase: live.phase, expectedMs: live.expectedMs });
      return 'done';
    },
  };

  const a = new Agent(makeConfig(), {} as never, tools as never, 'sess-live');
  (a as unknown as { provider: LLMProvider }).provider = provider;
  agentRef = a;

  await a.chat('跑一个慢工具');

  assert.equal(seen.length, 1, '工具应该被执行一次');
  assert.equal(seen[0].phase, 'tool:slow_tool', `工具运行期间 phase 必须是 tool:slow_tool，实际 ${seen[0].phase}`);
  assert.ok(seen[0].expectedMs >= 195_000,
    `工具档的期望静默应是 195s 量级（180s + 余量），实际 ${seen[0].expectedMs}ms —— 仍在按提示词量算就说明踩回了「等模型」那一档`);
  rmSync(dir, { recursive: true, force: true });
});
