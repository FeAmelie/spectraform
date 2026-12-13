import type { PlaybackClockV1 } from "../../core/contracts/audio-source.ts";
import type { ControlSnapshotV1, ControlValueV1 } from "../../core/contracts/control-snapshot.ts";
import {
  readFrameSnapshotV1,
  type FrameSnapshotV1,
  type FrameViewportV1,
} from "../../core/contracts/frame-snapshot.ts";
import {
  activateFrameRuntimeContextV1,
  type FrameRuntimeContextV1,
  type RuntimeContextV1,
} from "../../core/contracts/runtime-context.ts";
import { CONTRACT_VERSION_V1 } from "../../core/contracts/version.ts";

export interface FrameSnapshotInputV1 {
  readonly fpsNumerator: number;
  readonly fpsDenominator: number;
  readonly projectSeed: number;
  readonly projectRevision: string;
  readonly controlsRevision: string;
  readonly viewport: FrameViewportV1;
  readonly controls: ControlSnapshotV1;
}

function greatestCommonDivisor(left: number, right: number): number {
  let a = Math.abs(left);
  let b = Math.abs(right);
  while (b !== 0) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a;
}

function rationalFromSeconds(seconds: number): readonly [number, number] {
  if (!Number.isFinite(seconds) || seconds < 0) {
    throw new RangeError("PlaybackClock positionSeconds must be finite and non-negative");
  }

  const denominator = 1_000_000_000;
  const numerator = Math.round(seconds * denominator);
  if (!Number.isSafeInteger(numerator) || !Number.isSafeInteger(denominator)) {
    throw new RangeError("PlaybackClock positionSeconds cannot be represented as a safe rational");
  }
  const divisor = greatestCommonDivisor(numerator, denominator);
  return [numerator / divisor, denominator / divisor] as const;
}

function immutableControls(controls: ControlSnapshotV1, timeSeconds: number): ControlSnapshotV1 {
  const values = Object.freeze({ ...controls.values }) as Readonly<Record<string, ControlValueV1>>;
  return Object.freeze({
    ...controls,
    contractVersion: Object.freeze({ ...controls.contractVersion }),
    timeSeconds,
    values,
  });
}

function createSnapshot(
  input: FrameSnapshotInputV1,
  frameIndex: number,
  timeNumerator: number,
  timeDenominator: number,
  requiredControlKeys: readonly string[],
): FrameSnapshotV1 {
  const timeSeconds = timeNumerator / timeDenominator;
  const controls = immutableControls(input.controls, timeSeconds);
  const snapshot: FrameSnapshotV1 = Object.freeze({
    contractVersion: CONTRACT_VERSION_V1,
    frameIndex,
    fpsNumerator: input.fpsNumerator,
    fpsDenominator: input.fpsDenominator,
    timeNumerator,
    timeDenominator,
    timeSeconds,
    projectSeed: input.projectSeed,
    projectRevision: input.projectRevision,
    controlsRevision: input.controlsRevision,
    viewport: Object.freeze({ ...input.viewport }),
    controls,
  });
  readFrameSnapshotV1(snapshot, requiredControlKeys);
  return snapshot;
}

export class FrameSnapshotFactory {
  readonly #playbackClock: PlaybackClockV1;
  readonly #requiredControlKeys: readonly string[];

  constructor(playbackClock: PlaybackClockV1, requiredControlKeys: readonly string[] = []) {
    this.#playbackClock = playbackClock;
    this.#requiredControlKeys = Object.freeze([...requiredControlKeys]);
  }

  createPreview(input: FrameSnapshotInputV1): FrameSnapshotV1 {
    const [timeNumerator, timeDenominator] = rationalFromSeconds(
      this.#playbackClock.positionSeconds,
    );
    const frameIndex = Math.floor(
      (timeNumerator * input.fpsNumerator) / (timeDenominator * input.fpsDenominator),
    );
    return createSnapshot(
      input,
      frameIndex,
      timeNumerator,
      timeDenominator,
      this.#requiredControlKeys,
    );
  }

  createExport(frameIndex: number, input: FrameSnapshotInputV1): FrameSnapshotV1 {
    return createSnapshot(
      input,
      frameIndex,
      frameIndex * input.fpsDenominator,
      input.fpsNumerator,
      this.#requiredControlKeys,
    );
  }

  activatePreview(
    runtimeContext: RuntimeContextV1,
    input: FrameSnapshotInputV1,
  ): FrameRuntimeContextV1 {
    return activateFrameRuntimeContextV1(runtimeContext, this.createPreview(input));
  }

  activateExport(
    runtimeContext: RuntimeContextV1,
    frameIndex: number,
    input: FrameSnapshotInputV1,
  ): FrameRuntimeContextV1 {
    return activateFrameRuntimeContextV1(runtimeContext, this.createExport(frameIndex, input));
  }
}
