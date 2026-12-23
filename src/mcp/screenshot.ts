import { extname } from 'node:path';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { sanitizeDownloadFilename } from '../browser/download.ts';
import { writeFileAtomic } from '../fs-utils.ts';
import type { Tab } from '../page/tab.ts';
import { bounded, type WaitOptions } from '../utils.ts';
import { assertDirectDownloadDest, resolveContainedDownloadDir } from './artifacts.ts';
import type { ToolExecution } from './execution.ts';
import { markedScreenshot, renderMarksLegend, type LegendEntry } from './marks.ts';
import type { McpOpsContext } from './ops/index.ts';
import type { FrameTarget } from './policy.ts';
import {
  EnrichedStepError,
  hasExplicitFrameTarget,
  normalizeLocator,
  resolveUniqueTarget,
  validateFrameTarget,
  type FrameLocatorInput,
  type LocatorInput,
  type NormalizedLocator,
} from './targets.ts';

export type ScreenshotPreset = 'preview' | 'original';
export type ScreenshotFormat = 'png' | 'jpeg' | 'webp';

/** Maximum raw image bytes allowed for inline base64 tool responses (~6 MB base64, safely under 8 MiB socket cap). */
export const MAX_INLINE_SCREENSHOT_BYTES = 4_500_000;
/** Maximum raw image bytes allowed for disk-only (`returnImage: false`) archive screenshots. */
const MAX_ARCHIVE_SCREENSHOT_BYTES = 32_000_000;
/** Default max width (in image pixels) applied by the `preview` preset when `scale`/`maxWidth` are omitted. */
const DEFAULT_PREVIEW_MAX_WIDTH = 1280;
/** Default compression quality applied to lossy (`jpeg`/`webp`) captures under the `preview` preset. */
const DEFAULT_PREVIEW_QUALITY = 80;

export interface ScreenshotArgs {
  tabId?: string;
  preset?: ScreenshotPreset;
  ref?: string;
  target?: LocatorInput;
  frameId?: string;
  frame?: FrameLocatorInput;
  fullPage: boolean;
  marks?: 'interactive' | 'all';
  includeFrames: boolean;
  format?: ScreenshotFormat;
  quality?: number;
  scale?: number;
  maxWidth?: number;
  saveAs?: string;
  returnImage?: boolean;
}

export interface ResolvedScreenshotOptions {
  preset: ScreenshotPreset;
  mode: 'viewport' | 'fullPage' | 'ref' | 'target' | 'marks';
  ref?: string;
  target?: NormalizedLocator;
  frameTarget: FrameTarget;
  marks?: 'interactive' | 'all';
  includeFrames: boolean;
  format: ScreenshotFormat;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  quality?: number;
  scale?: number;
  maxWidth?: number;
  saveAs?: string;
  returnImage: boolean;
}

/** Returns the image format implied by a known image file extension, or `undefined` otherwise. */
export function expectedFormatForExtension(filename: string): ScreenshotFormat | undefined {
  switch (extname(filename).toLowerCase()) {
    case '.png':
      return 'png';
    case '.jpg':
    case '.jpeg':
      return 'jpeg';
    case '.webp':
      return 'webp';
    default:
      return undefined;
  }
}

function mimeTypeForFormat(format: ScreenshotFormat): 'image/png' | 'image/jpeg' | 'image/webp' {
  if (format === 'jpeg') return 'image/jpeg';
  if (format === 'webp') return 'image/webp';
  return 'image/png';
}

/** Pure zero-dependency header parser returning pixel dimensions for PNG, JPEG, or WebP buffers. */
export function parseImageDimensions(
  bytes: Buffer,
  mimeType: string,
): { width: number; height: number } | undefined {
  if (mimeType === 'image/png') {
    if (
      bytes.length >= 24 &&
      bytes[0] === 0x89 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x4e &&
      bytes[3] === 0x47 &&
      bytes[12] === 0x49 &&
      bytes[13] === 0x48 &&
      bytes[14] === 0x44 &&
      bytes[15] === 0x52
    ) {
      const width = bytes.readUInt32BE(16);
      const height = bytes.readUInt32BE(20);
      if (width > 0 && height > 0) return { width, height };
    }
    return undefined;
  }

  if (mimeType === 'image/jpeg') {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
    let offset = 2;
    while (offset < bytes.length) {
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) break;
      const marker = bytes[offset++]!;
      if (marker === 0xd9 || marker === 0xda) break; // EOI / SOS
      if ((marker >= 0xd0 && marker <= 0xd8) || marker === 0x01) continue;
      if (offset + 2 > bytes.length) break;
      const segLen = bytes.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > bytes.length) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && segLen >= 7) {
        const height = bytes.readUInt16BE(offset + 3);
        const width = bytes.readUInt16BE(offset + 5);
        if (width > 0 && height > 0) return { width, height };
        return undefined;
      }
      offset += segLen;
    }
    return undefined;
  }

  if (mimeType === 'image/webp') {
    if (
      bytes.length < 16 ||
      bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.toString('ascii', 8, 12) !== 'WEBP'
    ) {
      return undefined;
    }
    const chunk = bytes.toString('ascii', 12, 16);
    if (chunk === 'VP8X' && bytes.length >= 30) {
      const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
      const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
      if (width > 0 && height > 0) return { width, height };
    } else if (
      chunk === 'VP8 ' &&
      bytes.length >= 30 &&
      bytes[23] === 0x9d &&
      bytes[24] === 0x01 &&
      bytes[25] === 0x2a
    ) {
      const width = bytes.readUInt16LE(26) & 0x3fff;
      const height = bytes.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { width, height };
    } else if (chunk === 'VP8L' && bytes.length >= 25 && bytes[20] === 0x2f) {
      const bits = bytes.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { width, height };
    }
  }
  return undefined;
}

