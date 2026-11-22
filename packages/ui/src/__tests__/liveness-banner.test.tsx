/*
 * 判据（2026-11-22）：生命迹象横幅。
 *
 * 之前那条挂在 stream-integrity 的 Harness 上，拿不到会话 id 就 skip 了 —— 判据本身没毛病，
 * 是它选了太远的一层。这里直接渲染 Chat 组件：横幅是**纯渲染**，给它 liveness 就该出现。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { Chat } from '../components/Chat';
import type { ChatMessage } from '../hooks/useChat';

function props(overrides: Record<string, unknown> = {}) {
  return {
    messages: [] as ChatMessage[],
    isLoading: true,
    pendingConfirm: null,
    pendingPatch: null,
    onSend: vi.fn(),
    onStop: vi.fn(),
    onConfirm: vi.fn(),
    onDismissConfirm: vi.fn(),
    onApplyPatch: vi.fn(),
    onRejectPatch: vi.fn(),
    ...overrides,
  } as Parameters<typeof Chat>[0];
}

beforeEach(() => {
  localStorage.clear();
});

describe('生命迹象：在跑与卡住必须分得开', () => {
  it('【关键】静默超过期望的两倍 → 横幅说出在等什么，并给出可点的停止', () => {
    const onStop = vi.fn();
    const view = render(
      <Chat
        {...props({
          onStop,
          liveness: { ageMs: 600_000, expectedMs: 195_000, phase: 'tool:task_spawn' },
        })}
      />,
    );
    const text = view.container.textContent ?? '';
    expect(text, '必须点名在等什么').toContain('tool:task_spawn');
    expect(text, '必须给出已静默/期望的秒数').toContain('600');
    /* 输入区也有一个同名的主停止；横幅在它之前渲染，取第一个就是横幅上那个。 */
    const stops = view.getAllByRole('button', { name: /停止/ });
    expect(stops.length, '横幅 + 输入区各一个停止').toBeGreaterThanOrEqual(2);
    stops[0].click();
    expect(onStop, '横幅上的停止必须真的能停').toHaveBeenCalled();
  });

  it('静默没到期望的两倍 → 不出横幅（别把正常等待说成卡住）', () => {
    const view = render(
      <Chat {...props({ liveness: { ageMs: 30_000, expectedMs: 195_000, phase: 'tool:shell' } })} />,
    );
    expect(view.container.textContent ?? '').not.toContain('tool:shell');
  });

  it('没有生命迹象（老服务端 / 没在跑）→ 不出横幅', () => {
    const view = render(<Chat {...props({ isLoading: false, liveness: null })} />);
    expect(view.container.textContent ?? '').not.toContain('tool:');
  });
});
