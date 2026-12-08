import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { PlaybackClock } from "../../src/audio/PlaybackClock.ts";
import {
  MAX_WAV_PREVIEW_BYTES,
  WebAudioPreviewAdapter,
} from "../../src/audio/WebAudioPreviewAdapter.ts";
import { MAX_LOCAL_ASSET_CHUNK_BYTES } from "../../src/platform/tauri/localAssetChunkCommand.ts";
import type { LocalSelection, ProjectInvoker } from "../../src/platform/tauri/projectCommand.ts";
import { createSyntheticAudio } from "../fixtures/generators/audio.ts";

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function wavSelection(bytes: Uint8Array): LocalSelection {
  const handle = "opaque-wav-preview-handle";
  return {
    schemaVersion: 1,
    handle,
    kind: "wav",
    name: "generated.wav",
    size: bytes.byteLength,
    status: "ready",
    digestReceipt: { schemaVersion: 1, handle, kind: "wav", sha256: digest(bytes) },
  };
}

interface AudioHarness {
  readonly context: AudioContext;
  readonly events: string[];
  readonly counts: { decode: number; sources: number };
}

interface AudioFailurePlan {
  readonly create?: ReadonlySet<number>;
  readonly connect?: ReadonlySet<number>;
  readonly start?: ReadonlySet<number>;
}

function audioHarness(duration = 4, failures: AudioFailurePlan = {}): AudioHarness {
  const events: string[] = [];
  const counts = { decode: 0, sources: 0 };
  let sourceAttempts = 0;
  const destination = {} as AudioDestinationNode;
  const context = {
    state: "running",
    destination,
    decodeAudioData: async () => {
      counts.decode += 1;
      return { duration, sampleRate: 48_000 } as AudioBuffer;
    },
    createBufferSource: () => {
      const id = ++sourceAttempts;
      if (failures.create?.has(id)) {
        events.push(`create-failed:${id}`);
        throw new Error(`source ${id} creation failed`);
      }
      counts.sources += 1;
      return {
        buffer: null,
        onended: null,
        connect: (target: AudioNode) => {
          assert.equal(target, destination);
          if (failures.connect?.has(id)) {
            events.push(`connect-failed:${id}`);
            throw new Error(`source ${id} connection failed`);
          }
          events.push(`connect:${id}`);
        },
        start: (_when: number, offset: number) => {
          if (failures.start?.has(id)) {
            events.push(`start-failed:${id}:${offset.toFixed(3)}`);
            throw new Error(`source ${id} replacement failed`);
          }
          events.push(`start:${id}:${offset.toFixed(3)}`);
        },
        stop: () => events.push(`stop:${id}`),
        disconnect: () => events.push(`disconnect:${id}`),
      } as unknown as AudioBufferSourceNode;
    },
    resume: async () => undefined,
    close: async () => undefined,
  } as unknown as AudioContext;
  return { context, events, counts };
}

function chunkInvoker(bytes: Uint8Array, requests: Array<Record<string, unknown>>): ProjectInvoker {
  return async (command, args) => {
    assert.equal(command, "read_local_asset_chunk_command");
    const request = args.request as {
      handle: string;
      kind: "wav";
      sha256: string;
      offset: number;
      length: number;
    };
    requests.push(request);
    return {
      schemaVersion: 1,
      ...request,
      totalSize: bytes.byteLength,
      bytes: [...bytes.subarray(request.offset, request.offset + request.length)],
      error: null,
    } as never;
  };
}

test("generated 48-kHz WAV is assembled through ordered bounded chunks before decode", async () => {
  const generated = createSyntheticAudio(0x3003, 600_000);
  const selection = wavSelection(generated.wav);
  const requests: Array<Record<string, unknown>> = [];
  const harness = audioHarness(generated.samples.length / generated.sampleRate);
  const adapter = new WebAudioPreviewAdapter(
    new PlaybackClock(),
    chunkInvoker(generated.wav, requests),
    () => harness.context,
  );

  const snapshot = await adapter.prepare(selection);
  assert.equal(snapshot.ready, true);
  assert.equal(harness.counts.decode, 1);
  assert.ok(requests.length >= 2);
  let expectedOffset = 0;
  for (const request of requests) {
    assert.equal(request.offset, expectedOffset);
    assert.ok(Number(request.length) <= MAX_LOCAL_ASSET_CHUNK_BYTES);
    expectedOffset += Number(request.length);
    assert.equal(JSON.stringify(request).includes("path"), false);
  }
  assert.equal(expectedOffset, generated.wav.byteLength);
});

