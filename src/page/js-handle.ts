import type { Protocol } from 'devtools-protocol';
import { StaleElementError } from '../errors.ts';
import { requestLedger, type Session } from '../protocol/connection.ts';
import type { Frame } from './frames.ts';
import { decodeRemoteValue, encodeCallArgument, throwEvaluationException } from './runtime.ts';

export function argument(value: unknown): Protocol.Runtime.CallArgument {
  if (value instanceof JSHandle) {
    value.assertValid();
    return value.object.objectId
      ? { objectId: value.object.objectId }
      : argument(decodeRemoteValue(value.object));
  }
  return encodeCallArgument(value);
}

export class JSHandle<T = unknown> {
  private disposed = false;
  readonly generation: number;
  readonly session: Session;
  readonly frame: Frame;
  readonly object: Protocol.Runtime.RemoteObject;
  constructor(frame: Frame, object: Protocol.Runtime.RemoteObject) {
    this.frame = frame;
    this.object = object;
    this.generation = frame.generation;
    this.session = frame.session;
  }
  /** @internal */
  assertValid(): void {
    if (this.disposed)
      throw new StaleElementError('JavaScript handle was disposed', { reason: 'disposed' });
    if (this.frame.detached)
      throw new StaleElementError('JavaScript handle belongs to a detached frame', {
        reason: 'frame-detached',
      });
    if (
      this.session.closed ||
      this.generation !== this.frame.generation ||
      this.session !== this.frame.session
    )
      throw new StaleElementError('JavaScript handle belongs to an expired document', {
        reason: 'context-gone',
      });
  }
  async jsonValue(): Promise<T> {
    this.assertValid();
    if (!this.object.objectId) return decodeRemoteValue(this.object) as T;
    const result = await this.session.send('Runtime.callFunctionOn', {
      objectId: this.object.objectId,
      functionDeclaration: 'function(){return this}',
      returnByValue: true,
      awaitPromise: true,
    });
    throwEvaluationException(result, this.session);
    this.assertValid();
    return decodeRemoteValue(result.result) as T;
  }
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const objectId = this.object.objectId;
    if (objectId && !this.session.closed)
      await requestLedger
        .exit(() => this.session.sendWith('Runtime.releaseObject', { timeout: 1000 }, { objectId }))
        .catch(() => {});
  }
  async [Symbol.asyncDispose](): Promise<void> {
    await this.dispose();
  }
}
