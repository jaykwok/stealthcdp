import { createHash } from 'node:crypto';
import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Element } from '../../dom/element.ts';
import { StaleElementError, TimeoutError } from '../../errors.ts';
import type { Frame } from '../../page/frames.ts';
import type { Tab } from '../../page/tab.ts';
import type { WaitOptions } from '../../utils.ts';
import { EvaluatePreflightError, evaluateScript, MAX_SAVE_RESULT_LENGTH } from '../evaluate.ts';
import { DispatchLedger, type ToolExecution } from '../execution.ts';
import { DownloadWaitTimeoutError, type FrameLocator, type FrameTarget } from '../policy.ts';
import {
  ArtifactSaveError,
  MAX_STREAM_ARTIFACT_BYTES,
  resolveScriptFile,
  saveArtifactStream,
  saveEvaluateArtifact,
  validateSaveArtifactOptions,
  type SaveArtifactOptions,
} from '../scripts.ts';
import { assertDocumentPin, captureDocumentPin, validateFrameTarget } from '../targets.ts';
import {
  normalizeSnapshotArg,
  result,
  toolError,
  type McpOpsContext,
  type NormalizedSnapshotRequest,
  type SnapshotArg,
} from './schemas.ts';
import { attachSnapshot } from './snapshot.ts';

export interface EvaluateArgs {
  tabId?: string;
  frameId?: string;
  frame?: FrameLocator;
  ref?: string;
  script?: string;
  scriptFile?: string;
  arg: unknown;
  world: 'isolated' | 'main';
  concurrency?: 'serial' | 'parallel';
  saveAs?: SaveArtifactOptions;
  snapshot?: SnapshotArg;
  allowInline: boolean;
}

export interface ValidatedEvaluateArgs {
  readonly frameTarget: FrameTarget;
  readonly snapReq: NormalizedSnapshotRequest;
}

export function validateEvaluateArgs(
  ops: Pick<McpOpsContext, 'effectiveReadOnly' | 'session'>,
  args: Pick<
    EvaluateArgs,
    | 'frameId'
    | 'frame'
    | 'ref'
    | 'snapshot'
    | 'allowInline'
    | 'script'
    | 'scriptFile'
    | 'saveAs'
    | 'concurrency'
  >,
): ValidatedEvaluateArgs {
  if (ops.effectiveReadOnly) {
    throw new Error('Script evaluation is disabled in read-only / inspect mode');
  }
  const frameTarget = validateFrameTarget(args.frameId, args.frame, 'frame');
  const snapReq = normalizeSnapshotArg(args.snapshot, 'snapshot');
  if (args.allowInline) {
    if ((args.script === undefined) === (args.scriptFile === undefined)) {
      throw new TypeError('Provide exactly one of "script" or "scriptFile"');
    }
    if (args.concurrency === 'parallel') {
      throw new TypeError('concurrency="parallel" is only supported by browser_run_script');
    }
  } else if (args.scriptFile === undefined) {
    throw new TypeError('"scriptFile" is required');
  }
  if (args.concurrency === 'parallel') {
    if (args.ref !== undefined) {
      throw new TypeError('concurrency="parallel" cannot be combined with ref');
    }
    if (snapReq.enabled) {
      throw new TypeError('concurrency="parallel" cannot be combined with snapshot');
    }
  }
  if (args.saveAs) {
    validateSaveArtifactOptions(
      ops.session.options.downloadDir,
      ops.effectiveReadOnly,
      args.saveAs,
    );
  }
  return { frameTarget, snapReq };
}

