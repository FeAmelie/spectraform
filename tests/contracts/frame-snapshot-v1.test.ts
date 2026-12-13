import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CONTRACT_VERSION_V1,
  UnsupportedContractVersionError,
  deriveFrameSubSeedV1,
  readFrameSnapshotV1,
  type FrameSnapshotV1,
} from "../../src/core/contracts/index.ts";

const snapshot = {
  contractVersion: CONTRACT_VERSION_V1,
  frameIndex: 48,
  fpsNumerator: 24,
  fpsDenominator: 1,
  timeNumerator: 48,
  timeDenominator: 24,
  timeSeconds: 2,
  projectSeed: 0x5eed,
  projectRevision: "project-r1",
  controlsRevision: "controls-r3",
  viewport: { width: 1920, height: 1080 },
  controls: {
    contractVersion: CONTRACT_VERSION_V1,
    frameId: "frame-48",
    timeSeconds: 2,
    values: { "audio.rms": 0.5 },
  },
} satisfies FrameSnapshotV1;

test("FrameSnapshotV1 accepts exact rational time and required controls", () => {
  assert.equal(readFrameSnapshotV1(snapshot, ["audio.rms"]), snapshot);
});

test("FrameSnapshotV1 rejects unknown majors and invalid revisions", () => {
  assert.throws(
    () => readFrameSnapshotV1({ ...snapshot, contractVersion: { major: 2, minor: 0 } }),
    UnsupportedContractVersionError,
  );
  assert.throws(() => readFrameSnapshotV1({ ...snapshot, projectRevision: "" }), /revision/u);
  assert.throws(() => readFrameSnapshotV1({ ...snapshot, controlsRevision: "  " }), /revision/u);
});

test("FrameSnapshotV1 fails closed on non-finite, inconsistent, or missing controls", () => {
  assert.throws(() => readFrameSnapshotV1({ ...snapshot, timeSeconds: Number.NaN }), /finite/u);
  assert.throws(() => readFrameSnapshotV1({ ...snapshot, timeSeconds: 3 }), /inconsistent/u);
  assert.throws(() => readFrameSnapshotV1(snapshot, ["audio.low"]), /missing required control/u);
});

test("stable sub-seeds depend only on the project seed and stable IDs", () => {
  const linear = deriveFrameSubSeedV1(snapshot.projectSeed, "layer/background", "object/stars");
  assert.equal(
    deriveFrameSubSeedV1(snapshot.projectSeed, "layer/background", "object/stars"),
    linear,
  );
  assert.notEqual(
    deriveFrameSubSeedV1(snapshot.projectSeed, "layer/background", "object/moon"),
    linear,
  );
});

test("foreground, mask, final-color, alpha, and combined-budget fields stay absent", () => {
  const serialized = JSON.stringify(snapshot);
  for (const excluded of ["foreground", "mask", "finalColor", "alpha", "combinedBudget"]) {
    assert.equal(serialized.includes(excluded), false, excluded);
  }
});
