import type { AudioSourceInfoV1 } from "../../core/contracts/audio-source.ts";
import type { LocalSelection } from "../../platform/tauri/projectCommand.ts";

export const EXTERNAL_AUDIO_REFERENCE_MANIFEST_SCHEMA_VERSION = 1 as const;

export interface ExternalAudioReferenceV1 {
  readonly role: "audio_master";
  readonly contentSha256: string;
  readonly sizeBytes: number;
  readonly sampleRateHz: number;
  readonly channelCount: number;
  readonly durationSeconds: number;
  readonly opaqueHandle: string;
  readonly acceptedAt: string;
  readonly result: "accepted";
}

export interface ExternalAudioReferenceManifestV1 {
  readonly schemaVersion: typeof EXTERNAL_AUDIO_REFERENCE_MANIFEST_SCHEMA_VERSION;
  readonly references: Readonly<{
    readonly audio_master: ExternalAudioReferenceV1;
  }>;
  readonly result: "accepted";
}

/**
 * Creates path-free acceptance metadata from one visible local WAV selection.
 * The native digest receipt is the byte-identity authority; neither source bytes
 * nor a reusable source path cross this boundary.
 */
export function acceptExternalAudioReference(
  selection: LocalSelection,
  sourceInfo: AudioSourceInfoV1,
  acceptedAt: string,
): ExternalAudioReferenceV1 {
  assertAcceptedAt(acceptedAt);
  assertVisibleWavSelection(selection);
  assertLocalAudioSourceInfo(sourceInfo, selection.handle);

  return deepFreeze({
    role: "audio_master" as const,
    contentSha256: selection.digestReceipt!.sha256,
    sizeBytes: selection.size,
    sampleRateHz: sourceInfo.sampleRateHz,
    channelCount: sourceInfo.channelCount,
    durationSeconds: sourceInfo.durationSeconds!,
    opaqueHandle: selection.handle,
    acceptedAt,
    result: "accepted" as const,
  });
}

export function finalizeExternalAudioReferenceManifest(
  audioMaster: ExternalAudioReferenceV1,
): ExternalAudioReferenceManifestV1 {
  assertReference(audioMaster);
  const ownedReference = copyReference(audioMaster);
  return deepFreeze({
    schemaVersion: EXTERNAL_AUDIO_REFERENCE_MANIFEST_SCHEMA_VERSION,
    references: { audio_master: ownedReference },
    result: "accepted" as const,
  });
}

export function isExternalAudioReferenceManifestAccepted(
  manifest: ExternalAudioReferenceManifestV1 | null | undefined,
): manifest is ExternalAudioReferenceManifestV1 {
  if (!manifest) return false;
  try {
    assertExactKeys(manifest, ["schemaVersion", "references", "result"]);
    if (
      manifest.schemaVersion !== EXTERNAL_AUDIO_REFERENCE_MANIFEST_SCHEMA_VERSION ||
      manifest.result !== "accepted"
    ) {
      return false;
    }
    assertExactKeys(manifest.references, ["audio_master"]);
    assertReference(manifest.references.audio_master);
    return true;
  } catch {
    return false;
  }
}

/** Any changed or newly selected source must be visibly confirmed again. */
export function requiresExternalAudioReferenceConfirmation(
  manifest: ExternalAudioReferenceManifestV1 | null | undefined,
  selection: LocalSelection,
): boolean {
  if (!isExternalAudioReferenceManifestAccepted(manifest)) return true;
  try {
    assertVisibleWavSelection(selection);
  } catch {
    return true;
  }
  const reference = manifest.references.audio_master;
  return (
    selection.digestReceipt!.sha256 !== reference.contentSha256 ||
    selection.handle !== reference.opaqueHandle ||
    selection.size !== reference.sizeBytes
  );
}

