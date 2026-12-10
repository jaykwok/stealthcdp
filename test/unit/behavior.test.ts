import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { expect } from '../fixtures/expect.ts';
import {
  InputBehavior,
  InputCoordinator,
  InputActionError,
  resolveEffectiveFillCadence,
  validateFillCadence,
} from '../../src/input/behavior.ts';
import { splitFillChunks } from '../../src/dom/element.ts';
import { Mouse, Keyboard } from '../../src/input/input.ts';
import type { Session } from '../../src/protocol/connection.ts';
import { EventHub } from '../../src/utils.ts';

test('input seed is generated once per behavior and configure preserves its stream unless explicit', async () => {
  let draws = 0;
  const create = () =>
    new InputBehavior(
      (task) => task(),
      () => {},
      undefined,
      undefined,
      () => {
        draws++;
        return 123;
      },
    );
  const first = create(),
    other = create();
  expect(draws).toBe(2); // A deterministic generator seam, no probabilistic uniqueness assertion.
  expect(first.policy.seed).toBe(123);
  first.configure({ mode: 'human' });
  const initial = first.random();
  const state = first.randomState;
  first.configure({ mode: 'human', pause: [0, 0] });
  expect(first.randomState).toBe(state);
  expect(first.random()).not.toBe(initial);
  expect(other.random()).toBe(initial);
  first.configure({ mode: 'instant' });
  const continued = first.randomState;
  first.configure({ mode: 'human' });
  expect(first.randomState).toBe(continued);
  first.configure({ mode: 'human', seed: 123 });
  expect(first.random()).toBe(initial);
  const before = first.randomState;
  const report = await first.action('probe', {}, async () => {
    first.random();
  });
  expect(report.seed).toBe(123);
  expect(report.randomState).toBe(before);
  const replay = create();
  replay.configure({ seed: report.randomState });
  replay.random();
  expect(replay.randomState).toBe(first.randomState);
  expect(draws).toBe(3);
  const native = new InputBehavior(
    (task) => task(),
    () => {},
  );
  expect(Number.isInteger(native.policy.seed)).toBe(true);
  expect(native.policy.seed).toBeGreaterThanOrEqual(0);
  expect(native.policy.seed).toBeLessThanOrEqual(0xffff_ffff);
  const coordinator = new InputCoordinator();
  const queued = new InputBehavior(
    (task) => coordinator.run(task),
    () => {},
    undefined,
    undefined,
    () => 9,
  );
  let release!: () => void, started!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const active = new Promise<void>((resolve) => {
    started = resolve;
  });
  const firstAction = queued.action('first', {}, async () => {
    started();
    await gate;
    queued.random();
  });
  await active;
  expect(() => queued.configure({ seed: 1 })).toThrow('during an action');
  const nextAction = queued.action('queued', {}, async () => {});
  release();
  await firstAction;
  const nextReport = await nextAction;
  expect(nextReport.randomState).toBe(queued.randomState);
  expect(nextReport.randomState).not.toBe(9); // State is captured on lock acquisition, not submission.
});
test('input policy validates ranges and a browser coordinator serializes tasks with reentrant calls', async () => {
  const queue = new InputCoordinator(),
    behavior = new InputBehavior(
      (task) => queue.run(task),
      () => {},
    );
  expect(() => behavior.configure({ keyDelay: [20, 10] })).toThrow();
  expect(() => behavior.configure({ moveSteps: [0, 4] })).toThrow();
  expect(() => behavior.configure({ targetInset: 0.6 })).toThrow();
  const events: string[] = [];
  await Promise.all([
    queue.run(async () => {
      events.push('a');
      await queue.run(async () => {
        events.push('nested');
      });
      await sleep(10);
      events.push('b');
    }),
    queue.run(async () => {
      events.push('c');
    }),
  ]);
  expect(events).toEqual(['a', 'nested', 'b', 'c']);
});
test('seeded paths and scroll conserve coordinates and deltas; timeout prevents input', async () => {
  const messages: any[] = [];
  const session = {
    closed: false,
    connection: {
      closed: false,
      events: new EventHub(),
      disconnected: new EventHub(),
      drain: async () => {},
      outstanding: () => false,
      drainRequests: async () => {},
    },
    sendWith: async (method: string, _options: unknown, params: any) => {
      messages.push({ method, ...params });
      return {};
    },
  } as unknown as Session;
  const behavior = new InputBehavior(
      (t) => t(),
      () => {},
    ),
    mouse = new Mouse(session, behavior);
  behavior.configure({
    mode: 'human',
    seed: 12,
    moveSteps: [4, 4],
    moveDuration: [0, 0],
    pause: [0, 0],
    scrollSteps: [3, 3],
  });
  await mouse.move(120, 60);
  expect(mouse.position).toEqual({ x: 120, y: 60, buttons: 0 });
  expect(messages.filter((m) => m.type === 'mouseMoved')).toHaveLength(4);
  await mouse.wheel(7, 101);
  expect(
    messages.filter((m) => m.type === 'mouseWheel').reduce((a, m) => a + m.deltaY, 0),
  ).toBeCloseTo(101);
  const count = messages.length;
  await expect(mouse.click(1, 2, { timeout: 0 })).rejects.toBeInstanceOf(InputActionError);
  expect(messages).toHaveLength(count);
});
test('button and modifier release are attempted even when a press protocol response fails', async () => {
  const events: any[] = [];
  const session = {
    closed: false,
    connection: {
      closed: false,
      events: new EventHub(),
      disconnected: new EventHub(),
      drain: async () => {},
      outstanding: () => false,
      drainRequests: async () => {},
    },
    disconnected: { on: () => () => {} },
    on: () => () => {},
    sendWith: async (method: string, _options: unknown, params: any) => {
      events.push({ method, ...params });
      if (['mousePressed', 'keyDown', 'rawKeyDown'].includes(params.type))
        throw new Error('Response failed after dispatch');
      return {};
    },
  } as unknown as Session;
  const mouse = new Mouse(session),
    keyboard = new Keyboard(session);
  await expect(mouse.click(1, 2)).rejects.toBeInstanceOf(InputActionError);
  expect(mouse.position.buttons).toBe(0);
  expect(events.some((e) => e.type === 'mouseReleased')).toBe(true);
  await expect(keyboard.press('Control+A')).rejects.toBeInstanceOf(InputActionError);
  expect(keyboard.pressedKeys).toEqual([]);
  expect(events.some((e) => e.type === 'keyUp')).toBe(true);
});
test('fillCadence accepts only string modes and splitFillChunks keeps graphemes and line indents intact', () => {
  const behavior = new InputBehavior(
    (t) => t(),
    () => {},
  );
  for (const mode of ['instant', 'chunked', 'auto'] as const) {
    behavior.configure({ fillCadence: mode });
    expect(behavior.policy.fillCadence).toBe(mode);
  }
  expect(behavior.policy.fillDelay).toEqual([12, 36]);
  const delayRange: [number, number] = [3000, 5000];
  behavior.configure({ fillDelay: delayRange });
  delayRange[0] = 0;
  expect(behavior.policy.fillDelay).toEqual([3000, 5000]);
  behavior.configure({ fillDelay: [0, 0] });
  expect(behavior.policy.fillDelay).toEqual([0, 0]);
  for (const bad of [
    [-1, 10],
    [200, 100],
    [0, 10_001],
    [Number.NaN, 10],
  ]) {
    expect(() => behavior.configure({ fillDelay: bad as [number, number] })).toThrow(RangeError);
  }
  expect(() => behavior.configure({ fillCadence: { mode: 'chunked' } as never })).toThrow(
    TypeError,
  );
  expect(() => validateFillCadence('auto', false)).toThrow(TypeError);
  expect(() => validateFillCadence({ mode: 'chunked', chunkSize: [4, 8] }, true)).toThrow(
    TypeError,
  );
  expect(
    resolveEffectiveFillCadence({ mode: 'human', fillCadence: 'auto' }, undefined, 'a\nb'),
  ).toBe('chunked');
  expect(
    resolveEffectiveFillCadence({ mode: 'instant', fillCadence: 'auto' }, undefined, 'a\nb'),
  ).toBe('instant');
  const code = 'fn alpha(x) {\n    return "🚀👨‍👩‍👧‍👦" + value_one + value_two;\n}';
  const chunks = splitFillChunks(code, [8, 12], () => 0.5);
  expect(chunks.join('')).toBe(code);
  expect(chunks.length).toBeGreaterThan(2);
  for (let i = 0; i < chunks.length - 1; i++) {
    expect(/[\n\r({["'`]$/.test(chunks[i]!)).toBe(false);
    expect(/^[\n\r]/.test(chunks[i + 1]!)).toBe(false);
    expect(/[\uD800-\uDBFF]$/.test(chunks[i]!)).toBe(false);
  }
});
