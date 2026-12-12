import type { FfmpegCapability } from "../../export/FfmpegCapability.ts";

export const ENCODER_COMMAND_CONTRACT_VERSION = 1 as const;
export const REVIEW_EXPORT_SCHEMA_VERSION = 1 as const;

export type ReviewContainer = "mp4" | "webm" | "mov";

export interface EncoderCapabilityRequest {
  readonly commandContractVersion: typeof ENCODER_COMMAND_CONTRACT_VERSION;
}

export interface BeginReviewExportRequest {
  readonly schemaVersion: typeof REVIEW_EXPORT_SCHEMA_VERSION;
  readonly wavHandle: string;
  readonly exportTargetHandle: string;
  readonly rendererRevision: string;
  readonly container: ReviewContainer;
  readonly width: number;
  readonly height: number;
  readonly fpsNumerator: number;
  readonly fpsDenominator: number;
  readonly frameCount: number;
}

export interface WriteReviewFrameRequest {
  readonly schemaVersion: typeof REVIEW_EXPORT_SCHEMA_VERSION;
  readonly jobHandle: string;
  readonly frameIndex: number;
  readonly rgba: readonly number[];
}

export interface FinalizeReviewExportRequest {
  readonly schemaVersion: typeof REVIEW_EXPORT_SCHEMA_VERSION;
  readonly jobHandle: string;
}

export type CancelReviewExportRequest = FinalizeReviewExportRequest;

export interface BeginReviewExportResponse {
  readonly schemaVersion: 1;
  readonly jobHandle: string;
  readonly expectedFrameCount: number;
}

export interface WriteReviewFrameResponse {
  readonly schemaVersion: 1;
  readonly acceptedFrameIndex: number;
  readonly nextFrameIndex: number;
}

export interface ExportManifestV1 {
  readonly schemaVersion: 1;
  readonly rendererRevision: string;
  readonly container: ReviewContainer;
  readonly width: number;
  readonly height: number;
  readonly fpsNumerator: number;
  readonly fpsDenominator: number;
  readonly frameCount: number;
  readonly verification: {
    readonly videoStreams: number;
    readonly audioStreams: number;
    readonly decodeExitCode: number;
    readonly durationErrorSeconds: number;
    readonly avStartOffsetSeconds: number;
    readonly avEndOffsetSeconds: number;
    readonly frameToleranceSeconds: number;
  };
}

export type EncoderInvoker = <Result>(
  command: string,
  args: Record<string, unknown>,
) => Promise<Result>;

// Mockable legacy probe; product export performs capability validation only at begin.
export function inspectFfmpegCapability(invoke: EncoderInvoker): Promise<FfmpegCapability> {
  const request: EncoderCapabilityRequest = {
    commandContractVersion: ENCODER_COMMAND_CONTRACT_VERSION,
  };
  return invoke<FfmpegCapability>("inspect_ffmpeg_capability", { request });
}

export function beginReviewExport(
  request: BeginReviewExportRequest,
  invoke: EncoderInvoker,
): Promise<BeginReviewExportResponse> {
  return invoke("begin_review_export_v1", { request });
}

export function writeReviewFrame(
  request: WriteReviewFrameRequest,
  invoke: EncoderInvoker,
): Promise<WriteReviewFrameResponse> {
  return invoke("write_review_frame_v1", { request });
}

export function finalizeReviewExport(
  request: FinalizeReviewExportRequest,
  invoke: EncoderInvoker,
): Promise<ExportManifestV1> {
  return invoke("finalize_review_export_v1", { request });
}

export function cancelReviewExport(
  request: CancelReviewExportRequest,
  invoke: EncoderInvoker,
): Promise<{ readonly schemaVersion: 1; readonly cancelled: boolean }> {
  return invoke("cancel_review_export_v1", { request });
}
