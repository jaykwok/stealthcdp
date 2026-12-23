import { DisconnectedError } from '../errors.ts';
import type { Command, Params, Session } from '../protocol/connection.ts';
import { timeoutValue } from '../utils.ts';
import type { InputAction, InputRelease } from './action.ts';
import { InputBehavior, inputCoordinator } from './behavior.ts';

/**
 * @internal Where Chrome last acknowledged the pointer. Mice that share one continue each other's
 * paths; `placed` is false until the position is known or chosen.
 */
export interface PointerState {
  x: number;
  y: number;
  placed: boolean;
}

/** @internal Creates an InputBehavior serialized on `session`'s connection input queue. */
export function createSessionBehavior(
  session: Session,
  prepare?: (action: InputAction) => Promise<void>,
): InputBehavior {
  const coordinator = inputCoordinator(session.connection);
  const behavior = new InputBehavior(
    (task) => coordinator.run(task),
    () => {
      if (session.closed) throw session.closeReason ?? new DisconnectedError('Input target closed');
    },
    undefined,
    prepare,
  );
  behavior.coordinator = coordinator;
  return behavior;
}

export function standaloneBehavior(session: Session): InputBehavior {
  return createSessionBehavior(session, async (action) => {
    action.watch(session);
  });
}

/** Runs `fn` and passes whether it threw to `release` in `finally`. */
export async function withRelease(
  release: InputRelease | ((failed: boolean) => Promise<void>),
  fn: () => Promise<void>,
): Promise<void> {
  let failed = false;
  try {
    await fn();
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (typeof release === 'function') await release(failed);
    else await release.run(failed);
  }
}

/** Dispatches a mouse press or key down whose registered release triggers once bytes reach the wire. */
export async function sendHeldPress<M extends Command>(
  action: InputAction,
  session: Session,
  method: M,
  params: Params<M>,
  release: InputRelease,
  afterSend: () => Promise<void>,
  rollback: () => void,
): Promise<InputRelease> {
  let sent = false;
  try {
    await action.sendObserved(
      session,
      method,
      {
        onSent: () => {
          sent = true;
        },
      },
      ...params,
    );
    await afterSend();
    return release;
  } catch (error) {
    if (sent) {
      await release.run(true);
    } else {
      release.forget();
      rollback();
    }
    throw error;
  }
}

/** Runs an optional per-step callback exposing single-shot `pace(ms?)`, then the remaining default pause. */
export async function runPacedCallback(
  action: InputAction,
  options: {
    label: string;
    hasNext: boolean;
    until?: number;
    defaultPause: () => void | Promise<void>;
    invoke?: (pace: (ms?: number) => Promise<void>) => void | boolean | Promise<void | boolean>;
  },
): Promise<boolean> {
  const { label, hasNext, until, defaultPause, invoke } = options;
  if (!invoke) {
    if (hasNext) await defaultPause();
    return true;
  }
  let autoConsumed = false;
  let active = true;
  const pace = async (ms?: number) => {
    if (!active) throw new Error(`${label} callback has already completed`);
    action.step();
    if (ms !== undefined) {
      const duration = timeoutValue(ms, 'pace');
      autoConsumed = true;
      await action.pace(duration, until);
      return;
    }
    if (autoConsumed) return;
    autoConsumed = true;
    if (!hasNext) return;
    await defaultPause();
  };
  let proceed: void | boolean;
  try {
    proceed = await action.waitFor(
      Promise.resolve().then(() => {
        action.step();
        return invoke(pace);
      }),
    );
  } finally {
    active = false;
  }
  if (proceed === false) return false;
  if (!autoConsumed && hasNext) await defaultPause();
  return true;
}
