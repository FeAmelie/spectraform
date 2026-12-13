import assert from "node:assert/strict";
import { test } from "node:test";

import { PlaybackClock } from "../../src/audio/PlaybackClock.ts";
import { FrameSnapshotFactory } from "../../src/app/runtime/FrameSnapshotFactory.ts";
import {
  CONTRACT_VERSION_V1,
  activateFrameRuntimeContextV1,
  type FrameSnapshotV1,
  type RuntimeContextV1,
} from "../../src/core/contracts/index.ts";

const runtimeContext = Object.freeze({
  contractVersion: CONTRACT_VERSION_V1,
  sessionId: "session-rt-121",
  executionMode: "preview",
  deterministicSeed: 0x5eed,
  monotonicTimeSeconds: 0,
  networkCapability: "none",
}) satisfies RuntimeContextV1;

function input(timeSeconds: number) {
  return {
    fpsNumerator: 24,
    fpsDenominator: 1,
    projectSeed: 0x5eed,
    projectRevision: "project-r1",
    controlsRevision: "controls-r1",
    viewport: { width: 1280, height: 720 },
    controls: {
      contractVersion: CONTRACT_VERSION_V1,
      frameId: `frame-${timeSeconds}`,
      timeSeconds,
      values: { "audio.rms": 0.25 },
    },
  } as const;
}

test("preview time comes from PlaybackClock and pause freezes the snapshot time", () => {
  let now = 10;
  const clock = new PlaybackClock(() => now);
  clock.setDuration(20);
  clock.seek(2.5);
  clock.play();
  now = 10.25;

  const factory = new FrameSnapshotFactory(clock, ["audio.rms"]);
  const playing = factory.createPreview(input(2.75));
  assert.equal(playing.timeSeconds, 2.75);
  assert.equal(playing.frameIndex, 66);

  clock.pause();
  now = 99;
  const paused = factory.createPreview(input(2.75));
  assert.equal(paused.timeSeconds, playing.timeSeconds);
  assert.equal(paused.frameIndex, playing.frameIndex);

  clock.seek(1 / 3);
  const fractional = factory.createPreview(input(1 / 3));
  assert.equal(fractional.timeSeconds, 0.333_333_333);
  assert.equal(fractional.controls.timeSeconds, fractional.timeSeconds);
});

test("export timing is exact and random seek evaluation equals linear evaluation", () => {
  const clock = new PlaybackClock(() => 0);
  const factory = new FrameSnapshotFactory(clock, ["audio.rms"]);
  const fixturePoints = [0, 1, 2, 7, 24, 47, 48, 239];
  const linear = new Map(
    Array.from({ length: 240 }, (_, frameIndex) => {
      const time = frameIndex / 24;
      return [frameIndex, factory.createExport(frameIndex, input(time))] as const;
    }),
  );

  for (const frameIndex of fixturePoints) {
    const time = frameIndex / 24;
    const randomSeek = factory.createExport(frameIndex, input(time));
    assert.deepEqual(randomSeek, linear.get(frameIndex));
    assert.equal(randomSeek.timeNumerator, frameIndex);
    assert.equal(randomSeek.timeDenominator, 24);
    assert.equal(randomSeek.timeSeconds, (frameIndex * 1) / 24);
  }
});

test("snapshots deeply copy controls and viewport into immutable values", () => {
  const clock = new PlaybackClock(() => 0);
  const factory = new FrameSnapshotFactory(clock, ["audio.rms"]);
  const source = input(0);
  const snapshot = factory.createExport(0, source);

  assert.notEqual(snapshot.controls, source.controls);
  assert.notEqual(snapshot.controls.values, source.controls.values);
  assert.notEqual(snapshot.viewport, source.viewport);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.controls), true);
  assert.equal(Object.isFrozen(snapshot.controls.values), true);
  assert.equal(Object.isFrozen(snapshot.viewport), true);
});

test("invalid activation leaves the prior RuntimeContext byte-identical", () => {
  const clock = new PlaybackClock(() => 0);
  const factory = new FrameSnapshotFactory(clock, ["audio.rms"]);
  const before = JSON.stringify(runtimeContext);

  assert.throws(
    () =>
      factory.activateExport(runtimeContext, 1, {
        ...input(1 / 24),
        projectRevision: "",
      }),
    /revision/u,
  );
  assert.equal(JSON.stringify(runtimeContext), before);

  const activated = factory.activateExport(runtimeContext, 1, input(1 / 24));
  assert.equal(activated.runtimeContext, runtimeContext);
  assert.equal(JSON.stringify(runtimeContext), before);
});

test("activation owns a deeply immutable snapshot without caller aliases", () => {
  const mutable = JSON.parse(
    JSON.stringify({
      contractVersion: CONTRACT_VERSION_V1,
      frameIndex: 24,
      fpsNumerator: 24,
      fpsDenominator: 1,
      timeNumerator: 24,
      timeDenominator: 24,
      timeSeconds: 1,
      projectSeed: 0x5eed,
      projectRevision: "project-r1",
      controlsRevision: "controls-r1",
      viewport: { width: 1280, height: 720 },
      controls: {
        contractVersion: CONTRACT_VERSION_V1,
        frameId: "frame-24",
        timeSeconds: 1,
        values: { "audio.rms": 0.25 },
      },
    } satisfies FrameSnapshotV1),
  ) as FrameSnapshotV1;
  const activated = activateFrameRuntimeContextV1(runtimeContext, mutable);
  const activeBytes = JSON.stringify(activated.frameSnapshot);

  assert.notEqual(activated.frameSnapshot, mutable);
  assert.notEqual(activated.frameSnapshot.contractVersion, mutable.contractVersion);
  assert.notEqual(activated.frameSnapshot.viewport, mutable.viewport);
  assert.notEqual(activated.frameSnapshot.controls, mutable.controls);
  assert.notEqual(
    activated.frameSnapshot.controls.contractVersion,
    mutable.controls.contractVersion,
  );
  assert.notEqual(activated.frameSnapshot.controls.values, mutable.controls.values);

  Object.assign(mutable, { projectRevision: "mutated" });
  Object.assign(mutable.contractVersion, { minor: 99 });
  Object.assign(mutable.viewport, { width: 1 });
  Object.assign(mutable.controls.contractVersion, { minor: 99 });
  Object.assign(mutable.controls.values, { "audio.rms": 1 });

  assert.equal(JSON.stringify(activated.frameSnapshot), activeBytes);
  assert.equal(Object.isFrozen(activated.frameSnapshot), true);
  assert.equal(Object.isFrozen(activated.frameSnapshot.viewport), true);
  assert.equal(Object.isFrozen(activated.frameSnapshot.controls), true);
  assert.equal(Object.isFrozen(activated.frameSnapshot.controls.values), true);
});

test("rejected unknown fields cannot activate or change prior RuntimeContext bytes", () => {
  const clock = new PlaybackClock(() => 0);
  const factory = new FrameSnapshotFactory(clock, ["audio.rms"]);
  const before = JSON.stringify(runtimeContext);

  assert.throws(
    () =>
      activateFrameRuntimeContextV1(runtimeContext, {
        ...factory.createExport(0, input(0)),
        foreground: {},
      } as FrameSnapshotV1),
    /field foreground is not allowed/u,
  );
  assert.equal(JSON.stringify(runtimeContext), before);
});
