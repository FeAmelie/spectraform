import type { AudioFeaturesV1 } from "../audio/FeatureExtractor.ts";
import { createAudioControlSnapshotV1 } from "../core/contracts/control-snapshot.ts";
import {
  cancelReviewExport,
  beginReviewExport,
  finalizeReviewExport,
  writeReviewFrame,
  type EncoderInvoker,
  type ExportManifestV1,
} from "../platform/tauri/encoderCommand.ts";
import {
  REVIEW_EXPORT_CONTAINERS,
  validateReviewExportOptions,
  type ReviewExportContainer,
  type ReviewExportOptionsV1,
} from "./EncoderJob.ts";

export const REVIEW_EXPORT_SCHEMA_VERSION = 1 as const;
export const REVIEW_EXPORT_DURATION_SECONDS = 10 as const;
export const REVIEW_EXPORT_RENDERER_REVISION = "spectraform-renderer-v1" as const;
export { REVIEW_EXPORT_CONTAINERS };
export const REVIEW_EXPORT_RESOLUTIONS = [
  { width: 320, height: 180, label: "Draft" },
  { width: 1280, height: 720, label: "720p" },
  { width: 1920, height: 1080, label: "1080p" },
  { width: 3840, height: 2160, label: "2160p" },
] as const;

export type { ExportManifestV1, ReviewExportContainer };

export interface ReviewExportRequestV1 extends ReviewExportOptionsV1 {
  readonly wavHandle: string;
  readonly exportTargetHandle: string;
}

export interface ReviewExportProgress {
  readonly completedFrames: number;
  readonly totalFrames: number;
}

interface FrameRenderer {
  evaluate(
    input: {
      readonly seed: number;
      readonly timeSeconds: number;
      readonly config: {
        readonly width: number;
        readonly height: number;
        readonly colorSpace: "srgb";
      };
    },
    controls: ReturnType<typeof createAudioControlSnapshotV1>,
  ): { readonly frame: { readonly pixels?: { readonly data: readonly number[] } } };
}

export interface ReviewExportDependencies {
  readonly renderGraph: FrameRenderer;
  readonly features: AudioFeaturesV1;
  readonly invoke?: EncoderInvoker;
  readonly onProgress?: (progress: ReviewExportProgress) => void;
}

export class ReviewExportError extends Error {
  constructor(
    readonly code: "invalid_request" | "broker_rejected" | "invalid_response",
    message: string,
  ) {
    super(message);
    this.name = "ReviewExportError";
  }
}

export async function createReviewExport(
  value: unknown,
  dependencies: ReviewExportDependencies,
): Promise<ExportManifestV1> {
  const request = validateReviewExportRequest(value);
  const invoke = dependencies.invoke ?? defaultInvoker();
  const frameCount = REVIEW_EXPORT_DURATION_SECONDS * request.fpsNumerator;
  let jobHandle: string | null = null;

  try {
    const begun = await beginReviewExport(
      {
        schemaVersion: REVIEW_EXPORT_SCHEMA_VERSION,
        wavHandle: request.wavHandle,
        exportTargetHandle: request.exportTargetHandle,
        rendererRevision: REVIEW_EXPORT_RENDERER_REVISION,
        container: request.container,
        width: request.width,
        height: request.height,
        fpsNumerator: request.fpsNumerator,
        fpsDenominator: request.fpsDenominator,
        frameCount,
      },
      invoke,
    );
    if (isRecord(begun) && isOpaqueHandle(begun.jobHandle)) jobHandle = begun.jobHandle;
    if (
      !hasOnlyKeys(begun, ["schemaVersion", "jobHandle", "expectedFrameCount"]) ||
      begun.schemaVersion !== REVIEW_EXPORT_SCHEMA_VERSION ||
      !isOpaqueHandle(begun.jobHandle) ||
      begun.expectedFrameCount !== frameCount
    ) {
      throw new ReviewExportError("invalid_response", "Export broker returned an invalid session");
    }
    jobHandle = begun.jobHandle;
    dependencies.onProgress?.({ completedFrames: 0, totalFrames: frameCount });

    for (let frameIndex = 0; frameIndex < frameCount; frameIndex += 1) {
      const timeSeconds = (frameIndex * request.fpsDenominator) / request.fpsNumerator;
      const controls = createAudioControlSnapshotV1(
        `review-export-${frameIndex}`,
        timeSeconds,
        dependencies.features,
      );
      const rendered = dependencies.renderGraph.evaluate(
        {
          seed: 5,
          timeSeconds,
          config: { width: request.width, height: request.height, colorSpace: "srgb" },
        },
        controls,
      );
      const rgba = rendered.frame.pixels?.data;
      if (!rgba || rgba.length !== request.width * request.height * 4) {
        throw new ReviewExportError("invalid_response", "Renderer returned an invalid RGBA frame");
      }
      const written = await writeReviewFrame(
        { schemaVersion: REVIEW_EXPORT_SCHEMA_VERSION, jobHandle, frameIndex, rgba },
        invoke,
      );
      if (
        !hasOnlyKeys(written, ["schemaVersion", "acceptedFrameIndex", "nextFrameIndex"]) ||
        written.schemaVersion !== REVIEW_EXPORT_SCHEMA_VERSION ||
        written.acceptedFrameIndex !== frameIndex ||
        written.nextFrameIndex !== frameIndex + 1
      ) {
        throw new ReviewExportError("invalid_response", "Export broker broke frame ordering");
      }
      dependencies.onProgress?.({ completedFrames: frameIndex + 1, totalFrames: frameCount });
    }

    const manifest: unknown = await finalizeReviewExport(
      { schemaVersion: REVIEW_EXPORT_SCHEMA_VERSION, jobHandle },
      invoke,
    );
    jobHandle = null;
    return validateManifest(manifest, request, frameCount);
  } catch (error) {
    if (jobHandle !== null) {
      await cancelReviewExport(
        { schemaVersion: REVIEW_EXPORT_SCHEMA_VERSION, jobHandle },
        invoke,
      ).catch(() => undefined);
    }
    if (error instanceof ReviewExportError) throw error;
    throw new ReviewExportError("broker_rejected", errorMessage(error));
  }
}

