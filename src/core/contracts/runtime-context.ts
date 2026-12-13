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
  const validated = readFrameSnapshotV1(frameSnapshot);
  const activatedSnapshot: FrameSnapshotV1 = Object.freeze({
    contractVersion: Object.freeze({ ...validated.contractVersion }),
    frameIndex: validated.frameIndex,
    fpsNumerator: validated.fpsNumerator,
    fpsDenominator: validated.fpsDenominator,
    timeNumerator: validated.timeNumerator,
    timeDenominator: validated.timeDenominator,
    timeSeconds: validated.timeSeconds,
    projectSeed: validated.projectSeed,
    projectRevision: validated.projectRevision,
    controlsRevision: validated.controlsRevision,
    viewport: Object.freeze({ ...validated.viewport }),
    controls: Object.freeze({
      contractVersion: Object.freeze({ ...validated.controls.contractVersion }),
      frameId: validated.controls.frameId,
      timeSeconds: validated.controls.timeSeconds,
      values: Object.freeze({ ...validated.controls.values }),
      ...(validated.controls.sourceFrameId === undefined
        ? {}
        : { sourceFrameId: validated.controls.sourceFrameId }),
    }),
  });
  return Object.freeze({ runtimeContext, frameSnapshot: activatedSnapshot });
}