test("pause, resume, seek and stop replace one-shot sources around the shared clock", async () => {
  let now = 0;
  const generated = createSyntheticAudio(0x3013, 48_000 * 4);
  const clock = new PlaybackClock(() => now);
  const harness = audioHarness(4);
  const adapter = new WebAudioPreviewAdapter(
    clock,
    chunkInvoker(generated.wav, []),
    () => harness.context,
  );
  await adapter.prepare(wavSelection(generated.wav));

  await adapter.play();
  now = 0.5;
  assert.ok(Math.abs(adapter.snapshot().positionSeconds - 0.5) <= 0.01);
  adapter.pause();
  now = 2;
  assert.ok(Math.abs(adapter.snapshot().positionSeconds - 0.5) <= 0.01);
  await adapter.play();
  adapter.seek(2.25);
  adapter.stop();

  assert.deepEqual(harness.events, [
    "connect:1",
    "start:1:0.000",
    "stop:1",
    "disconnect:1",
    "connect:2",
    "start:2:0.500",
    "stop:2",
    "disconnect:2",
    "connect:3",
    "start:3:2.250",
    "stop:3",
    "disconnect:3",
  ]);
  assert.equal(clock.positionSeconds, 0);
});

test("failed playing seek restores the last valid source, clock state and position", async () => {
  let now = 0;
  const generated = createSyntheticAudio(0x3014, 48_000 * 4);
  const clock = new PlaybackClock(() => now);
  const harness = audioHarness(4, { start: new Set([2]) });
  const adapter = new WebAudioPreviewAdapter(
    clock,
    chunkInvoker(generated.wav, []),
    () => harness.context,
  );
  await adapter.prepare(wavSelection(generated.wav));
  await adapter.play();
  now = 0.5;

  assert.throws(() => adapter.seek(2.25), /source 2 replacement failed/);
  const restored = adapter.snapshot();
  assert.equal(restored.state, "playing");
  assert.ok(Math.abs(restored.positionSeconds - 0.5) <= 0.01);
  assert.deepEqual(harness.events, [
    "connect:1",
    "start:1:0.000",
    "stop:1",
    "disconnect:1",
    "connect:2",
    "start-failed:2:2.250",
    "stop:2",
    "disconnect:2",
    "connect:3",
    "start:3:0.500",
  ]);

  now = 0.75;
  assert.ok(Math.abs(adapter.snapshot().positionSeconds - 0.75) <= 0.01);
  adapter.stop();
});

test("createBufferSource failure restores playback without an unreachable source", async () => {
  let now = 0;
  const generated = createSyntheticAudio(0x3015, 48_000 * 4);
  const clock = new PlaybackClock(() => now);
  const harness = audioHarness(4, { create: new Set([2]) });
  const adapter = new WebAudioPreviewAdapter(
    clock,
    chunkInvoker(generated.wav, []),
    () => harness.context,
  );
  await adapter.prepare(wavSelection(generated.wav));
  await adapter.play();
  now = 0.5;

  assert.throws(() => adapter.seek(2.25), /source 2 creation failed/);
  assert.equal(adapter.snapshot().state, "playing");
  assert.ok(Math.abs(adapter.snapshot().positionSeconds - 0.5) <= 0.01);
  assert.deepEqual(harness.events, [
    "connect:1",
    "start:1:0.000",
    "stop:1",
    "disconnect:1",
    "create-failed:2",
    "connect:3",
    "start:3:0.500",
  ]);
  adapter.stop();
});

test("connect failure cleans the reachable replacement exactly once and restores playback", async () => {
  let now = 0;
  const generated = createSyntheticAudio(0x3016, 48_000 * 4);
  const clock = new PlaybackClock(() => now);
  const harness = audioHarness(4, { connect: new Set([2]) });
  const adapter = new WebAudioPreviewAdapter(
    clock,
    chunkInvoker(generated.wav, []),
    () => harness.context,
  );
  await adapter.prepare(wavSelection(generated.wav));
  await adapter.play();
  now = 0.5;

  assert.throws(() => adapter.seek(2.25), /source 2 connection failed/);
  assert.equal(adapter.snapshot().state, "playing");
  assert.ok(Math.abs(adapter.snapshot().positionSeconds - 0.5) <= 0.01);
  assert.deepEqual(harness.events, [
    "connect:1",
    "start:1:0.000",
    "stop:1",
    "disconnect:1",
    "connect-failed:2",
    "stop:2",
    "disconnect:2",
    "connect:3",
    "start:3:0.500",
  ]);
  adapter.stop();
});

