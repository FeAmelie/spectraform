import { CONTRACT_VERSION_V1, parseV1Contract, type VersionedContractV1 } from "./version.ts";

export const CONTROL_SNAPSHOT_SCHEMA_VERSION = 1 as const;

export const AUDIO_CONTROL_KEYS_V1 = {
  low: "audio.low",
  mid: "audio.mid",
  high: "audio.high",
  rms: "audio.rms",
} as const;

export interface AudioControlFeaturesV1 {
  readonly low: number;
  readonly mid: number;
  readonly high: number;
  readonly rms: number;
}

export type ControlValueV1 = number | boolean | string;

export interface ControlSnapshotV1 extends VersionedContractV1 {
  readonly frameId: string;
  readonly timeSeconds: number;
  readonly values: Readonly<Record<string, ControlValueV1>>;
  readonly sourceFrameId?: string;
}

function readUnitControl(values: Readonly<Record<string, ControlValueV1>>, key: string): number {
  const value = values[key];
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RangeError(`${key} must be a finite number in the inclusive range 0..1`);
  }
  return value;
}

export function readAudioControlFeaturesV1(value: unknown): AudioControlFeaturesV1 {
  const snapshot = parseV1Contract<ControlSnapshotV1>(value, "ControlSnapshot");
  if (typeof snapshot.frameId !== "string" || snapshot.frameId.length === 0) {
    throw new TypeError("ControlSnapshot frameId must be a non-empty string");
  }
  if (!Number.isFinite(snapshot.timeSeconds) || snapshot.timeSeconds < 0) {
    throw new RangeError("ControlSnapshot timeSeconds must be finite and non-negative");
  }
  if (
    typeof snapshot.values !== "object" ||
    snapshot.values === null ||
    Array.isArray(snapshot.values)
  ) {
    throw new TypeError("ControlSnapshot values must be an object");
  }

  return Object.freeze({
    low: readUnitControl(snapshot.values, AUDIO_CONTROL_KEYS_V1.low),
    mid: readUnitControl(snapshot.values, AUDIO_CONTROL_KEYS_V1.mid),
    high: readUnitControl(snapshot.values, AUDIO_CONTROL_KEYS_V1.high),
    rms: readUnitControl(snapshot.values, AUDIO_CONTROL_KEYS_V1.rms),
  });
}

export function createAudioControlSnapshotV1(
  frameId: string,
  timeSeconds: number,
  features: AudioControlFeaturesV1,
): ControlSnapshotV1 {
  const snapshot: ControlSnapshotV1 = {
    contractVersion: CONTRACT_VERSION_V1,
    frameId,
    timeSeconds,
    values: {
      [AUDIO_CONTROL_KEYS_V1.low]: features.low,
      [AUDIO_CONTROL_KEYS_V1.mid]: features.mid,
      [AUDIO_CONTROL_KEYS_V1.high]: features.high,
      [AUDIO_CONTROL_KEYS_V1.rms]: features.rms,
    },
  };
  readAudioControlFeaturesV1(snapshot);
  return Object.freeze(snapshot);
}
