import type { VersionedContractV1 } from "./version.ts";
import { readFrameSnapshotV1, type FrameSnapshotV1 } from "./frame-snapshot.ts";

export type RuntimeExecutionMode = "preview" | "export";

export interface RuntimeContextV1 extends VersionedContractV1 {
  readonly sessionId: string;
  readonly executionMode: RuntimeExecutionMode;
  readonly deterministicSeed: number;
  readonly monotonicTimeSeconds: number;
  readonly networkCapability: "none";
  readonly locale?: string;
}

export interface FrameRuntimeContextV1 {
  readonly runtimeContext: RuntimeContextV1;
  readonly frameSnapshot: FrameSnapshotV1;
}

export function activateFrameRuntimeContextV1(
  runtimeContext: RuntimeContextV1,
  frameSnapshot: FrameSnapshotV1,
): FrameRuntimeContextV1 {
  readFrameSnapshotV1(frameSnapshot);
  return Object.freeze({ runtimeContext, frameSnapshot });
}
