import { sanitizeDownloadFilename } from '../browser/download.ts';
import { writeFileAtomic } from '../fs-utils.ts';
import type { Tab } from '../page/tab.ts';
import type { OpResult } from '../runtime/result.ts';
import {
  expectedFormatForExtension,
  MAX_ARCHIVE_SCREENSHOT_BYTES,
  MAX_INLINE_SCREENSHOT_BYTES,
  parseImageDimensions,
  resolveScreenshotOptions,
  type ResolvedScreenshotOptions,
  type ScreenshotArgs,
  type ScreenshotFormat,
  type ScreenshotPreset,
} from '../runtime/screenshot-options.ts';
import { bounded, type WaitOptions } from '../utils.ts';
import { assertDirectDownloadDest, resolveContainedDownloadDir } from './artifacts.ts';
import type { ToolExecution } from './execution.ts';
import { markedScreenshot, renderMarksLegend, type LegendEntry } from './marks.ts';
import type { McpOpsContext } from './ops/index.ts';
import { EnrichedStepError, resolveUniqueTarget } from './targets.ts';

export {
  expectedFormatForExtension,
  MAX_INLINE_SCREENSHOT_BYTES,
  parseImageDimensions,
  resolveScreenshotOptions,
  type ResolvedScreenshotOptions,
  type ScreenshotArgs,
  type ScreenshotFormat,
  type ScreenshotPreset,
};

interface CapturedScreenshot {
  bytes: Buffer;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  marks?: LegendEntry[];
  truncated?: boolean;
  ref?: string;
  frameId?: string;
}

async function captureScreenshot(
  ops: McpOpsContext,
  tab: Tab,
  tabAlias: string,
  resolved: ResolvedScreenshotOptions,
  waitStep: () => WaitOptions,
  exec: ToolExecution,
  signal: AbortSignal,
): Promise<CapturedScreenshot> {
  const { session } = ops;
  if (resolved.mode === 'marks') {
    const marked = await exec.boundedSignal(
      (marksSignal) =>
        markedScreenshot(
          session,
          tabAlias,
          resolved.marks!,
          {
            scale: resolved.scale,
            maxWidth: resolved.maxWidth ?? null,
            includeFrames: resolved.includeFrames,
          },
          marksSignal,
        ),
      'Screenshot',
      signal,
    );
    return {
      bytes: marked.image,
      mimeType: 'image/png',
      marks: marked.legend,
      truncated: marked.truncated,
    };
  }

  if (resolved.mode === 'ref') {
    const el = session.element(tabAlias, resolved.ref!);
    const shotWait = waitStep();
    const bytes = await bounded(
      el.screenshot({
        format: resolved.format,
        quality: resolved.quality,
        scale: resolved.scale,
        maxWidth: resolved.maxWidth,
        ...shotWait,
      }),
      shotWait,
      'Element screenshot',
    );
    return { bytes, mimeType: resolved.mimeType };
  }

  if (resolved.mode === 'target') {
    const targetRes = await resolveUniqueTarget(
      session,
      tab,
      resolved.frameTarget,
      resolved.target!,
      waitStep(),
    );
    const shotWait = waitStep();
    const bytes = await bounded(
      targetRes.element.screenshot({
        format: resolved.format,
        quality: resolved.quality,
        scale: resolved.scale,
        maxWidth: resolved.maxWidth,
        ...shotWait,
      }),
      shotWait,
      'Element screenshot',
    );
    return {
      bytes,
      mimeType: resolved.mimeType,
      ref: targetRes.ref,
      frameId: targetRes.frameId,
    };
  }

  const fullPage = resolved.mode === 'fullPage';
  const tabShotWait = waitStep();
  const bytes = await bounded(
    tab.screenshot({
      format: resolved.format,
      quality: resolved.quality,
      fullPage,
      scale: resolved.scale,
      maxWidth: resolved.maxWidth,
      ...tabShotWait,
    }),
    tabShotWait,
    'Screenshot',
  );
  return { bytes, mimeType: resolved.mimeType };
}

async function saveScreenshotFile(
  dir: string | undefined,
  readOnly: boolean | undefined,
  name: string,
  bytes: Buffer,
  commit?: {
    signal?: AbortSignal;
    onCommitStart?: (commit: Promise<void>) => void;
  },
): Promise<string> {
  if (!dir || readOnly)
    throw new Error('Saving screenshots requires downloadDir and non-readOnly mode');
  if (!name || sanitizeDownloadFilename(name, '') !== name)
    throw new TypeError('saveAs must be a plain file name');
  const realDir = await resolveContainedDownloadDir(dir, () => commit?.signal?.throwIfAborted());
  const dest = assertDirectDownloadDest(realDir, name, 'saveAs must be a plain file name');
  await writeFileAtomic(dest, bytes, 0o600, commit);
  return name;
}

