import type { AudioControlFeaturesV1 } from "../core/contracts/control-snapshot.ts";

export interface SliceRoleValuesV1 {
  readonly low: number;
  readonly mid: number;
  readonly high: number;
}

export interface SliceMappingStateV1 {
  readonly overallMask: number;
  readonly roles: SliceRoleValuesV1;
}

export const SLICE_MAPPING_BOUNDS_V1 = Object.freeze({ min: 0, max: 1 });
export const SLICE_MAPPING_RELEASE_MS = 100;

const ZERO_STATE: SliceMappingStateV1 = Object.freeze({
  overallMask: 0,
  roles: Object.freeze({ low: 0, mid: 0, high: 0 }),
});

function clampUnit(value: number): number {
  return Math.max(SLICE_MAPPING_BOUNDS_V1.min, Math.min(SLICE_MAPPING_BOUNDS_V1.max, value));
}

function validateFeatures(features: AudioControlFeaturesV1): void {
  for (const [name, value] of Object.entries(features)) {
    if (!Number.isFinite(value) || value < 0 || value > 1) {
      throw new RangeError(`${name} must be a finite number in the range 0..1`);
    }
  }
}

function targetsFor(features: AudioControlFeaturesV1): SliceMappingStateV1 {
  validateFeatures(features);
  return {
    overallMask: clampUnit(
      features.low * 0.2 + features.mid * 0.2 + features.high * 0.2 + features.rms * 0.4,
    ),
    roles: {
      low: clampUnit(
        features.low * 0.55 + features.mid * 0.1 + features.high * 0.1 + features.rms * 0.25,
      ),
      mid: clampUnit(
        features.low * 0.1 + features.mid * 0.55 + features.high * 0.1 + features.rms * 0.25,
      ),
      high: clampUnit(
        features.low * 0.1 + features.mid * 0.1 + features.high * 0.55 + features.rms * 0.25,
      ),
    },
  };
}

function approach(current: number, target: number, elapsedMs: number): number {
  if (target >= current) return target;
  return target + (current - target) * Math.exp(-elapsedMs / SLICE_MAPPING_RELEASE_MS);
}

function freezeState(state: SliceMappingStateV1): SliceMappingStateV1 {
  return Object.freeze({
    overallMask: clampUnit(state.overallMask),
    roles: Object.freeze({
      low: clampUnit(state.roles.low),
      mid: clampUnit(state.roles.mid),
      high: clampUnit(state.roles.high),
    }),
  });
}

export class SliceMapping {
  #state: SliceMappingStateV1 = ZERO_STATE;

  get snapshot(): SliceMappingStateV1 {
    return this.#state;
  }

  update(features: AudioControlFeaturesV1, elapsedMs = 0): SliceMappingStateV1 {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
      throw new RangeError("elapsedMs must be finite and non-negative");
    }
    const target = targetsFor(features);
    this.#state = freezeState({
      overallMask: approach(this.#state.overallMask, target.overallMask, elapsedMs),
      roles: {
        low: approach(this.#state.roles.low, target.roles.low, elapsedMs),
        mid: approach(this.#state.roles.mid, target.roles.mid, elapsedMs),
        high: approach(this.#state.roles.high, target.roles.high, elapsedMs),
      },
    });
    return this.#state;
  }

  reset(): SliceMappingStateV1 {
    this.#state = ZERO_STATE;
    return this.#state;
  }
}

export function mapSliceFeaturesImmediate(features: AudioControlFeaturesV1): SliceMappingStateV1 {
  return freezeState(targetsFor(features));
}
