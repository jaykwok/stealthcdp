import type { Protocol } from 'devtools-protocol';
import { TimeoutError } from '../errors.ts';
import { budget, poll, timeoutValue, type WaitOptions } from '../utils.ts';
import type { Session } from './connection.ts';

export interface WindowBoundsOptions extends WaitOptions {
  /**
   * When `bounds.windowState` is set, poll `Browser.getWindowBounds` until the OS window manager
   * reports that `windowState` (avoids transient Windows DWM / macOS WM races). Defaults to
   * `false` (single read-back, no polling).
   */
  waitForState?: boolean;
  /** Poll interval in milliseconds when `waitForState` is true. Defaults to 50 ms. */
  pollIntervalMs?: number;
}

/**
 * Updates browser window bounds/state for `targetId` through the root browser CDP session.
 * With `waitForState: true` and an explicit `bounds.windowState`, polls `Browser.getWindowBounds`
 * within the budget (default 5 s) until `windowState` settles.
 */
export async function setWindowState(
  cdp: Session,
  targetId: string,
  bounds: Protocol.Browser.Bounds,
  options: WindowBoundsOptions = {},
): Promise<Protocol.Browser.Bounds> {
  const interval =
    options.pollIntervalMs === undefined
      ? 50
      : timeoutValue(options.pollIntervalMs, 'pollIntervalMs');
  const wait = options.waitForState === true && bounds.windowState !== undefined;
  const step = budget(
    wait ? { ...options, timeout: options.timeout ?? 5000 } : options,
    'windowBounds',
  );
  const { windowId } = await cdp.sendWith('Browser.getWindowForTarget', step(), { targetId });
  await cdp.sendWith('Browser.setWindowBounds', step(), { windowId, bounds });
  if (!wait) return (await cdp.sendWith('Browser.getWindowBounds', step(), { windowId })).bounds;
  const targetState = bounds.windowState!;
  const label = `windowState "${targetState}"`;
  try {
    return await poll(
      async (remaining) => {
        const { bounds: current } = await cdp.sendWith('Browser.getWindowBounds', remaining, {
          windowId,
        });
        return current.windowState === targetState ? current : undefined;
      },
      step(),
      label,
      interval,
    );
  } catch (error) {
    if (
      error instanceof TimeoutError &&
      !error.message.startsWith(`Timed out waiting for ${label}`)
    )
      throw new TimeoutError(`Timed out waiting for ${label}`, { cause: error });
    throw error;
  }
}