function buildScreenshotResult(
  tabAlias: string,
  captured: CapturedScreenshot,
  resolved: ResolvedScreenshotOptions,
  savedFile: string | undefined,
): OpResult {
  const dims = parseImageDimensions(captured.bytes, captured.mimeType);
  const baseMeta: Record<string, unknown> = {
    tabId: tabAlias,
    mimeType: captured.mimeType,
    bytes: captured.bytes.byteLength,
    ...(dims ? { width: dims.width, height: dims.height } : {}),
    ...(captured.ref ? { ref: captured.ref } : {}),
    ...(captured.frameId ? { frameId: captured.frameId } : {}),
    ...(captured.marks !== undefined ? { marks: captured.marks } : {}),
    ...(captured.truncated !== undefined ? { truncated: captured.truncated } : {}),
    ...(savedFile ? { savedAs: savedFile } : {}),
    ...(resolved.returnImage ? {} : { returnImage: false }),
  };

  const text =
    captured.marks !== undefined
      ? renderMarksLegend(tabAlias, captured.marks, captured.truncated === true)
      : undefined;

  return {
    isError: false,
    data: baseMeta,
    ...(text !== undefined ? { text } : {}),
    ...(resolved.returnImage
      ? {
          image: {
            data: captured.bytes.toString('base64'),
            mimeType: captured.mimeType,
          },
        }
      : {}),
  };
}

export async function opScreenshot(
  ops: McpOpsContext,
  args: ScreenshotArgs,
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<OpResult> {
  const resolved = resolveScreenshotOptions(args);
  const { session } = ops;
  const config = session.options;
  if (resolved.saveAs) {
    if (ops.effectiveReadOnly) {
      throw new Error('Saving screenshots to disk is disabled in read-only mode');
    }
    if (!config.downloadDir) {
      throw new Error(
        'Saving screenshots requires the host to configure downloadDir (--download-dir)',
      );
    }
    if (sanitizeDownloadFilename(resolved.saveAs, '') !== resolved.saveAs) {
      throw new TypeError(
        'saveAs must be a single safe filename without path separators or reserved characters',
      );
    }
  }
  const tab = await exec.boundedSignal(
    (resolveSignal) => session.resolveTab(args.tabId, resolveSignal),
    'Resolving active tab',
    signal,
  );
  const tabAlias = session.tabAlias(tab.id);
  const waitStep = exec.step(signal);

  const captured = await captureScreenshot(ops, tab, tabAlias, resolved, waitStep, exec, signal);

  if (captured.bytes.byteLength > MAX_ARCHIVE_SCREENSHOT_BYTES) {
    throw new RangeError(
      `Screenshot (${captured.bytes.byteLength} bytes, ${captured.mimeType}) exceeds the ${MAX_ARCHIVE_SCREENSHOT_BYTES}-byte archive limit; lower maxWidth/scale or use format: "jpeg".`,
    );
  }
  if (resolved.returnImage && captured.bytes.byteLength > MAX_INLINE_SCREENSHOT_BYTES) {
    throw new RangeError(
      `Screenshot (${captured.bytes.byteLength} bytes, ${captured.mimeType}) exceeds the ${MAX_INLINE_SCREENSHOT_BYTES}-byte inline limit; use preset: "preview" (jpeg + maxWidth), lower maxWidth/scale, or pass saveAs with returnImage: false.`,
    );
  }

  let savedFile: string | undefined;
  if (resolved.saveAs) {
    let commitStarted = false;
    try {
      savedFile = await exec.boundedSignal(
        (saveSignal) =>
          saveScreenshotFile(
            config.downloadDir,
            ops.effectiveReadOnly,
            resolved.saveAs!,
            captured.bytes,
            {
              signal: saveSignal,
              onCommitStart: (commit) => {
                commitStarted = true;
                session.holdCurrent(commit);
              },
            },
          ),
        'Saving screenshot',
        signal,
      );
    } catch (saveError) {
      if (commitStarted) {
        throw new EnrichedStepError(saveError, {
          retryable: false,
          hint: 'Screenshot file commit already started; inspect the target file before retrying.',
        });
      }
      throw saveError;
    }
  }

  return buildScreenshotResult(tabAlias, captured, resolved, savedFile);
}