/** Validates and resolves `browser_screenshot` arguments into deterministic capture options. */
export function resolveScreenshotOptions(
  args: ScreenshotArgs,
  options?: { fileLabel?: string },
): ResolvedScreenshotOptions {
  const preset: ScreenshotPreset = args.preset ?? 'preview';
  const returnImage = args.returnImage ?? true;
  if (!returnImage && !args.saveAs) {
    throw new TypeError('"returnImage: false" requires "saveAs"');
  }
  const frameTarget = validateFrameTarget(args.frameId, args.frame, 'browser_screenshot');
  if (hasExplicitFrameTarget(frameTarget) && !args.target) {
    throw new TypeError('"frameId" and "frame" apply only with "target" in browser_screenshot');
  }
  const normalizedTarget = args.target
    ? normalizeLocator(args.target, 'browser_screenshot.target')
    : undefined;
  if (args.ref && normalizedTarget) {
    throw new TypeError('Specify either "ref" or "target", not both');
  }
  if (args.includeFrames && !args.marks) {
    throw new TypeError('"includeFrames" applies only when "marks" is set');
  }
  if (args.scale !== undefined && args.maxWidth !== undefined) {
    throw new TypeError('"maxWidth" cannot be combined with "scale"');
  }
  if (args.marks) {
    if (args.ref || normalizedTarget || args.fullPage) {
      throw new TypeError('"marks" cannot be combined with "ref", "target", or "fullPage"');
    }
  } else if (args.fullPage && (args.ref || normalizedTarget)) {
    throw new TypeError('Cannot combine "fullPage" with "ref" or "target"');
  }

  const fileLabel = options?.fileLabel ?? '"saveAs"';
  const extFormat = args.saveAs ? expectedFormatForExtension(args.saveAs) : undefined;
  let format: ScreenshotFormat;
  if (args.marks) {
    if (args.format !== undefined && args.format !== 'png') {
      throw new TypeError('"marks" screenshots only support format: "png"');
    }
    if (extFormat !== undefined && extFormat !== 'png') {
      throw new TypeError(
        `${fileLabel} extension for "${args.saveAs}" conflicts with "marks" (which requires format: "png")`,
      );
    }
    format = 'png';
  } else if (args.format !== undefined) {
    if (extFormat !== undefined && extFormat !== args.format) {
      throw new TypeError(
        `${fileLabel} extension for "${args.saveAs}" conflicts with format "${args.format}"`,
      );
    }
    format = args.format;
  } else if (extFormat !== undefined) {
    format = extFormat;
  } else {
    format = preset === 'preview' ? 'jpeg' : 'png';
  }

  if (args.quality !== undefined && format === 'png') {
    throw new TypeError('"quality" applies only to "jpeg" and "webp" screenshots');
  }
  const quality =
    args.quality !== undefined
      ? args.quality
      : preset === 'preview' && (format === 'jpeg' || format === 'webp')
        ? DEFAULT_PREVIEW_QUALITY
        : undefined;

  const scale = args.scale;
  const maxWidth =
    scale !== undefined
      ? undefined
      : args.maxWidth !== undefined
        ? args.maxWidth
        : preset === 'preview'
          ? DEFAULT_PREVIEW_MAX_WIDTH
          : undefined;

  const mode: ResolvedScreenshotOptions['mode'] = args.marks
    ? 'marks'
    : args.ref
      ? 'ref'
      : normalizedTarget
        ? 'target'
        : args.fullPage
          ? 'fullPage'
          : 'viewport';

  return {
    preset,
    mode,
    ...(args.ref ? { ref: args.ref } : {}),
    ...(normalizedTarget ? { target: normalizedTarget } : {}),
    frameTarget,
    ...(args.marks ? { marks: args.marks } : {}),
    includeFrames: args.includeFrames,
    format,
    mimeType: mimeTypeForFormat(format),
    ...(quality !== undefined ? { quality } : {}),
    ...(scale !== undefined ? { scale } : {}),
    ...(maxWidth !== undefined ? { maxWidth } : {}),
    ...(args.saveAs ? { saveAs: args.saveAs } : {}),
    returnImage,
  };
}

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
): CallToolResult {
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
      : JSON.stringify(baseMeta);

  return {
    content: [
      ...(resolved.returnImage
        ? [
            {
              type: 'image' as const,
              data: captured.bytes.toString('base64'),
              mimeType: captured.mimeType,
            },
          ]
        : []),
      { type: 'text' as const, text },
    ],
    structuredContent: baseMeta,
  };
}

export async function opScreenshot(
  ops: McpOpsContext,
  args: ScreenshotArgs,
  signal: AbortSignal,
  exec: ToolExecution,
): Promise<CallToolResult> {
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