function assertVisibleWavSelection(selection: LocalSelection): void {
  assertExactKeys(selection, [
    "schemaVersion",
    "handle",
    "kind",
    "name",
    "size",
    "status",
    "digestReceipt",
  ]);
  const receipt = selection.digestReceipt;
  if (!receipt) throw new Error("External audio acceptance requires a digest receipt");
  assertExactKeys(receipt, ["schemaVersion", "handle", "kind", "sha256"]);
  if (
    selection.schemaVersion !== 1 ||
    selection.kind !== "wav" ||
    selection.status !== "ready" ||
    !isOpaqueHandle(selection.handle) ||
    typeof selection.name !== "string" ||
    selection.name.length === 0 ||
    !Number.isSafeInteger(selection.size) ||
    selection.size <= 44 ||
    receipt.schemaVersion !== 1 ||
    receipt.kind !== "wav" ||
    receipt.handle !== selection.handle ||
    !isSha256(receipt.sha256)
  ) {
    throw new Error("External audio acceptance requires one matching visible WAV selection");
  }
}

function assertLocalAudioSourceInfo(sourceInfo: AudioSourceInfoV1, expectedHandle: string): void {
  assertExactKeys(sourceInfo, [
    "contractVersion",
    "opaqueSourceId",
    "sourceKind",
    "sampleRateHz",
    "channelCount",
    "durationSeconds",
  ]);
  assertExactKeys(sourceInfo.contractVersion, ["major", "minor"]);
  if (
    sourceInfo.contractVersion.major !== 1 ||
    !Number.isSafeInteger(sourceInfo.contractVersion.minor) ||
    sourceInfo.contractVersion.minor < 0 ||
    sourceInfo.opaqueSourceId !== expectedHandle ||
    sourceInfo.sourceKind !== "local-file" ||
    !Number.isSafeInteger(sourceInfo.sampleRateHz) ||
    sourceInfo.sampleRateHz <= 0 ||
    !Number.isSafeInteger(sourceInfo.channelCount) ||
    sourceInfo.channelCount <= 0 ||
    !Number.isFinite(sourceInfo.durationSeconds) ||
    sourceInfo.durationSeconds! <= 0
  ) {
    throw new Error("Audio metadata must describe the selected local WAV");
  }
}

function assertReference(reference: ExternalAudioReferenceV1): void {
  assertExactKeys(reference, [
    "role",
    "contentSha256",
    "sizeBytes",
    "sampleRateHz",
    "channelCount",
    "durationSeconds",
    "opaqueHandle",
    "acceptedAt",
    "result",
  ]);
  if (
    reference.role !== "audio_master" ||
    reference.result !== "accepted" ||
    !isSha256(reference.contentSha256) ||
    !Number.isSafeInteger(reference.sizeBytes) ||
    reference.sizeBytes <= 44 ||
    !Number.isSafeInteger(reference.sampleRateHz) ||
    reference.sampleRateHz <= 0 ||
    !Number.isSafeInteger(reference.channelCount) ||
    reference.channelCount <= 0 ||
    !Number.isFinite(reference.durationSeconds) ||
    reference.durationSeconds <= 0 ||
    !isOpaqueHandle(reference.opaqueHandle)
  ) {
    throw new Error("Invalid audio_master reference");
  }
  assertAcceptedAt(reference.acceptedAt);
}

function copyReference(reference: ExternalAudioReferenceV1): ExternalAudioReferenceV1 {
  return {
    role: reference.role,
    contentSha256: reference.contentSha256,
    sizeBytes: reference.sizeBytes,
    sampleRateHz: reference.sampleRateHz,
    channelCount: reference.channelCount,
    durationSeconds: reference.durationSeconds,
    opaqueHandle: reference.opaqueHandle,
    acceptedAt: reference.acceptedAt,
    result: reference.result,
  };
}

function assertAcceptedAt(value: string): void {
  if (typeof value !== "string" || new Date(value).toISOString() !== value) {
    throw new Error("Acceptance time must be a canonical ISO-8601 instant");
  }
}

function assertExactKeys(value: object, expected: readonly string[]): void {
  if (Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error("Manifest values must be plain objects");
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== expected.length ||
    keys.some((key) => {
      if (typeof key !== "string" || !expected.includes(key)) return true;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return !descriptor || !descriptor.enumerable || !("value" in descriptor);
    })
  ) {
    throw new Error("Unexpected audio manifest field");
  }
}

function isSha256(value: string): boolean {
  return typeof value === "string" && /^[a-f\d]{64}$/u.test(value);
}

function isOpaqueHandle(value: string): boolean {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(value);
}

function deepFreeze<Value>(value: Value): Value {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    if (!Object.isFrozen(value)) Object.freeze(value);
  }
  return value;
}
