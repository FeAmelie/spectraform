import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import {
  acceptExternalBackgroundReference,
  EXTERNAL_BACKGROUND_REFERENCE_ROLES,
  finalizeExternalBackgroundReferenceManifest,
  isExternalBackgroundReferenceManifestAccepted,
  readExternalBackgroundReferenceManifest,
  requiresExternalBackgroundReferenceConfirmation,
  type ExternalBackgroundReferenceManifestV1,
  type ExternalBackgroundReferenceRole,
  type ExternalBackgroundSelectionReceiptV1,
} from "../../src/app/project/ExternalBackgroundReferenceManifest.ts";

function generatedReceipt(
  role: ExternalBackgroundReferenceRole,
  index: number,
): ExternalBackgroundSelectionReceiptV1 {
  const standIn = new TextEncoder().encode(
    JSON.stringify({ generator: "spectraform-background-reference-v1", role, index }),
  );
  return {
    schemaVersion: 1,
    contentSha256: createHash("sha256").update(standIn).digest("hex"),
    sizeBytes: standIn.length,
    media: {
      mediaType: "video",
      widthPx: 640 + index,
      heightPx: 360 + index,
      frameRateNumerator: 24 + index,
      frameRateDenominator: 1,
      frameCount: 120 + index,
      durationMilliseconds: 5_000 + index,
    },
    opaqueHandle: `generated-reference-${role}-${index}`,
    status: "ready",
  };
}

function acceptedManifest(failedRole?: ExternalBackgroundReferenceRole) {
  return finalizeExternalBackgroundReferenceManifest(
    EXTERNAL_BACKGROUND_REFERENCE_ROLES.map((role, index) =>
      acceptExternalBackgroundReference(
        role,
        generatedReceipt(role, index + 1),
        `2026-12-14T10:${String(index).padStart(2, "0")}:00.000Z`,
        role === failedRole ? "FAIL" : "PASS",
      ),
    ),
  );
}

function legacyManifest(): ExternalBackgroundReferenceManifestV1 {
  const make = (index: 1 | 2 | 3) => ({
    role: `background_reference_${index}` as const,
    contentSha256: createHash("sha256").update(`legacy-${index}`).digest("hex"),
    sizeBytes: 100 + index,
    mediaType: "video" as const,
    widthPx: 640,
    heightPx: 360,
    opaqueHandle: `legacy-reference-${index}`,
    confirmedAt: `2026-12-14T09:0${index}:00.000Z`,
    result: "PASS" as const,
  });
  return {
    schemaVersion: 1,
    references: {
      background_reference_1: make(1),
      background_reference_2: make(2),
      background_reference_3: make(3),
    },
    result: "PASS",
  };
}

test("v2 records exactly ten approved path-free background roles", () => {
  const manifest = acceptedManifest();

  assert.equal(isExternalBackgroundReferenceManifestAccepted(manifest), true);
  assert.deepEqual(Object.keys(manifest.references), EXTERNAL_BACKGROUND_REFERENCE_ROLES);
  assert.equal(Object.isFrozen(manifest), true);
  assert.equal(Object.isFrozen(manifest.references), true);
  for (const role of EXTERNAL_BACKGROUND_REFERENCE_ROLES) {
    const reference = manifest.references[role];
    assert.equal(reference.role, role);
    assert.equal(reference.result, "PASS");
    assert.equal(Object.isFrozen(reference), true);
    assert.equal(Object.isFrozen(reference.media), true);
  }

  const serialized = JSON.stringify(manifest);
  assert.doesNotMatch(serialized, /sourceBytes|bytes\s*:|absolute|projectRoot|fileName|path/iu);
  assert.doesNotMatch(serialized, /szene-10|s10-main/iu);
});

test("missing, duplicate, generic S10 and reused selection identities fail closed", () => {
  const references = EXTERNAL_BACKGROUND_REFERENCE_ROLES.map((role, index) =>
    acceptExternalBackgroundReference(
      role,
      generatedReceipt(role, index + 20),
      `2026-12-14T11:${String(index).padStart(2, "0")}:00.000Z`,
      "PASS",
    ),
  );

  assert.throws(
    () => finalizeExternalBackgroundReferenceManifest(references.slice(1)),
    /required/u,
  );
  assert.throws(
    () => finalizeExternalBackgroundReferenceManifest([...references.slice(0, -1), references[0]!]),
    /Duplicate|Missing/u,
  );
  assert.throws(() =>
    acceptExternalBackgroundReference(
      "s10" as ExternalBackgroundReferenceRole,
      generatedReceipt("s10-01", 40),
      "2026-12-14T11:20:00.000Z",
      "PASS",
    ),
  );
  assert.throws(
    () =>
      finalizeExternalBackgroundReferenceManifest([
        references[0]!,
        { ...references[1]!, contentSha256: references[0]!.contentSha256 },
        ...references.slice(2),
      ]),
    /distinct content digests/u,
  );
});

