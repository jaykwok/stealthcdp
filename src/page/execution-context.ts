import { randomUUID } from 'node:crypto';
import type { Session } from '../protocol/connection.ts';
import { StaleElementError, UnsupportedError } from '../errors.ts';
import { CONTEXT_GONE, isContextGone, isNodeGone } from '../protocol/errors.ts';
import { releaseObjectGroup } from './runtime.ts';

export { isContextGone };

const NON_NUMERIC_OBJECT_ID = Symbol('stealthcdp.nonNumericObjectId');

/** @internal Whether `error` indicates a non-numeric V8 `RemoteObjectId` format. */
export function isNonNumericObjectIdError(error: unknown): boolean {
  return (
    error instanceof UnsupportedError &&
    (error as unknown as Record<symbol, boolean>)[NON_NUMERIC_OBJECT_ID] === true
  );
}

// V8 implementation detail, NOT a CDP guarantee. Check it against an official
// isolated-world ID on every discovery, and fail closed on incompatible engines.
export function parseRemoteObjectId(objectId: string | undefined): {
  isolate: string;
  context: number;
} {
  const match = objectId?.match(/^(-?\d+)\.([1-9]\d*)\.([1-9]\d*)$/);
  const context = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(context) || context > 0x7fffffff) {
    const error = new UnsupportedError(
      'Unsupported Chromium RemoteObjectId format; refusing to enable Runtime as a fallback',
    );
    if (typeof objectId === 'string' && objectId.length > 0 && !/^-?\d+\./.test(objectId)) {
      Object.defineProperty(error, NON_NUMERIC_OBJECT_ID, { value: true });
    }
    throw error;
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

async function resolveMainDocument(
  session: Session,
  isolatedContext: number,
  objectGroup: string,
  staleMessage: string,
  validateIsolated: (objectId: string | undefined) => void,
): Promise<{ isolatedObjectId: string; backendNodeId: number; mainObjectId: string | undefined }> {
  const isolated = await session.send('Runtime.evaluate', {
    expression: 'this.document',
    contextId: isolatedContext,
    objectGroup,
    generatePreview: false,
  });
  validateIsolated(isolated.result.objectId);
  const isolatedObjectId = isolated.result.objectId!;
  const onNodeGone = wrapNodeGone(staleMessage);
  const { node } = await session
    .send('DOM.describeNode', { objectId: isolatedObjectId })
    .catch(onNodeGone);
  // Chromium ResolveNode uses the node's owning frame MAIN world when the
  // executionContextId is omitted. Always use that frame's CDP session.
  const { object } = await session
    .send('DOM.resolveNode', { backendNodeId: node.backendNodeId, objectGroup })
    .catch(onNodeGone);
  return { isolatedObjectId, backendNodeId: node.backendNodeId, mainObjectId: object.objectId };
}

/**
 * @internal Resolves the frame's main-world `Document` handle via `DOM.resolveNode` without
 * parsing `RemoteObjectId` or enabling `Runtime`. Caller owns `objectGroup` cleanup.
 */
export async function resolveMainDocumentObjectId(
  session: Session,
  isolatedContext: number,
  objectGroup: string,
): Promise<string> {
  const { isolatedObjectId, mainObjectId } = await resolveMainDocument(
    session,
    isolatedContext,
    objectGroup,
    'Document changed while resolving main document',
    (objectId) => {
      if (!objectId)
        throw new UnsupportedError('Isolated-world document handle could not be resolved');
    },
  );
  if (!mainObjectId || mainObjectId === isolatedObjectId)
    throw new UnsupportedError('DOM.resolveNode did not resolve a distinct main-world document');
  return mainObjectId;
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
  try {
    // The isolated context belongs to the exact frame, including same-process
    // children. No DOM-tree search, frame-owner access or injected bridge needed.
    let source!: ReturnType<typeof parseRemoteObjectId>;
    const { backendNodeId, mainObjectId } = await resolveMainDocument(
      session,
      isolatedContext,
      objectGroup,
      'Document changed while resolving main context',
      (objectId) => {
        source = parseRemoteObjectId(objectId);
        if (source.context !== isolatedContext)
          throw new UnsupportedError(
            'RemoteObjectId context does not match Page.createIsolatedWorld',
          );
      },
    );
    const main = parseRemoteObjectId(mainObjectId);
    if (main.isolate !== source.isolate || main.context === isolatedContext)
      throw new UnsupportedError('DOM.resolveNode did not resolve a distinct main-world context');

    // Verify the inferred context still points at this document before caching
    // it. This read has no user-script side effects and never replays evaluation.
    const probe = await session.send('Runtime.evaluate', {
      expression: 'this.document',
      contextId: main.context,
      objectGroup,
      generatePreview: false,
    });
    if (!probe.result.objectId)
      throw new UnsupportedError('Main-world document could not be verified');
    const verified = await session
      .send('DOM.describeNode', { objectId: probe.result.objectId })
      .catch(wrapNodeGone('Document changed while verifying main context'));
    if (verified.node.backendNodeId !== backendNodeId)
      throw new UnsupportedError('Resolved execution context belongs to a different document');
    return main.context;
  } finally {
    // Cleanup must still run after caller cancellation; do not reuse its signal.
    await releaseObjectGroup(session, objectGroup);
  }
}