export function validateReviewExportRequest(value: unknown): ReviewExportRequestV1 {
  if (!isRecord(value)) failRequest("Review export request must be an object");
  const allowed = new Set([
    "optionVersion",
    "container",
    "width",
    "height",
    "fpsNumerator",
    "fpsDenominator",
    "wavHandle",
    "exportTargetHandle",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    failRequest("Review export request contains an unknown field");
  }
  try {
    validateReviewExportOptions({
      optionVersion: value.optionVersion,
      container: value.container,
      width: value.width,
      height: value.height,
      fpsNumerator: value.fpsNumerator,
      fpsDenominator: value.fpsDenominator,
    });
  } catch {
    failRequest("Review export options are invalid");
  }
  if (!isOpaqueHandle(value.wavHandle) || !isOpaqueHandle(value.exportTargetHandle)) {
    failRequest("Review export requires opaque WAV and target handles");
  }
  if (
    !REVIEW_EXPORT_RESOLUTIONS.some(
      ({ width, height }) => width === value.width && height === value.height,
    )
  ) {
    failRequest("Unsupported review resolution");
  }
  return Object.freeze({ ...value }) as unknown as ReviewExportRequestV1;
}

function validateManifest(
  value: unknown,
  request: ReviewExportRequestV1,
  frameCount: number,
): ExportManifestV1 {
  if (
    !hasOnlyKeys(value, [
      "schemaVersion",
      "rendererRevision",
      "container",
      "width",
      "height",
      "fpsNumerator",
      "fpsDenominator",
      "frameCount",
      "verification",
    ]) ||
    !hasOnlyKeys(value.verification, [
      "videoStreams",
      "audioStreams",
      "decodeExitCode",
      "durationErrorSeconds",
      "avStartOffsetSeconds",
      "avEndOffsetSeconds",
      "frameToleranceSeconds",
    ])
  ) {
    throw new ReviewExportError("invalid_response", "Export manifest failed verification");
  }
  const verification = value.verification;
  const oneFrameSeconds = request.fpsDenominator / request.fpsNumerator;
  const timingEpsilon = Number.EPSILON * 16;
  if (
    value.schemaVersion !== REVIEW_EXPORT_SCHEMA_VERSION ||
    value.rendererRevision !== REVIEW_EXPORT_RENDERER_REVISION ||
    value.container !== request.container ||
    value.width !== request.width ||
    value.height !== request.height ||
    value.fpsNumerator !== request.fpsNumerator ||
    value.fpsDenominator !== request.fpsDenominator ||
    value.frameCount !== frameCount ||
    !isNonNegativeInteger(verification.videoStreams) ||
    verification.videoStreams < 1 ||
    !isNonNegativeInteger(verification.audioStreams) ||
    verification.audioStreams < 1 ||
    verification.decodeExitCode !== 0 ||
    !isNonNegativeFinite(verification.durationErrorSeconds) ||
    !isFiniteNumber(verification.avStartOffsetSeconds) ||
    !isFiniteNumber(verification.avEndOffsetSeconds) ||
    !isNonNegativeFinite(verification.frameToleranceSeconds) ||
    verification.frameToleranceSeconds > oneFrameSeconds + timingEpsilon ||
    verification.durationErrorSeconds > oneFrameSeconds + timingEpsilon ||
    Math.abs(verification.avStartOffsetSeconds) > oneFrameSeconds + timingEpsilon ||
    Math.abs(verification.avEndOffsetSeconds) > oneFrameSeconds + timingEpsilon
  ) {
    throw new ReviewExportError("invalid_response", "Export manifest failed verification");
  }
  return Object.freeze({
    ...value,
    verification: Object.freeze({ ...verification }),
  }) as ExportManifestV1;
}

function defaultInvoker(): EncoderInvoker {
  const internals = (
    globalThis as typeof globalThis & { __TAURI_INTERNALS__?: { invoke?: EncoderInvoker } }
  ).__TAURI_INTERNALS__;
  if (typeof internals?.invoke !== "function") {
    throw new ReviewExportError("broker_rejected", "Desktop export bridge is unavailable");
  }
  return internals.invoke.bind(internals);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function hasOnlyKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).every((key) => keys.includes(key));
}
function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
function isNonNegativeFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}
function isNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
function isOpaqueHandle(value: unknown): value is string {
  return typeof value === "string" && value.length >= 3 && !/[\\/\0\r\n]/u.test(value);
}
function failRequest(message: string): never {
  throw new ReviewExportError("invalid_request", message);
}
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
