import assert from "node:assert/strict";
import { test } from "node:test";

import { PlaybackClock } from "../../src/audio/PlaybackClock.ts";

test("twenty seeded seeks preserve absolute position within ten milliseconds", () => {
  let now = 100;
  let seed = 0x5eed_0003;
  const random = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) / 0x1_0000_0000;
  };
  const clock = new PlaybackClock(() => now);
  clock.setDuration(12);

  for (let index = 0; index < 20; index += 1) {
    const target = random() * clock.durationSeconds;
    clock.seek(target);
    assert.ok(Math.abs(clock.positionSeconds - target) <= 0.01);
    now += 0.125;
  }
});

test("ten pause and resume cycles freeze and continue without discontinuity", () => {
  let now = 10;
  const clock = new PlaybackClock(() => now);
  clock.setDuration(30);
  clock.seek(2.5);
  clock.play();

  for (let index = 0; index < 10; index += 1) {
    now += 0.137;
    const beforePause = clock.positionSeconds;
    clock.pause();
    assert.ok(Math.abs(clock.positionSeconds - beforePause) <= 0.01);
    now += 1;
    assert.equal(clock.positionSeconds, beforePause);
    clock.play();
    assert.ok(Math.abs(clock.positionSeconds - beforePause) <= 0.01);
  }
});

test("stop resets and finite bounds are enforced", () => {
  let now = 0;
  const clock = new PlaybackClock(() => now);
  clock.setDuration(2);
  clock.seek(99);
  assert.equal(clock.positionSeconds, 2);
  clock.play();
  assert.equal(clock.positionSeconds, 0);
  now = 0.5;
  assert.equal(clock.positionSeconds, 0.5);
  clock.stop();
  assert.equal(clock.state, "stopped");
  assert.equal(clock.positionSeconds, 0);
  assert.throws(() => clock.seek(Number.NaN), /finite/u);
  assert.throws(() => clock.setDuration(-1), /non-negative/u);
});