test("double replacement failure pauses at the last valid position with exact cleanup", async () => {
  let now = 0;
  const generated = createSyntheticAudio(0x3017, 48_000 * 4);
  const clock = new PlaybackClock(() => now);
  const harness = audioHarness(4, { start: new Set([2, 3]) });
  const adapter = new WebAudioPreviewAdapter(
    clock,
    chunkInvoker(generated.wav, []),
    () => harness.context,
  );
  await adapter.prepare(wavSelection(generated.wav));
  await adapter.play();
  now = 0.5;

  assert.throws(() => adapter.seek(2.25), /source 2 replacement failed/);
  const snapshot = adapter.snapshot();
  assert.equal(snapshot.state, "paused");
  assert.ok(Math.abs(snapshot.positionSeconds - 0.5) <= 0.01);
  assert.deepEqual(harness.events, [
    "connect:1",
    "start:1:0.000",
    "stop:1",
    "disconnect:1",
    "connect:2",
    "start-failed:2:2.250",
    "stop:2",
    "disconnect:2",
    "connect:3",
    "start-failed:3:0.500",
    "stop:3",
    "disconnect:3",
  ]);
});

test("receipt and chunk boundary failures reach zero decode calls and zero source starts", async () => {
  const generated = createSyntheticAudio(0x3023, 256);
  const accepted = wavSelection(generated.wav);
  const cases = [
    "receipt_version",
    "receipt_handle",
    "receipt_kind",
    "receipt_digest",
    "selection_limit",
    "chunk_version",
    "stale_handle",
    "chunk_kind",
    "digest",
    "offset",
    "range",
    "limit",
  ] as const;

  for (const mode of cases) {
    const harness = audioHarness();
    const selection = structuredClone(accepted) as LocalSelection;
    if (mode === "receipt_version") {
      (selection.digestReceipt as { schemaVersion: number }).schemaVersion = 2;
    }
    if (mode === "receipt_handle") {
      (selection.digestReceipt as { handle: string }).handle = "wrong-receipt-handle";
    }
    if (mode === "receipt_kind") {
      (selection.digestReceipt as { kind: string }).kind = "svg";
    }
    if (mode === "receipt_digest") {
      (selection.digestReceipt as { sha256: string }).sha256 = "not-a-sha256";
    }
    if (mode === "selection_limit") {
      (selection as { size: number }).size = MAX_WAV_PREVIEW_BYTES + 1;
    }
    const invoke: ProjectInvoker = async (_command, args) => {
      const request = args.request as Record<string, unknown>;
      if (mode === "range" || mode === "limit") {
        return {
          schemaVersion: 1,
          handle: request.handle,
          kind: request.kind,
          sha256: request.sha256,
          offset: request.offset,
          totalSize: null,
          bytes: [],
          error: mode === "range" ? "range_out_of_bounds" : "byte_limit_exceeded",
        } as never;
      }
      return {
        schemaVersion: mode === "chunk_version" ? 2 : 1,
        handle: mode === "stale_handle" ? "stale-handle" : request.handle,
        kind: mode === "chunk_kind" ? "svg" : request.kind,
        sha256: mode === "digest" ? "0".repeat(64) : request.sha256,
        offset: mode === "offset" ? Number(request.offset) + 1 : request.offset,
        totalSize: generated.wav.byteLength,
        bytes: [...generated.wav],
        error: null,
      } as never;
    };
    const adapter = new WebAudioPreviewAdapter(new PlaybackClock(), invoke, () => harness.context);
    await assert.rejects(() => adapter.prepare(selection), mode);
    assert.deepEqual(harness.counts, { decode: 0, sources: 0 }, mode);
  }
});

test("play from the exact track end restarts the one-shot source and shared clock at zero", async () => {
  const generated = createSyntheticAudio(0x3033, 48_000);
  const clock = new PlaybackClock(() => 0);
  const harness = audioHarness(1);
  const adapter = new WebAudioPreviewAdapter(
    clock,
    chunkInvoker(generated.wav, []),
    () => harness.context,
  );
  await adapter.prepare(wavSelection(generated.wav));
  adapter.seek(1);

  const snapshot = await adapter.play();

  assert.equal(snapshot.state, "playing");
  assert.equal(snapshot.positionSeconds, 0);
  assert.deepEqual(harness.events, ["connect:1", "start:1:0.000"]);
});
