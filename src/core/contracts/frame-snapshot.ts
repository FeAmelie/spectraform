import type { ControlSnapshotV1, ControlValueV1 } from "./control-snapshot.ts";
import { parseV1Contract, type VersionedContractV1 } from "./version.ts";

export interface FrameViewportV1 {
  readonly width: number;
  readonly height: number;
}

export interface FrameSnapshotV1 extends VersionedContractV1 {
  readonly frameIndex: number;
  readonly fpsNumerator: number;
  readonly fpsDenominator: number;
  readonly timeNumerator: number;
  readonly timeDenominator: number;
  readonly timeSeconds: number;
  readonly projectSeed: number;
  readonly projectRevision: string;
  readonly controlsRevision: string;
  readonly viewport: FrameViewportV1;
  readonly controls: ControlSnapshotV1;
}

const FRAME_SNAPSHOT_KEYS = new Set([
  "contractVersion",
  "frameIndex",
  "fpsNumerator",
  "fpsDenominator",
  "timeNumerator",
  "timeDenominator",
  "timeSeconds",
  "projectSeed",
  "projectRevision",
  "controlsRevision",
  "viewport",
  "controls",
]);
const VIEWPORT_KEYS = new Set(["width", "height"]);
const CONTROL_SNAPSHOT_KEYS = new Set([
  "contractVersion",
  "frameId",
  "timeSeconds",
  "values",
  "sourceFrameId",
]);
const CONTRACT_VERSION_KEYS = new Set(["major", "minor"]);

function assertObject(value: unknown, label: string): asserts value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
}

function assertExactKeys(value: object, allowed: ReadonlySet<string>, label: string): void {
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError(`${label} must be a plain object`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string" || !allowed.has(key)) {
      throw new TypeError(`${label} field ${String(key)} is not allowed`);
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !descriptor.enumerable || !("value" in descriptor)) {
      throw new TypeError(`${label} field ${key} must be an enumerable data property`);
    }
  }
}

function finiteNonNegative(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be finite and non-negative`);
  }
  return value;
}

function positiveSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
  return value;
}

function nonNegativeSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function nonEmptyRevision(value: string, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${label} must be a non-empty revision`);
  }
  return value;
}

function readControlValues(value: unknown): Readonly<Record<string, ControlValueV1>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("FrameSnapshot controls.values must be an object");
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    throw new TypeError("FrameSnapshot controls.values must be a plain object");
  }

  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") {
      throw new TypeError(`FrameSnapshot control key ${String(key)} must be a string`);
    }
    if (key.length === 0) throw new TypeError("FrameSnapshot control keys must be non-empty");
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) {
      throw new TypeError(`FrameSnapshot control ${key} must be a data property`);
    }
    const control = descriptor.value as unknown;
    if (
      (typeof control !== "number" || !Number.isFinite(control)) &&
      typeof control !== "boolean" &&
      typeof control !== "string"
    ) {
      throw new TypeError(`FrameSnapshot control ${key} must be a finite scalar value`);
    }
    if (!descriptor.enumerable) {
      throw new TypeError(`FrameSnapshot control ${key} must be enumerable`);
    }
  }

  return value as Readonly<Record<string, ControlValueV1>>;
}

