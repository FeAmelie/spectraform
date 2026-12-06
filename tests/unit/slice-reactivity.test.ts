import assert from "node:assert/strict";
import { test } from "node:test";

import {
  bandDominanceDb,
  DEFAULT_FEATURE_BANDS_V1,
  FeatureExtractor,
  type AudioFeaturesV1,
} from "../../src/audio/FeatureExtractor.ts";
import {
  CONTROL_SNAPSHOT_SCHEMA_VERSION,
  createAudioControlSnapshotV1,
  readAudioControlFeaturesV1,
} from "../../src/core/contracts/control-snapshot.ts";
import { SLICE_MAPPING_BOUNDS_V1, SliceMapping } from "../../src/mapping/SliceMapping.ts";
import { FOUNDATION_PASS_ORDER, RenderGraph } from "../../src/visual/RenderGraph.ts";

const SAMPLE_RATE = 48_000;
const FRAME_LENGTH = 4_096;
const ZERO_FEATURES: AudioFeaturesV1 = Object.freeze({ low: 0, mid: 0, high: 0, rms: 0 });

function sine(frequencyHz: number, amplitude = 0.8): readonly number[] {
  return Array.from(
    { length: FRAME_LENGTH },
    (_, index) => amplitude * Math.sin((2 * Math.PI * frequencyHz * index) / SAMPLE_RATE),
  );
}

function amplitudes(state: ReturnType<SliceMapping["update"]>): readonly number[] {
  return [state.overallMask, state.roles.low, state.roles.mid, state.roles.high];
}

test("four generated signals activate the expected Low, Mid, High and RMS features", () => {
  const extractor = new FeatureExtractor({ sampleRateHz: SAMPLE_RATE });
  const low = extractor.extract(sine(140.625));
  const mid = extractor.extract(sine(750));
  const high = extractor.extract(sine(6_000));
  const rms = extractor.extract(sine(375, 0.4));

  assert.ok(bandDominanceDb(low.low, low.mid, low.high) >= 6);
  assert.ok(bandDominanceDb(mid.mid, mid.low, mid.high) >= 6);
  assert.ok(bandDominanceDb(high.high, high.low, high.mid) >= 6);
  assert.ok(Math.abs(rms.rms - 0.4 / Math.sqrt(2)) < 0.001);
});

test("audio-v1 default boundaries classify 180-250 Hz as Mid and 8-16 kHz as High", () => {
  assert.deepEqual(DEFAULT_FEATURE_BANDS_V1, {
    low: { minHz: 35, maxHz: 180 },
    mid: { minHz: 180, maxHz: 2_500 },
    high: { minHz: 2_500, maxHz: 16_000 },
  });

  const extractor = new FeatureExtractor({ sampleRateHz: SAMPLE_RATE });
  const lowerMid = extractor.extract(sine(234.375));
  const upperHigh = extractor.extract(sine(12_000));

  assert.ok(bandDominanceDb(lowerMid.mid, lowerMid.low, lowerMid.high) >= 6);
  assert.ok(bandDominanceDb(upperHigh.high, upperHigh.low, upperHigh.mid) >= 6);
});

test("every feature drives the overall mask and all three bounded roles", () => {
  for (const key of ["low", "mid", "high", "rms"] as const) {
    const mapping = new SliceMapping();
    const active = mapping.update({ ...ZERO_FEATURES, [key]: 1 });
    for (const value of amplitudes(active)) {
      assert.ok(value > 0, `${key} must drive every slice target`);
      assert.ok(value >= SLICE_MAPPING_BOUNDS_V1.min);
      assert.ok(value <= SLICE_MAPPING_BOUNDS_V1.max);
    }
  }
});

test("mapping returns to at most five percent of excursion within 500 ms", () => {
  const mapping = new SliceMapping();
  const peak = mapping.update({ low: 1, mid: 1, high: 1, rms: 1 });
  const released = mapping.update(ZERO_FEATURES, 500);
  amplitudes(released).forEach((value, index) => {
    assert.ok(value <= (amplitudes(peak)[index] as number) * 0.05);
  });
});

test("ControlSnapshot v1 defaults missing controls to zero and rejects unknown majors", () => {
  assert.equal(CONTROL_SNAPSHOT_SCHEMA_VERSION, 1);
  const minimal = {
    contractVersion: { major: 1 as const, minor: 0 },
    frameId: "controls-minimal",
    timeSeconds: 0,
    values: {},
  };
  assert.deepEqual(readAudioControlFeaturesV1(minimal), ZERO_FEATURES);
  assert.throws(
    () =>
      readAudioControlFeaturesV1({
        ...minimal,
        contractVersion: { major: 2, minor: 0 },
      }),
    /requires contract major 1/u,
  );
});

test("reactive controls alter pixels and four targets without changing the six-pass graph", () => {
  const graph = new RenderGraph();
  const input = {
    seed: 17,
    timeSeconds: 0.25,
    config: { width: 4, height: 3, colorSpace: "srgb" as const },
  };
  const baseline = graph.evaluate(input);

  for (const key of ["low", "mid", "high", "rms"] as const) {
    const controls = createAudioControlSnapshotV1("controls-reactive", 0.25, {
      ...ZERO_FEATURES,
      [key]: 1,
    });
    const reactive = graph.evaluate(input, controls);
    assert.deepEqual(reactive.passOrder, FOUNDATION_PASS_ORDER);
    assert.notDeepEqual(reactive.frame.pixels?.data, baseline.frame.pixels?.data);
    const serialized = JSON.stringify(reactive.visualState);
    assert.match(serialized, /overallMaskAmplitude/u);
    assert.equal((serialized.match(/sliceRoleAmplitude/gu) ?? []).length, 3);
  }

  assert.deepEqual(graph.evaluate(input), baseline, "reactivity must not accumulate into baseline");
});
