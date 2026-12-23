import type { Protocol } from 'devtools-protocol';
import type { Session } from '../protocol/connection.ts';
import { GRAPHEME_SEGMENTER, timeoutValue } from '../utils.ts';
import type { InputAction, InputRelease } from './action.ts';
import {
  inputCoordinator,
  validateKeyDelay,
  type InputBehavior,
  type InputOptions,
  type InputReport,
  type KeyDelayFn,
} from './behavior.ts';
import { Composition, type CompositionOptions } from './composition.ts';
import { keyInterval } from './human.ts';
import {
  characters,
  keyDefinition,
  macCommands,
  modifierBits,
  parseChord,
  ROLLOVER,
  type KeyDefinition,
} from './keys.ts';
import { runPacedCallback, sendHeldPress, standaloneBehavior, withRelease } from './shared.ts';

export interface KeyboardSegmentContext {
  /** Next segment to be typed, or `undefined` when `segment` is the last segment. */
  readonly next: string | undefined;
  /** Runs this segment boundary's planned inter-key pause inside `onSegment` via `InputAction.pace()`. */
  pace(ms?: number): Promise<void>;
}

export interface KeyboardTypeOptions extends InputOptions {
  /** Awaited after each grapheme or explicit segment is acknowledged; return `false` to stop cleanly. */
  onSegment?: (
    segment: string,
    index: number,
    context: KeyboardSegmentContext,
  ) => void | boolean | Promise<void | boolean>;
  /** Override `InputPolicy.keyDelay` for this `type()` call in human mode. */
  keyDelay?: [number, number] | KeyDelayFn;
}

export interface ComposeOptions extends InputOptions, CompositionOptions {
  /**
   * false never sends Page.enable. Navigation then stops the action only if the Page domain is
   * enabled on the session by other means; otherwise it ends at its deadline, through your signal
   * or with the session. Defaults to true.
   */
  pageEvents?: boolean;
}

interface KeyHold {
  name: string;
  definition: KeyDefinition;
  key: string;
}

