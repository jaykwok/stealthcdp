import { randomUUID } from 'node:crypto';
import type { Session } from '../protocol/connection.ts';
import { StaleElementError, UnsupportedError } from '../errors.ts';
import { CONTEXT_GONE, isNodeGone } from '../protocol/errors.ts';
import { lateGroupRelease, releaseObjectGroup } from './runtime.ts';

// V8 implementation detail, NOT a CDP guarantee. Check it against an official
// isolated-world ID on every discovery, and fail closed on incompatible engines.
export function parseRemoteObjectId(objectId: string | undefined): {
  isolate: string;
  context: number;
} {
  const match = objectId?.match(/^(-?\d+)\.([1-9]\d*)\.([1-9]\d*)$/);
  const context = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(context) || context > 0x7fffffff) {
    throw new UnsupportedError(
      'Unsupported Chromium RemoteObjectId format; refusing to enable Runtime as a fallback',
    );
  }
  return { isolate: match[1]!, context };
}

function wrapNodeGone(message: string) {
  return (error: unknown): never => {
    if (isNodeGone(error)) {
      const stale = new StaleElementError(message, { cause: error, reason: 'context-gone' });
      Object.defineProperty(stale, CONTEXT_GONE, { value: true });
      throw stale;
    }
    throw error;
  };
}

/**
 * The main-world context of the frame that owns `isolatedContext`. Callers bound the wait; the
 * lookup is shared by every caller of one document.
 */
export async function resolveMainContext(
  session: Session,
  isolatedContext: number,
): Promise<number> {
  const objectGroup = randomUUID();
  const group = { name: objectGroup, released: false };
  const lateEval = lateGroupRelease({}, session, group, (reply) =>
    Boolean((reply as { result?: { objectId?: string } } | undefined)?.result?.objectId),
  );
  const lateResolve = lateGroupRelease({}, session, group);
  try {
    // The isolated context belongs to the exact frame, including same-process
    // children. No DOM-tree search, frame-owner access or injected bridge needed.
    const isolated = await session.sendWith('Runtime.evaluate', lateEval, {
      expression: 'this.document',
      contextId: isolatedContext,
      objectGroup,
      generatePreview: false,
      silent: true,
      disableBreaks: true,
    });
    const source = parseRemoteObjectId(isolated.result.objectId);
    if (source.context !== isolatedContext)
      throw new UnsupportedError('RemoteObjectId context does not match Page.createIsolatedWorld');
    const onNodeGone = wrapNodeGone('Document changed while resolving main context');
    const { node } = await session
      .send('DOM.describeNode', { objectId: isolated.result.objectId! })
      .catch(onNodeGone);
    // Chromium ResolveNode uses the node's owning frame MAIN world when the
    // executionContextId is omitted. Always use that frame's CDP session.
    const { object } = await session
      .sendWith('DOM.resolveNode', lateResolve, { backendNodeId: node.backendNodeId, objectGroup })
      .catch(onNodeGone);
    const main = parseRemoteObjectId(object.objectId);
    if (main.isolate !== source.isolate || main.context === isolatedContext)
      throw new UnsupportedError('DOM.resolveNode did not resolve a distinct main-world context');

    // Verify the inferred context still points at this document before caching
    // it. This read has no user-script side effects and never replays evaluation.
    const probe = await session.sendWith('Runtime.evaluate', lateEval, {
      expression: 'this.document',
      contextId: main.context,
      objectGroup,
      generatePreview: false,
      silent: true,
      disableBreaks: true,
    });
    if (!probe.result.objectId)
      throw new UnsupportedError('Main-world document could not be verified');
    const verified = await session
      .send('DOM.describeNode', { objectId: probe.result.objectId })
      .catch(wrapNodeGone('Document changed while verifying main context'));
    if (verified.node.backendNodeId !== node.backendNodeId)
      throw new UnsupportedError('Resolved execution context belongs to a different document');
    return main.context;
  } finally {
    group.released = true;
    await releaseObjectGroup(session, objectGroup);
  }
}
