import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  acceptExternalAudioReference,
  finalizeExternalAudioReferenceManifest,
  isExternalAudioReferenceManifestAccepted,
  requiresExternalAudioReferenceConfirmation,
  type ExternalAudioReferenceV1,
} from "../../src/app/project/ExternalAudioReferenceManifest.ts";
import { CONTRACT_VERSION_V1, type AudioSourceInfoV1 } from "../../src/core/contracts/index.ts";
import type { LocalSelection } from "../../src/platform/tauri/projectCommand.ts";
import { createSyntheticAudio } from "../fixtures/generators/audio.ts";

function generatedSelection(
  seed: number,
  handle: string,
  sampleCount = 4_800,
): {
  readonly selection: LocalSelection;
  readonly sourceInfo: AudioSourceInfoV1;
} {
  const generated = createSyntheticAudio(seed, sampleCount);
  const sha256 = createHash("sha256").update(generated.wav).digest("hex");
  return {
    selection: {
      schemaVersion: 1,
      handle,
      kind: "wav",
      name: `runtime-generated-${seed}.wav`,
      size: generated.wav.length,
      status: "ready",
      digestReceipt: { schemaVersion: 1, handle, kind: "wav", sha256 },
    },
    sourceInfo: {
      contractVersion: CONTRACT_VERSION_V1,
      opaqueSourceId: handle,
      sourceKind: "local-file",
      sampleRateHz: generated.sampleRate,
      channelCount: generated.channels,
      durationSeconds: generated.samples.length / generated.sampleRate,
    },
  };
}

test("runtime-generated WAV metadata exercises the path-free audio acceptance contract", () => {
  const generated = generatedSelection(101, "opaque-audio-101");
  const reference = acceptExternalAudioReference(
    generated.selection,
    generated.sourceInfo,
    "2026-12-14T10:00:00.000Z",
  );
  const manifest = finalizeExternalAudioReferenceManifest(reference);

  assert.equal(isExternalAudioReferenceManifestAccepted(manifest), true);
  assert.deepEqual(Object.keys(manifest.references), ["audio_master"]);
  assert.equal(reference.contentSha256, generated.selection.digestReceipt?.sha256);
  assert.equal(reference.sizeBytes, generated.selection.size);
  assert.equal(reference.sampleRateHz, 48_000);
  assert.equal(reference.channelCount, 1);
  assert.equal(reference.durationSeconds, 0.1);
  assert.equal(Object.isFrozen(manifest), true);
  assert.equal(Object.isFrozen(manifest.references), true);
  assert.equal(Object.isFrozen(manifest.references.audio_master), true);

  const serialized = JSON.stringify(manifest);
  assert.doesNotMatch(serialized, /runtime-generated|sourceBytes|samples|wav|projectRoot|path/iu);
  assert.equal(serialized.includes(generated.selection.name), false);
});

test("a digest or selection identity change requires a new visible confirmation", () => {
  const first = generatedSelection(202, "opaque-audio-202");
  const manifest = finalizeExternalAudioReferenceManifest(
    acceptExternalAudioReference(first.selection, first.sourceInfo, "2026-12-14T11:00:00.000Z"),
  );

  assert.equal(requiresExternalAudioReferenceConfirmation(manifest, first.selection), false);
  assert.equal(
    requiresExternalAudioReferenceConfirmation(manifest, {
      ...first.selection,
      digestReceipt: { ...first.selection.digestReceipt!, sha256: "a".repeat(64) },
    }),
    true,
  );
  assert.equal(
    requiresExternalAudioReferenceConfirmation(manifest, {
      ...first.selection,
      handle: "opaque-audio-new-selection",
      digestReceipt: {
        ...first.selection.digestReceipt!,
        handle: "opaque-audio-new-selection",
      },
    }),
    true,
  );
});

test("receipt, source binding, audio metadata and canonical time mismatches fail closed", () => {
  const generated = generatedSelection(303, "opaque-audio-303");
  const attempts: Array<readonly [LocalSelection, AudioSourceInfoV1, string]> = [
    [{ ...generated.selection, kind: "svg" }, generated.sourceInfo, "2026-12-14T12:00:00.000Z"],
    [
      {
        ...generated.selection,
        digestReceipt: { ...generated.selection.digestReceipt!, handle: "wrong-handle" },
      },
      generated.sourceInfo,
      "2026-12-14T12:00:00.000Z",
    ],
    [
      generated.selection,
      { ...generated.sourceInfo, opaqueSourceId: "wrong-source" },
      "2026-12-14T12:00:00.000Z",
    ],
    [
      generated.selection,
      { ...generated.sourceInfo, sourceKind: "generated-test" },
      "2026-12-14T12:00:00.000Z",
    ],
    [
      generated.selection,
      { ...generated.sourceInfo, durationSeconds: Number.NaN },
      "2026-12-14T12:00:00.000Z",
    ],
    [generated.selection, generated.sourceInfo, "not-a-time"],
  ];

  for (const [selection, sourceInfo, acceptedAt] of attempts) {
    assert.throws(() => acceptExternalAudioReference(selection, sourceInfo, acceptedAt));
  }
});

test("unknown, symbol, hidden and accessor fields are rejected without invoking getters", () => {
  const generated = generatedSelection(404, "opaque-audio-404");
  const manifest = finalizeExternalAudioReferenceManifest(
    acceptExternalAudioReference(
      generated.selection,
      generated.sourceInfo,
      "2026-12-14T13:00:00.000Z",
    ),
  );
  assert.equal(
    isExternalAudioReferenceManifestAccepted({ ...manifest, path: "/forbidden" } as never),
    false,
  );
  assert.equal(
    isExternalAudioReferenceManifestAccepted({
      ...manifest,
      references: { ...manifest.references, [Symbol("hidden")]: true },
    } as never),
    false,
  );

  let getterCalls = 0;
  const hostile = { ...manifest } as Record<string, unknown>;
  Object.defineProperty(hostile, "references", {
    enumerable: true,
    get: () => {
      getterCalls += 1;
      return manifest.references;
    },
  });
  assert.equal(isExternalAudioReferenceManifestAccepted(hostile as never), false);
  assert.equal(getterCalls, 0);

  const hidden = { ...manifest.references.audio_master } as Record<string, unknown>;
  Object.defineProperty(hidden, "path", { value: "/forbidden", enumerable: false });
  assert.equal(
    isExternalAudioReferenceManifestAccepted({
      ...manifest,
      references: { audio_master: hidden },
    } as never),
    false,
  );
});

test("finalization owns its reference even when the caller freezes only the outer object", () => {
  const generated = generatedSelection(505, "opaque-audio-505");
  const accepted = acceptExternalAudioReference(
    generated.selection,
    generated.sourceInfo,
    "2026-12-14T14:00:00.000Z",
  );
  const callerOwned = Object.freeze({ ...accepted }) as ExternalAudioReferenceV1;
  const manifest = finalizeExternalAudioReferenceManifest(callerOwned);

  assert.notEqual(manifest.references.audio_master, callerOwned);
  assert.deepEqual(manifest.references.audio_master, callerOwned);
  assert.equal(Object.isFrozen(manifest.references.audio_master), true);
});
