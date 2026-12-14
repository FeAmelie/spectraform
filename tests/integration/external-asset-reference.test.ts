import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  acceptExternalSvgReference,
  finalizeExternalAssetReferenceManifest,
  isExternalAssetReferenceManifestAccepted,
} from "../../src/app/project/ExternalAssetReferenceManifest.ts";
import { analyzeSvgBytes, type SafeSvgDocumentV1 } from "../../src/import/SvgSafety.ts";
import type { LocalSelection } from "../../src/platform/tauri/projectCommand.ts";
import { createSyntheticSvg } from "../fixtures/generators/svg.ts";

const encoder = new TextEncoder();

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function generatedSelection(
  seed: number,
  handle: string,
): Promise<{ readonly selection: LocalSelection; readonly document: SafeSvgDocumentV1 }> {
  const bytes = encoder.encode(createSyntheticSvg(seed));
  const sha256 = digest(bytes);
  return {
    selection: {
      schemaVersion: 1,
      handle,
      kind: "svg",
      name: `runtime-generated-${seed}.svg`,
      size: bytes.length,
      status: "ready",
      digestReceipt: { schemaVersion: 1, handle, kind: "svg", sha256 },
    },
    document: await analyzeSvgBytes(bytes, sha256),
  };
}

test("two runtime-generated structural twins produce a path-free accepted manifest", async () => {
  const current = await generatedSelection(101, "opaque-current-101");
  const updated = await generatedSelection(202, "opaque-updated-202");
  const currentReference = await acceptExternalSvgReference(
    "svg_current",
    current.selection,
    current.document,
    "2026-12-13T10:00:00.000Z",
  );
  const updatedReference = await acceptExternalSvgReference(
    "svg_updated",
    updated.selection,
    updated.document,
    "2026-12-13T10:01:00.000Z",
  );
  const manifest = finalizeExternalAssetReferenceManifest(currentReference, updatedReference);

  assert.equal(isExternalAssetReferenceManifestAccepted(manifest), true);
  assert.deepEqual(Object.keys(manifest.references).sort(), ["svg_current", "svg_updated"]);
  assert.equal(currentReference.contentSha256, current.selection.digestReceipt?.sha256);
  assert.equal(updatedReference.contentSha256, updated.selection.digestReceipt?.sha256);
  assert.equal(currentReference.sizeBytes, current.document.sourceBytes.length);
  assert.equal(updatedReference.sizeBytes, updated.document.sourceBytes.length);
  assert.deepEqual(currentReference.structuralFingerprint, updatedReference.structuralFingerprint);
  assert.equal(Object.isFrozen(manifest), true);
  assert.equal(Object.isFrozen(manifest.references.svg_current.structuralFingerprint), true);

  const serialized = JSON.stringify(manifest);
  assert.doesNotMatch(serialized, /sourceBytes|sourceText|projectRoot|path|runtime-generated/u);
  assert.doesNotMatch(serialized, /<svg|<circle|<rect/u);
  assert.equal(serialized.includes(current.selection.name), false);
  assert.equal(serialized.includes(updated.selection.name), false);
});

test("one role cannot complete ASSET-101 and role confirmation cannot be swapped", async () => {
  const current = await generatedSelection(303, "opaque-current-303");
  const currentReference = await acceptExternalSvgReference(
    "svg_current",
    current.selection,
    current.document,
    "2026-12-13T11:00:00.000Z",
  );

  assert.equal(isExternalAssetReferenceManifestAccepted(undefined), false);
  assert.throws(
    () => finalizeExternalAssetReferenceManifest(currentReference, currentReference),
    /svg_updated/u,
  );
});