export async function opEvaluate(
  ops: McpOpsContext,
  args: EvaluateArgs,
  signal: AbortSignal,
  exec: ToolExecution,
  validated?: ValidatedEvaluateArgs,
): Promise<CallToolResult> {
  const { session, guardAction } = ops;
  const config = session.options;
  const ledger = new DispatchLedger();
  let source: string;
  let tab: Tab;
  let tabAlias: string;
  let element: Element | undefined;
  let frame: Frame;
  let framePin!: ReturnType<typeof captureDocumentPin>;
  let evalSlice!: WaitOptions;
  let snapReq!: NormalizedSnapshotRequest;
  try {
    const pre = validated ?? validateEvaluateArgs(ops, args);
    const { frameTarget } = pre;
    snapReq = pre.snapReq;

    exec.remaining(signal);
    if (args.scriptFile !== undefined) {
      source = await exec.boundedSignal(
        (readSignal) =>
          resolveScriptFile(
            config.scriptDir,
            args.scriptFile!,
            [config.downloadDir, config.stateDir],
            { signal: readSignal },
          ),
        'Reading scriptFile',
        signal,
      );
    } else {
      source = args.script!;
    }
    const scriptSha256 = createHash('sha256').update(source, 'utf8').digest('hex');

    tab = await exec.boundedSignal(
      (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
      'Resolving active tab',
      signal,
    );
    tabAlias = session.tabAlias(tab.id);
    element = args.ref ? session.element(tabAlias, args.ref) : undefined;
    const explicitFrame =
      frameTarget.frameId !== undefined || frameTarget.frame !== undefined
        ? session.resolveFrameTarget(tabAlias, frameTarget)
        : undefined;
    if (element && explicitFrame && element.frame.id !== explicitFrame.id) {
      throw new StaleElementError('ref belongs to a different frame');
    }
    frame = element?.frame ?? explicitFrame ?? session.frame(tabAlias, undefined);
    framePin = captureDocumentPin(frame, frameTarget);
    await exec.guard(
      guardAction,
      {
        action: 'evaluate',
        tabId: tabAlias,
        tab,
        ...(element ? { element } : {}),
        args: { ...args, scriptSha256 },
      },
      signal,
    );
    element?.assertValid();
    assertDocumentPin(session, tab, framePin, 'evaluate');
    evalSlice = exec.remaining(signal);
  } catch (preflightError) {
    return toolError(preflightError, {
      failedPhase: 'preflight',
      scriptCompleted: false,
    });
  }

  const evalMutation = session.beginTabMutation(tab);
  let evaluated;
  try {
    evaluated = await evaluateScript(frame, source, args.arg, {
      world: args.world,
      timeout: evalSlice.timeout!,
      signal: evalSlice.signal!,
      element,
      ledger,
      beforeDispatch: () => {
        exec.remaining(signal);
        element?.assertValid();
        assertDocumentPin(session, tab, framePin, 'evaluate');
      },
      ...(args.saveAs
        ? {
            maxResultLength: MAX_SAVE_RESULT_LENGTH,
            acceptBinary: true,
            streamBinary: {
              maxBytes: MAX_STREAM_ARTIFACT_BYTES,
              saveStream: (meta, pump, assertCurrent) =>
                exec.boundedSignal(
                  (saveSignal) =>
                    saveArtifactStream(
                      config.downloadDir,
                      ops.effectiveReadOnly,
                      args.saveAs!,
                      meta,
                      async (writeChunk) =>
                        pump(async (chunk) => {
                          saveSignal.throwIfAborted();
                          await writeChunk(chunk);
                          saveSignal.throwIfAborted();
                        }),
                      MAX_STREAM_ARTIFACT_BYTES,
                      () => {
                        saveSignal.throwIfAborted();
                        assertCurrent();
                      },
                      (commit) => session.holdCurrent(commit),
                    ),
                  'Saving streamed artifact',
                  signal,
                ),
            },
          }
        : {}),
    });
  } catch (evalError) {
    if (evalError instanceof EvaluatePreflightError) {
      return toolError(evalError.cause ?? evalError, {
        failedPhase: 'preflight',
        scriptCompleted: false,
      });
    }
    if (evalError instanceof ArtifactSaveError) {
      return toolError(evalError.cause ?? evalError, {
        ...ledger.errorFields(),
        failedPhase: 'save',
        scriptCompleted: true,
        retryable: false,
        hint: 'Script completed, but saving the artifact failed; inspect downloadDir or retry with a different saveAs name.',
      });
    }
    return toolError(evalError, {
      ...ledger.errorFields(),
      failedPhase: 'exec',
      retryable: false,
      ...(evalError instanceof TimeoutError
        ? {
            hint: 'Script execution timed out after dispatch; inspect page or backend state before retrying to avoid duplicate side effects.',
          }
        : {}),
    });
  } finally {
    evalMutation.end();
  }

  let payload: Record<string, unknown>;
  if (args.saveAs) {
    if (evaluated.type === 'streamed') {
      payload = { saved: true, tabId: tabAlias, ...evaluated.artifact };
    } else {
      try {
        const saved = await exec.boundedSignal(
          (saveSignal) =>
            saveEvaluateArtifact(
              config.downloadDir,
              ops.effectiveReadOnly,
              evaluated,
              args.saveAs!,
              {
                signal: saveSignal,
                onCommitStart: (commit) => session.holdCurrent(commit),
              },
            ),
          'Saving evaluated artifact',
          signal,
        );
        payload = { saved: true, tabId: tabAlias, ...saved };
      } catch (saveError) {
        return toolError(saveError, {
          ...ledger.errorFields(),
          failedPhase: 'save',
          scriptCompleted: true,
          retryable: false,
          hint: 'Script completed, but saving the artifact failed; inspect downloadDir or retry with a different saveAs name.',
        });
      }
    }
  } else {
    payload = evaluated as Record<string, unknown>;
  }
  if (!snapReq.enabled) return result(payload);
  if (tab.closed) {
    return result({ ...payload, tabClosed: true, snapshotSkipped: 'tabClosed' });
  }
  const openDialog = session.dialog(tab.id);
  if (openDialog) {
    return result({ ...payload, dialog: openDialog, snapshotSkipped: 'dialog' });
  }
  return attachSnapshot(ops, tab, payload, {
    snapshot: snapReq,
    preferredFrame: frame !== tab.mainFrame ? frame : undefined,
    waitStep: exec.step(signal),
  });
}

export interface DownloadsArgs {
  action: 'list' | 'wait' | 'get';
  tabId?: string;
  after?: number;
  filter?: string;
  id?: string;
}

export function validateDownloadsArgs(args: DownloadsArgs): void {
  if (args.action === 'get') {
    if (args.tabId !== undefined) {
      throw new TypeError(
        'downloads action="get" does not accept tabId; download lookup by id is global',
      );
    }
    if (!args.id) {
      throw new TypeError('downloads action="get" requires id (guid or sequence)');
    }
  }
}

export async function opDownloads(
  ops: McpOpsContext,
  args: DownloadsArgs,
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
  validateDownloadsArgs(args);
  const { session } = ops;
  if (args.action === 'list') {
    const resolvedTabId = args.tabId
      ? session.tabAlias(
          (
            await exec.boundedSignal(
              (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
              'Resolving active tab',
              signal,
            )
          ).id,
        )
      : undefined;
    return result({
      downloads: session.downloadList({
        ...(resolvedTabId ? { tabId: resolvedTabId } : {}),
        ...(args.filter ? { filter: args.filter } : {}),
      }),
      latestSequence: session.latestDownload,
    });
  }
  if (args.action === 'get') {
    const entry = session.getDownload(args.id!);
    if (!entry) throw new Error(`Unknown download: ${args.id}`);
    return result({ download: entry });
  }
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  try {
    const entry = await session.waitForDownload(
      session.tabAlias(tab.id),
      args.after,
      exec.remaining(signal),
      { ...(args.filter ? { filter: args.filter } : {}) },
    );
    return result({ download: entry });
  } catch (error) {
    if (error instanceof DownloadWaitTimeoutError) {
      return toolError(error, {
        failedPhase: error.phase,
        retryable: true,
        ...(error.download ? { download: error.download } : {}),
        hint:
          error.phase === 'in_progress'
            ? 'Download has already started; retry browser_downloads(action="wait") to continue waiting without re-triggering the download.'
            : 'No matching download started yet; retry browser_downloads(action="wait") or verify the download trigger.',
      });
    }
    throw error;
  }
}
