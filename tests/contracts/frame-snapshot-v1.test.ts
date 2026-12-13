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

function mutableSnapshot(): FrameSnapshotV1 {
  return JSON.parse(JSON.stringify(snapshot)) as FrameSnapshotV1;
}

test("FrameSnapshotV1 accepts exact rational time and required controls", () => {
  assert.equal(readFrameSnapshotV1(snapshot, ["audio.rms"]), snapshot);
});

test("enumerable numeric, boolean, and string controls remain valid", () => {
  const scalarControls = {
    ...snapshot,
    controls: {
      ...snapshot.controls,
      values: { amount: 0.5, enabled: true, mode: "pulse" },
    },
  };
  assert.equal(readFrameSnapshotV1(scalarControls, ["amount", "enabled", "mode"]), scalarControls);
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

test("forbidden foreground fields and every other unknown field fail closed", () => {
  for (const excluded of [
    "foreground",
    "mask",
    "finalColor",
    "alpha",
    "combinedBudget",
    "futureHint",
  ]) {
    assert.throws(
      () => readFrameSnapshotV1({ ...snapshot, [excluded]: "forbidden" }),
      new RegExp(`field ${excluded} is not allowed`, "u"),
    );
  }
});

test("unknown viewport, control, and contract-version fields fail closed", () => {
  assert.throws(
    () => readFrameSnapshotV1({ ...snapshot, viewport: { ...snapshot.viewport, scale: 2 } }),
    /viewport field scale is not allowed/u,
  );
  assert.throws(
    () =>
      readFrameSnapshotV1({
        ...snapshot,
        controls: { ...snapshot.controls, interpolation: "linear" },
      }),
    /controls field interpolation is not allowed/u,
  );
  assert.throws(
    () =>
      readFrameSnapshotV1({
        ...snapshot,
        contractVersion: { ...snapshot.contractVersion, channel: "preview" },
      }),
    /contractVersion field channel is not allowed/u,
  );
});

test("non-enumerable and inherited unknown fields fail closed", () => {
  const hidden = { ...snapshot };
  Object.defineProperty(hidden, "hiddenState", { value: true });
  assert.throws(() => readFrameSnapshotV1(hidden), /field hiddenState is not allowed/u);

  const inherited = Object.assign(Object.create({ foreground: {} }) as object, snapshot);
  assert.throws(() => readFrameSnapshotV1(inherited), /must be a plain object/u);
});

test("symbol and non-enumerable invalid control entries fail closed", () => {
  const symbolValues: Record<PropertyKey, unknown> = { "audio.rms": 0.5 };
  symbolValues[Symbol("hidden-control")] = 0.75;
  assert.throws(
    () =>
      readFrameSnapshotV1({
        ...snapshot,
        controls: { ...snapshot.controls, values: symbolValues },
      }),
    /control key Symbol\(hidden-control\) must be a string/u,
  );

  const hiddenValues: Record<string, unknown> = { "audio.rms": 0.5 };
  Object.defineProperty(hiddenValues, "hiddenControl", {
    value: { amount: 0.75 },
    enumerable: false,
  });
  assert.throws(
    () =>
      readFrameSnapshotV1({
        ...snapshot,
        controls: { ...snapshot.controls, values: hiddenValues },
      }),
    /control hiddenControl must be a finite scalar value/u,
  );
});

test("every fixed shape rejects symbols, hidden fields, and accessors without invoking getters", () => {
  const locations: readonly {
    readonly label: string;
    readonly key: string;
    readonly select: (candidate: FrameSnapshotV1) => object;
  }[] = [
    { label: "snapshot", key: "projectSeed", select: (candidate) => candidate },
    { label: "viewport", key: "width", select: (candidate) => candidate.viewport },
    { label: "controls", key: "frameId", select: (candidate) => candidate.controls },
    {
      label: "contractVersion",
      key: "major",
      select: (candidate) => candidate.contractVersion,
    },
    {
      label: "controls.contractVersion",
      key: "major",
      select: (candidate) => candidate.controls.contractVersion,
    },
  ];

  for (const location of locations) {
    const symbolCandidate = mutableSnapshot();
    Object.defineProperty(location.select(symbolCandidate), Symbol("hidden"), {
      value: true,
      enumerable: true,
    });
    assert.throws(
      () => readFrameSnapshotV1(symbolCandidate),
      /field Symbol\(hidden\) is not allowed/u,
      `${location.label} symbol`,
    );

    const hiddenCandidate = mutableSnapshot();
    const hiddenTarget = location.select(hiddenCandidate) as Record<string, unknown>;
    Object.defineProperty(hiddenTarget, location.key, {
      value: hiddenTarget[location.key],
      enumerable: false,
      configurable: true,
    });
    assert.throws(
      () => readFrameSnapshotV1(hiddenCandidate),
      new RegExp(`field ${location.key} must be an enumerable data property`, "u"),
      `${location.label} hidden`,
    );

    const accessorCandidate = mutableSnapshot();
    const accessorTarget = location.select(accessorCandidate) as Record<string, unknown>;
    const accessorValue = accessorTarget[location.key];
    let getterCalls = 0;
    Object.defineProperty(accessorTarget, location.key, {
      get: () => {
        getterCalls += 1;
        return accessorValue;
      },
      enumerable: true,
      configurable: true,
    });
    assert.throws(
      () => readFrameSnapshotV1(accessorCandidate),
      new RegExp(`field ${location.key} must be an enumerable data property`, "u"),
      `${location.label} accessor`,
    );
    assert.equal(getterCalls, 0, `${location.label} getter must not run`);
  }
});