test("digest, byte-count, receipt, handle and import-invariant mismatches fail closed", async () => {
  const generated = await generatedSelection(404, "opaque-current-404");
  const attempts: Array<readonly [LocalSelection, SafeSvgDocumentV1]> = [
    [{ ...generated.selection, size: generated.selection.size + 1 }, generated.document],
    [
      {
        ...generated.selection,
        digestReceipt: { ...generated.selection.digestReceipt!, sha256: "f".repeat(64) },
      },
      generated.document,
    ],
    [{ ...generated.selection, handle: "opaque-other" }, generated.document],
    [
      generated.selection,
      {
        ...generated.document,
        sourceHashes: { ...generated.document.sourceHashes, afterAnalysis: "0".repeat(64) },
      },
    ],
  ];

  for (const [selection, document] of attempts) {
    await assert.rejects(() =>
      acceptExternalSvgReference("svg_current", selection, document, "2026-12-13T12:00:00.000Z"),
    );
  }
  await assert.rejects(() =>
    acceptExternalSvgReference(
      "svg_current",
      generated.selection,
      generated.document,
      "not-a-time",
    ),
  );
});

test("manifest validation rejects additions and incomplete role maps", async () => {
  const current = await generatedSelection(505, "opaque-current-505");
  const updated = await generatedSelection(606, "opaque-updated-606");
  const manifest = finalizeExternalAssetReferenceManifest(
    await acceptExternalSvgReference(
      "svg_current",
      current.selection,
      current.document,
      "2026-12-13T13:00:00.000Z",
    ),
    await acceptExternalSvgReference(
      "svg_updated",
      updated.selection,
      updated.document,
      "2026-12-13T13:01:00.000Z",
    ),
  );

  assert.equal(
    isExternalAssetReferenceManifestAccepted({ ...manifest, path: "/forbidden" } as never),
    false,
  );
  assert.equal(
    isExternalAssetReferenceManifestAccepted({
      ...manifest,
      references: { svg_current: manifest.references.svg_current },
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
  assert.equal(isExternalAssetReferenceManifestAccepted(hostile as never), false);
  assert.equal(getterCalls, 0);
});

test("finalization owns deeply immutable references even when outer inputs are pre-frozen", async () => {
  const current = await generatedSelection(707, "opaque-current-707");
  const updated = await generatedSelection(808, "opaque-updated-808");
  const acceptedCurrent = await acceptExternalSvgReference(
    "svg_current",
    current.selection,
    current.document,
    "2026-12-13T14:00:00.000Z",
  );
  const acceptedUpdated = await acceptExternalSvgReference(
    "svg_updated",
    updated.selection,
    updated.document,
    "2026-12-13T14:01:00.000Z",
  );
  const currentFingerprint = { ...acceptedCurrent.structuralFingerprint };
  const updatedFingerprint = { ...acceptedUpdated.structuralFingerprint };
  const preFrozenCurrent = Object.freeze({
    ...acceptedCurrent,
    structuralFingerprint: currentFingerprint,
  });
  const preFrozenUpdated = Object.freeze({
    ...acceptedUpdated,
    structuralFingerprint: updatedFingerprint,
  });

  const manifest = finalizeExternalAssetReferenceManifest(preFrozenCurrent, preFrozenUpdated);
  const currentDigest = manifest.references.svg_current.structuralFingerprint.structureSha256;
  const updatedDigest = manifest.references.svg_updated.structuralFingerprint.structureSha256;
  currentFingerprint.structureSha256 = "a".repeat(64);
  updatedFingerprint.structureSha256 = "b".repeat(64);

  assert.equal(
    manifest.references.svg_current.structuralFingerprint.structureSha256,
    currentDigest,
  );
  assert.equal(
    manifest.references.svg_updated.structuralFingerprint.structureSha256,
    updatedDigest,
  );
  assert.notEqual(manifest.references.svg_current, preFrozenCurrent);
  assert.notEqual(manifest.references.svg_updated, preFrozenUpdated);
  assert.notEqual(manifest.references.svg_current.structuralFingerprint, currentFingerprint);
  assert.notEqual(manifest.references.svg_updated.structuralFingerprint, updatedFingerprint);
  assert.equal(Object.isFrozen(manifest.references.svg_current), true);
  assert.equal(Object.isFrozen(manifest.references.svg_updated), true);
  assert.equal(Object.isFrozen(manifest.references.svg_current.structuralFingerprint), true);
  assert.equal(Object.isFrozen(manifest.references.svg_updated.structuralFingerprint), true);
});