test("v1 is readable but remains insufficient and its roles are never reinterpreted", () => {
  const source = legacyManifest();
  const read = readExternalBackgroundReferenceManifest(source);

  assert.equal(read.status, "INSUFFICIENT_V1");
  assert.equal(read.manifest.schemaVersion, 1);
  assert.deepEqual(Object.keys(read.manifest.references), [
    "background_reference_1",
    "background_reference_2",
    "background_reference_3",
  ]);
  assert.equal(isExternalBackgroundReferenceManifestAccepted(read.manifest), false);
  assert.equal(Object.isFrozen(read.manifest), true);
  assert.equal(Object.isFrozen(read.manifest.references), true);
  assert.doesNotMatch(JSON.stringify(read), /"s01"|"s03"|"s10-01"/u);
});

test("a failed role keeps v2 readable but blocks acceptance", () => {
  const manifest = acceptedManifest("s04-05");
  const read = readExternalBackgroundReferenceManifest(manifest);

  assert.equal(manifest.result, "FAIL");
  assert.equal(read.status, "FAILED_V2");
  assert.equal(isExternalBackgroundReferenceManifestAccepted(manifest), false);
});

test("changed digest, size, handle or media metadata requires renewed confirmation", () => {
  const manifest = acceptedManifest();
  const original = generatedReceipt("s03", 2);

  assert.equal(requiresExternalBackgroundReferenceConfirmation(manifest, "s03", original), false);
  assert.equal(
    requiresExternalBackgroundReferenceConfirmation(manifest, "s03", {
      ...original,
      contentSha256: "a".repeat(64),
    }),
    true,
  );
  assert.equal(
    requiresExternalBackgroundReferenceConfirmation(manifest, "s03", {
      ...original,
      sizeBytes: original.sizeBytes + 1,
    }),
    true,
  );
  assert.equal(
    requiresExternalBackgroundReferenceConfirmation(manifest, "s03", {
      ...original,
      opaqueHandle: "new-visible-selection",
    }),
    true,
  );
  assert.equal(
    requiresExternalBackgroundReferenceConfirmation(manifest, "s03", {
      ...original,
      media: { ...original.media, frameCount: original.media.frameCount + 1 },
    }),
    true,
  );
});

test("unknown, symbol, hidden and accessor fields fail without invoking getters", () => {
  const manifest = acceptedManifest();
  assert.equal(
    isExternalBackgroundReferenceManifestAccepted({ ...manifest, path: "/forbidden" }),
    false,
  );
  assert.equal(
    isExternalBackgroundReferenceManifestAccepted({
      ...manifest,
      references: { ...manifest.references, [Symbol("hidden")]: true },
    }),
    false,
  );

  let getterCalls = 0;
  const hostileRoot = { ...manifest } as Record<string, unknown>;
  Object.defineProperty(hostileRoot, "references", {
    enumerable: true,
    get: () => {
      getterCalls += 1;
      return manifest.references;
    },
  });
  assert.equal(isExternalBackgroundReferenceManifestAccepted(hostileRoot), false);
  assert.equal(getterCalls, 0);

  const hostileReference = { ...manifest.references.s01 } as Record<string, unknown>;
  Object.defineProperty(hostileReference, "opaqueHandle", {
    enumerable: true,
    get: () => {
      getterCalls += 1;
      return manifest.references.s01.opaqueHandle;
    },
  });
  assert.equal(
    isExternalBackgroundReferenceManifestAccepted({
      ...manifest,
      references: { ...manifest.references, s01: hostileReference },
    }),
    false,
  );
  assert.equal(getterCalls, 0);

  const hiddenMedia = { ...manifest.references.s01.media } as Record<string, unknown>;
  Object.defineProperty(hiddenMedia, "path", { value: "/forbidden", enumerable: false });
  assert.equal(
    isExternalBackgroundReferenceManifestAccepted({
      ...manifest,
      references: {
        ...manifest.references,
        s01: { ...manifest.references.s01, media: hiddenMedia },
      },
    }),
    false,
  );
});

test("finalization owns mutable nested media even when caller freezes the outer reference", () => {
  const receipt = generatedReceipt("s01", 1);
  const accepted = acceptExternalBackgroundReference(
    "s01",
    receipt,
    "2026-12-14T12:00:00.000Z",
    "PASS",
  );
  const callerMedia = { ...accepted.media };
  const callerOwned = Object.freeze({ ...accepted, media: callerMedia });
  const rest = EXTERNAL_BACKGROUND_REFERENCE_ROLES.slice(1).map((role, index) =>
    acceptExternalBackgroundReference(
      role,
      generatedReceipt(role, index + 2),
      `2026-12-14T12:${String(index + 1).padStart(2, "0")}:00.000Z`,
      "PASS",
    ),
  );
  const manifest = finalizeExternalBackgroundReferenceManifest([callerOwned, ...rest]);
  const width = manifest.references.s01.media.widthPx;
  callerMedia.widthPx += 100;

  assert.equal(manifest.references.s01.media.widthPx, width);
  assert.notEqual(manifest.references.s01, callerOwned);
  assert.notEqual(manifest.references.s01.media, callerMedia);
  assert.equal(Object.isFrozen(manifest.references.s01.media), true);
});