export class Keyboard {
  /** Held keys by physical code. */
  private held = new Map<string, KeyHold>();
  readonly session: Session;
  readonly behavior: InputBehavior;
  readonly mac: boolean;
  private readonly scope?: InputAction;
  /** `mac` attaches macOS editing commands to key events; Tab sets it from the browser's platform. */
  constructor(
    session: Session,
    behavior: InputBehavior = standaloneBehavior(session),
    mac = false,
    scope?: InputAction,
  ) {
    this.session = session;
    this.behavior = behavior;
    this.mac = mac;
    this.scope = scope;
    behavior.coordinator ??= inputCoordinator(session.connection);
  }
  compose(
    task: (composition: Composition) => Promise<void>,
    options: ComposeOptions = {},
  ): Promise<InputReport> {
    if (this.scope) throw new Error('Use the scope composition controller inside an input scope');
    return this.behavior.action('composition', options, async (action) => {
      if (options.pageEvents !== false) {
        action.watch(this.session, undefined, { onlyIfUnwatched: true });
        await action.send(this.session, 'Page.enable');
      }
      await action.waitFor(task(new Composition(this.session, action, options)));
    });
  }
  private action(
    name: string,
    options: InputOptions,
    task: (a: InputAction) => Promise<void>,
  ): Promise<InputReport> {
    return this.scope
      ? this.scope.perform(options, task)
      : this.behavior.action(name, options, task);
  }
  get pressedKeys(): string[] {
    return [...this.held.values()].map((hold) => hold.name);
  }
  private get modifiers(): number {
    let result = 0;
    for (const { definition } of this.held.values())
      result |= modifierBits.get(definition.key) ?? 0;
    return result;
  }
  private event(
    type: 'rawKeyDown' | 'char' | 'keyUp',
    hold: Pick<KeyHold, 'definition' | 'key'>,
  ): Protocol.Input.DispatchKeyEventRequest {
    const { code, keyCode, location } = hold.definition;
    return {
      type,
      key: hold.key,
      code,
      windowsVirtualKeyCode: keyCode,
      modifiers: this.modifiers,
      ...(location === 3 ? { isKeypad: true } : location && { location }),
    };
  }
  private async insertRaw(text: string, action: InputAction): Promise<void> {
    await action.check({ type: 'text' });
    await action.send(this.session, 'Input.insertText', { text });
  }
  insertText(text: string, options: InputOptions = {}): Promise<InputReport> {
    return this.action('insertText', options, async (action) => {
      await this.insertRaw(text, action);
      action.report.completedSegments++;
      action.record('insertText');
    });
  }
  async down(key: string, options: InputOptions = {}): Promise<void> {
    await this.action('keyDown', options, async (action) => {
      const release = await this.keyDown(key, action);
      if (!this.scope) action.retain(release);
    });
  }
  private async keyDown(name: string, action: InputAction): Promise<InputRelease> {
    const definition = keyDefinition(name);
    await action.check({ type: 'keyDown', key: name, code: definition.code });
    const repeat = this.held.get(definition.code);
    const character = characters.has(name);
    const hold = repeat ?? { name, definition, key: '' };
    hold.key =
      this.modifiers & 8 && definition.shiftKey !== undefined
        ? definition.shiftKey
        : character
          ? name
          : definition.key;
    this.held.set(definition.code, hold);
    this.behavior.modifiers = this.modifiers;
    const release = this.release(name, action);
    const text =
      !(this.modifiers & ~8) && definition.text !== undefined
        ? character
          ? hold.key
          : definition.text
        : undefined;
    const shortcut = [...modifierBits]
      .filter(([, bit]) => this.modifiers & bit)
      .map(([modifier]) => modifier)
      .concat(definition.code)
      .join('+');
    const commands =
      this.mac && Object.hasOwn(macCommands, shortcut) ? macCommands[shortcut] : undefined;
    return sendHeldPress(
      action,
      this.session,
      'Input.dispatchKeyEvent',
      [
        {
          ...this.event('rawKeyDown', hold),
          autoRepeat: !!repeat,
          ...(commands && { commands }),
        },
      ],
      release,
      async () => {
        action.record('keyDown');
        if (text !== undefined) {
          await action.check({ type: 'char', key: name, code: definition.code });
          await action.send(this.session, 'Input.dispatchKeyEvent', {
            ...this.event('char', hold),
            autoRepeat: !!repeat,
            text,
            unmodifiedText: definition.text,
          });
        }
      },
      () => {
        if (!repeat && this.held.get(definition.code) === hold) {
          this.held.delete(definition.code);
          this.behavior.modifiers = this.modifiers;
        }
      },
    );
  }
  private release(name: string, action: InputAction): InputRelease {
    const definition = keyDefinition(name);
    const hold = this.held.get(definition.code);
    return action.release(
      async (cleanup) => {
        if (this.held.get(definition.code) !== hold) return;
        this.held.delete(definition.code);
        this.behavior.modifiers = this.modifiers;
        try {
          await action.sendRelease(
            this.session,
            'Input.dispatchKeyEvent',
            cleanup,
            this.event(
              'keyUp',
              hold ?? { definition, key: characters.has(name) ? name : definition.key },
            ),
          );
        } catch (error) {
          if (action.isUnsentRelease(error) && hold && !this.held.has(definition.code)) {
            this.held.set(definition.code, hold);
            this.behavior.modifiers = this.modifiers;
          }
          throw error;
        }
        action.record('keyUp');
      },
      { session: this.session },
    );
  }
  async up(key: string, options: InputOptions = {}): Promise<void> {
    await this.action('keyUp', options, (action) => this.release(key, action).run());
  }
  press(chord: string, options: InputOptions = {}): Promise<InputReport> {
    return this.action('key', options, async (action) => {
      const items = parseChord(chord);
      for (const key of items) keyDefinition(key);
      const down: InputRelease[] = [];
      await withRelease(
        async (failed) => {
          for (const release of down.reverse()) await release.run(failed);
        },
        async () => {
          for (const key of items) {
            if (this.held.has(keyDefinition(key).code))
              throw new Error(`Key ${key} is already held`);
            down.push(await this.keyDown(key, action));
            if (this.behavior.policy.mode === 'human')
              await action.pace(this.behavior.range('pressDelay'));
          }
        },
      );
    });
  }
  private async typeKey(key: string, action: InputAction): Promise<void> {
    if (this.held.has(keyDefinition(key).code))
      throw new Error('Cannot type a key that is already held');
    const release = await this.keyDown(key, action);
    await withRelease(release, async () => {
      if (this.behavior.policy.mode === 'human')
        await action.pace(this.behavior.range('pressDelay'));
    });
  }
  private async rollover(first: string, second: string, action: InputAction): Promise<void> {
    const firstRelease = await this.keyDown(first, action);
    let secondRelease: InputRelease | undefined;
    await withRelease(
      async (failed) => {
        await secondRelease?.run(failed);
        await firstRelease.run(failed);
      },
      async () => {
        await action.pace(this.behavior.range('pressDelay'));
        secondRelease = await this.keyDown(second, action);
        await action.pace(5 + this.behavior.random() * 7);
        await firstRelease.run();
        action.report.completedSegments++;
        await action.pace(this.behavior.range('pressDelay'));
      },
    );
    action.report.completedSegments++;
  }
  private get typesKeys(): boolean {
    const { typing, mode } = this.behavior.policy;
    return typing === 'keys' || (typing === 'auto' && mode === 'human');
  }
  type(text: string | string[], options: KeyboardTypeOptions = {}): Promise<InputReport> {
    if ((typeof text === 'string' ? text.length : text.reduce((n, s) => n + s.length, 0)) > 100000)
      throw new RangeError('Text input exceeds 100000 UTF-16 units');
    const segments =
      typeof text === 'string'
        ? [...GRAPHEME_SEGMENTER.segment(text)].map((s) => s.segment)
        : [...text];
    const { onSegment, keyDelay } = options;
    if (keyDelay !== undefined) validateKeyDelay(keyDelay);
    return this.action('type', options, async (action) => {
      const human = this.behavior.policy.mode === 'human';
      const delaySpec = keyDelay ?? this.behavior.policy.keyDelay;
      const customKeyDelay = typeof delaySpec === 'function';
      let shiftRelease: InputRelease | undefined;
      const pause = async (previous: string, next: string, index: number) => {
        if (!human) return;
        const ms =
          typeof delaySpec === 'function'
            ? timeoutValue(delaySpec(previous, next, index), 'keyDelay')
            : keyInterval(() => this.behavior.random(), delaySpec, previous, next);
        await action.pace(ms);
      };
      await withRelease(
        async (failed) => {
          await shiftRelease?.run(failed);
        },
        async () => {
          for (let i = 0; i < segments.length; i++) {
            const segment = segments[i]!;
            const next = segments[i + 1];
            const keys = this.typesKeys && !(this.modifiers & ~8);
            if (
              !onSegment &&
              !customKeyDelay &&
              keys &&
              human &&
              this.held.size === 0 &&
              segment.length === 1 &&
              next?.length === 1 &&
              ROLLOVER.has(segment + next) &&
              this.behavior.random() < 0.15
            ) {
              await this.rollover(segment, next, action);
              i++;
              if (segments[i + 1] !== undefined) await pause(next, segments[i + 1]!, i);
              continue;
            }
            const character = characters.get(segment);
            const controlKey =
              keys && !(this.modifiers & 8)
                ? segment === '\n'
                  ? 'Enter'
                  : segment === '\t'
                    ? 'Tab'
                    : undefined
                : undefined;
            if (controlKey) {
              await this.typeKey(controlKey, action);
            } else if (keys && character && (character.shift || !(this.modifiers & 8))) {
              if (character.shift && !(this.modifiers & 8)) {
                if (this.held.has(character.definition.code))
                  throw new Error('Cannot type a key that is already held');
                shiftRelease = await this.keyDown('Shift', action);
                if (human) await action.pace(this.behavior.range('pressDelay') / 2);
              }
              await this.typeKey(segment, action);
            } else {
              await this.insertRaw(segment, action);
              action.record('insertText');
            }
            if (shiftRelease && !characters.get(next ?? '')?.shift) {
              await shiftRelease.run();
              shiftRelease = undefined;
            }
            action.report.completedSegments++;
            const proceed = await runPacedCallback(action, {
              label: 'Segment',
              hasNext: next !== undefined,
              defaultPause: () => pause(segment, next!, i),
              invoke: onSegment && ((pace) => onSegment(segment, i, { next, pace })),
            });
            if (!proceed) break;
          }
        },
      );
    });
  }
}