export function readFrameSnapshotV1(
  value: unknown,
  requiredControlKeys: readonly string[] = [],
): FrameSnapshotV1 {
  assertObject(value, "FrameSnapshot");
  assertExactKeys(value, FRAME_SNAPSHOT_KEYS, "FrameSnapshot");
  const shapedSnapshot = value as FrameSnapshotV1;
  assertObject(shapedSnapshot.contractVersion, "FrameSnapshot contractVersion");
  assertExactKeys(
    shapedSnapshot.contractVersion,
    CONTRACT_VERSION_KEYS,
    "FrameSnapshot contractVersion",
  );
  const snapshot = parseV1Contract<FrameSnapshotV1>(shapedSnapshot, "FrameSnapshot");
  nonNegativeSafeInteger(snapshot.frameIndex, "FrameSnapshot frameIndex");
  positiveSafeInteger(snapshot.fpsNumerator, "FrameSnapshot fpsNumerator");
  positiveSafeInteger(snapshot.fpsDenominator, "FrameSnapshot fpsDenominator");
  nonNegativeSafeInteger(snapshot.timeNumerator, "FrameSnapshot timeNumerator");
  positiveSafeInteger(snapshot.timeDenominator, "FrameSnapshot timeDenominator");
  finiteNonNegative(snapshot.timeSeconds, "FrameSnapshot timeSeconds");
  nonNegativeSafeInteger(snapshot.projectSeed, "FrameSnapshot projectSeed");
  nonEmptyRevision(snapshot.projectRevision, "FrameSnapshot projectRevision");
  nonEmptyRevision(snapshot.controlsRevision, "FrameSnapshot controlsRevision");

  const exactTimeSeconds = snapshot.timeNumerator / snapshot.timeDenominator;
  if (!Number.isFinite(exactTimeSeconds) || !Object.is(snapshot.timeSeconds, exactTimeSeconds)) {
    throw new RangeError("FrameSnapshot rational time is inconsistent with timeSeconds");
  }

  assertObject(snapshot.viewport, "FrameSnapshot viewport");
  assertExactKeys(snapshot.viewport, VIEWPORT_KEYS, "FrameSnapshot viewport");
  positiveSafeInteger(snapshot.viewport.width, "FrameSnapshot viewport.width");
  positiveSafeInteger(snapshot.viewport.height, "FrameSnapshot viewport.height");

  assertObject(snapshot.controls, "FrameSnapshot controls");
  assertExactKeys(snapshot.controls, CONTROL_SNAPSHOT_KEYS, "FrameSnapshot controls");
  assertObject(snapshot.controls.contractVersion, "FrameSnapshot controls.contractVersion");
  assertExactKeys(
    snapshot.controls.contractVersion,
    CONTRACT_VERSION_KEYS,
    "FrameSnapshot controls.contractVersion",
  );
  const controls = parseV1Contract<ControlSnapshotV1>(snapshot.controls, "FrameSnapshot controls");
  if (typeof controls.frameId !== "string" || controls.frameId.length === 0) {
    throw new TypeError("FrameSnapshot controls.frameId must be a non-empty string");
  }
  if (
    controls.sourceFrameId !== undefined &&
    (typeof controls.sourceFrameId !== "string" || controls.sourceFrameId.length === 0)
  ) {
    throw new TypeError("FrameSnapshot controls.sourceFrameId must be a non-empty string");
  }
  finiteNonNegative(controls.timeSeconds, "FrameSnapshot controls.timeSeconds");
  if (!Object.is(controls.timeSeconds, snapshot.timeSeconds)) {
    throw new RangeError("FrameSnapshot controls time must match rational frame time");
  }
  const values = readControlValues(controls.values);
  for (const key of requiredControlKeys) {
    if (!Object.hasOwn(values, key)) {
      throw new TypeError(`FrameSnapshot is missing required control ${key}`);
    }
  }

  return snapshot;
}

export function deriveFrameSubSeedV1(projectSeed: number, ...stableIds: readonly string[]): number {
  nonNegativeSafeInteger(projectSeed, "projectSeed");
  if (stableIds.length === 0 || stableIds.some((id) => id.length === 0)) {
    throw new TypeError("At least one non-empty stable ID is required");
  }

  let hash = 0x811c_9dc5;
  const identity = `${projectSeed}:${stableIds.map((id) => `${id.length}:${id}`).join("|")}`;
  for (let index = 0; index < identity.length; index += 1) {
    hash ^= identity.charCodeAt(index);
    hash = Math.imul(hash, 0x0100_0193) >>> 0;
  }
  return hash;
}
