export const EXTERNAL_BACKGROUND_REFERENCE_MANIFEST_SCHEMA_VERSION = 2 as const;
export const EXTERNAL_BACKGROUND_SELECTION_RECEIPT_SCHEMA_VERSION = 1 as const;
export const EXTERNAL_BACKGROUND_DIGEST_ALLOWLIST_SCHEMA_VERSION = 1 as const;

export const EXTERNAL_BACKGROUND_REFERENCE_ROLES = Object.freeze([
  "s01",
  "s03",
  "s04",
  "s04-05",
  "s05",
  "s09",
  "s10-01",
  "s10-02",
  "s10-03",
  "s10-04",
] as const);

const LEGACY_BACKGROUND_REFERENCE_ROLES = Object.freeze([
  "background_reference_1",
  "background_reference_2",
  "background_reference_3",
] as const);

export type ExternalBackgroundReferenceRole = (typeof EXTERNAL_BACKGROUND_REFERENCE_ROLES)[number];
export type ExternalBackgroundReferenceResult = "PASS" | "FAIL";

export interface ExternalBackgroundMediaMetadataV2 {
  readonly mediaType: "video";
  readonly widthPx: number;
  readonly heightPx: number;
  readonly frameRateNumerator: number;
  readonly frameRateDenominator: number;
  readonly frameCount: number;
  readonly durationMilliseconds: number;
}

/**
 * Path-free evidence emitted by a user-authorized local reference selection.
 * Bytes, file names and reusable paths are deliberately absent.
 */
export interface ExternalBackgroundSelectionReceiptV1 {
  readonly schemaVersion: typeof EXTERNAL_BACKGROUND_SELECTION_RECEIPT_SCHEMA_VERSION;
  readonly contentSha256: string;
  readonly sizeBytes: number;
  readonly media: ExternalBackgroundMediaMetadataV2;
  readonly opaqueHandle: string;
  readonly status: "ready";
}

/**
 * Path-free owner artifact created by the visible reference-authorization flow.
 * It is deliberately supplied at acceptance time and is never embedded in the
 * project manifest. Real acceptance therefore remains unavailable until an
 * owner has authorized one distinct digest for every exact role.
 */
export interface ExternalBackgroundDigestAllowlistV1 {
  readonly schemaVersion: typeof EXTERNAL_BACKGROUND_DIGEST_ALLOWLIST_SCHEMA_VERSION;
  readonly approvedDigestsByRole: Readonly<Record<ExternalBackgroundReferenceRole, string>>;
  readonly authorizationHandle: string;
  readonly status: "authorized";
}

export interface ExternalBackgroundReferenceV2 {
  readonly role: ExternalBackgroundReferenceRole;
  readonly contentSha256: string;
  readonly sizeBytes: number;
  readonly media: ExternalBackgroundMediaMetadataV2;
  readonly opaqueHandle: string;
  readonly confirmedAt: string;
  readonly result: ExternalBackgroundReferenceResult;
}

export type ExternalBackgroundReferenceMapV2 = Readonly<{
  [Role in ExternalBackgroundReferenceRole]: ExternalBackgroundReferenceV2;
}>;

export interface ExternalBackgroundReferenceManifestV2 {
  readonly schemaVersion: typeof EXTERNAL_BACKGROUND_REFERENCE_MANIFEST_SCHEMA_VERSION;
  readonly references: ExternalBackgroundReferenceMapV2;
  readonly result: ExternalBackgroundReferenceResult;
}

export type LegacyBackgroundReferenceRole = (typeof LEGACY_BACKGROUND_REFERENCE_ROLES)[number];

export interface LegacyBackgroundReferenceV1 {
  readonly role: LegacyBackgroundReferenceRole;
  readonly contentSha256: string;
  readonly sizeBytes: number;
  readonly mediaType: "image" | "video";
  readonly widthPx: number;
  readonly heightPx: number;
  readonly opaqueHandle: string;
  readonly confirmedAt: string;
  readonly result: ExternalBackgroundReferenceResult;
}

export interface ExternalBackgroundReferenceManifestV1 {
  readonly schemaVersion: 1;
  readonly references: Readonly<{
    readonly background_reference_1: LegacyBackgroundReferenceV1;
    readonly background_reference_2: LegacyBackgroundReferenceV1;
    readonly background_reference_3: LegacyBackgroundReferenceV1;
  }>;
  readonly result: ExternalBackgroundReferenceResult;
}

export type ExternalBackgroundReferenceManifest =
  ExternalBackgroundReferenceManifestV1 | ExternalBackgroundReferenceManifestV2;

export type ExternalBackgroundManifestReadResult =
  | Readonly<{
      readonly status: "INSUFFICIENT_V1";
      readonly manifest: ExternalBackgroundReferenceManifestV1;
    }>
  | Readonly<{
      readonly status: "ACCEPTED_V2" | "FAILED_V2" | "UNVERIFIED_V2";
      readonly manifest: ExternalBackgroundReferenceManifestV2;
    }>;

export function acceptExternalBackgroundReference(
  role: ExternalBackgroundReferenceRole,
  receipt: ExternalBackgroundSelectionReceiptV1,
  allowlist: ExternalBackgroundDigestAllowlistV1,
  confirmedAt: string,
  result: ExternalBackgroundReferenceResult,
): ExternalBackgroundReferenceV2 {
  if (!isExternalBackgroundReferenceRole(role)) {
    throw new Error("Unknown external background reference role");
  }
  assertSelectionReceipt(receipt);
  assertDigestAllowlist(allowlist);
  if (receipt.contentSha256 !== allowlist.approvedDigestsByRole[role]) {
    throw new Error("Selected background digest is not authorized for this exact role");
  }
  assertCanonicalTime(confirmedAt);
  assertResult(result);

  return deepFreeze({
    role,
    contentSha256: receipt.contentSha256,
    sizeBytes: receipt.sizeBytes,
    media: copyMedia(receipt.media),
    opaqueHandle: receipt.opaqueHandle,
    confirmedAt,
    result,
  });
}

function assertDigestAllowlist(
  value: unknown,
): asserts value is ExternalBackgroundDigestAllowlistV1 {
  const allowlist = assertExactObject(value, [
    "schemaVersion",
    "approvedDigestsByRole",
    "authorizationHandle",
    "status",
  ]);
  if (
    allowlist.schemaVersion !== EXTERNAL_BACKGROUND_DIGEST_ALLOWLIST_SCHEMA_VERSION ||
    !isOpaqueHandle(allowlist.authorizationHandle) ||
    allowlist.status !== "authorized"
  ) {
    throw new Error("Invalid external background digest allowlist");
  }

  const approved = assertExactObject(
    allowlist.approvedDigestsByRole,
    EXTERNAL_BACKGROUND_REFERENCE_ROLES,
  );
  const digests = new Set<string>();
  for (const role of EXTERNAL_BACKGROUND_REFERENCE_ROLES) {
    const digest = approved[role];
    if (!isSha256(digest) || digests.has(digest)) {
      throw new Error("Background digest allowlist requires one distinct digest per role");
    }
    digests.add(digest);
  }
}

export function finalizeExternalBackgroundReferenceManifest(
  entries: readonly ExternalBackgroundReferenceV2[],
  allowlist: ExternalBackgroundDigestAllowlistV1,
): ExternalBackgroundReferenceManifestV2 {
  assertDigestAllowlist(allowlist);
  if (!Array.isArray(entries) || entries.length !== EXTERNAL_BACKGROUND_REFERENCE_ROLES.length) {
    throw new Error("All external background reference roles are required");
  }

  const byRole: Partial<Record<ExternalBackgroundReferenceRole, ExternalBackgroundReferenceV2>> =
    {};
  const digests = new Set<string>();
  const handles = new Set<string>();
  for (const entry of entries) {
    assertV2Reference(entry);
    assertReferenceMatchesAllowlist(entry, allowlist);
    if (byRole[entry.role]) throw new Error(`Duplicate external background role: ${entry.role}`);
    if (digests.has(entry.contentSha256)) {
      throw new Error("External background roles require distinct content digests");
    }
    if (handles.has(entry.opaqueHandle)) {
      throw new Error("External background roles require separate visible selections");
    }
    digests.add(entry.contentSha256);
    handles.add(entry.opaqueHandle);
    byRole[entry.role] = copyV2Reference(entry);
  }

  const references = Object.fromEntries(
    EXTERNAL_BACKGROUND_REFERENCE_ROLES.map((role) => {
      const reference = byRole[role];
      if (!reference) throw new Error(`Missing external background role: ${role}`);
      return [role, reference];
    }),
  ) as ExternalBackgroundReferenceMapV2;
  const result = EXTERNAL_BACKGROUND_REFERENCE_ROLES.every(
    (role) => references[role].result === "PASS",
  )
    ? "PASS"
    : "FAIL";

  return deepFreeze({
    schemaVersion: EXTERNAL_BACKGROUND_REFERENCE_MANIFEST_SCHEMA_VERSION,
    references,
    result,
  });
}

export function isExternalBackgroundReferenceManifestAccepted(
  manifest: unknown,
  allowlist: unknown,
): manifest is ExternalBackgroundReferenceManifestV2 {
  try {
    assertV2Manifest(manifest);
    assertManifestMatchesAllowlist(manifest, allowlist);
    return manifest.result === "PASS";
  } catch {
    return false;
  }
}

/** Reads legacy manifests without promoting or remapping any legacy role. */
export function readExternalBackgroundReferenceManifest(
  input: unknown,
  allowlist?: unknown,
): ExternalBackgroundManifestReadResult {
  const root = assertExactObject(input, ["schemaVersion", "references", "result"]);
  if (root.schemaVersion === 1) {
    assertV1Manifest(input);
    return deepFreeze({ status: "INSUFFICIENT_V1" as const, manifest: copyV1Manifest(input) });
  }
  if (root.schemaVersion === EXTERNAL_BACKGROUND_REFERENCE_MANIFEST_SCHEMA_VERSION) {
    assertV2Manifest(input);
    if (allowlist === undefined) {
      return deepFreeze({
        status: "UNVERIFIED_V2" as const,
        manifest: copyV2Manifest(input),
      });
    }
    assertManifestMatchesAllowlist(input, allowlist);
    return deepFreeze({
      status: input.result === "PASS" ? ("ACCEPTED_V2" as const) : ("FAILED_V2" as const),
      manifest: copyV2Manifest(input),
    });
  }
  throw new Error("Unsupported external background manifest version");
}

export function requiresExternalBackgroundReferenceConfirmation(
  manifest: unknown,
  role: ExternalBackgroundReferenceRole,
  receipt: ExternalBackgroundSelectionReceiptV1,
  allowlist: unknown,
): boolean {
  if (!isExternalBackgroundReferenceManifestAccepted(manifest, allowlist)) return true;
  if (!isExternalBackgroundReferenceRole(role)) return true;
  try {
    assertSelectionReceipt(receipt);
  } catch {
    return true;
  }
  const reference = manifest.references[role];
  return (
    receipt.contentSha256 !== reference.contentSha256 ||
    receipt.sizeBytes !== reference.sizeBytes ||
    receipt.opaqueHandle !== reference.opaqueHandle ||
    !sameMedia(receipt.media, reference.media)
  );
}

function assertManifestMatchesAllowlist(
  manifest: ExternalBackgroundReferenceManifestV2,
  allowlist: unknown,
): asserts allowlist is ExternalBackgroundDigestAllowlistV1 {
  assertDigestAllowlist(allowlist);
  for (const role of EXTERNAL_BACKGROUND_REFERENCE_ROLES) {
    assertReferenceMatchesAllowlist(manifest.references[role], allowlist);
  }
}

function assertReferenceMatchesAllowlist(
  reference: ExternalBackgroundReferenceV2,
  allowlist: ExternalBackgroundDigestAllowlistV1,
): void {
  if (reference.contentSha256 !== allowlist.approvedDigestsByRole[reference.role]) {
    throw new Error("External background manifest digest is not authorized for its exact role");
  }
}

function assertV2Manifest(value: unknown): asserts value is ExternalBackgroundReferenceManifestV2 {
  const manifest = assertExactObject(value, ["schemaVersion", "references", "result"]);
  if (manifest.schemaVersion !== EXTERNAL_BACKGROUND_REFERENCE_MANIFEST_SCHEMA_VERSION) {
    throw new Error("Unsupported external background manifest version");
  }
  const references = assertExactObject(manifest.references, EXTERNAL_BACKGROUND_REFERENCE_ROLES);
  assertResult(manifest.result);
  const digests = new Set<string>();
  const handles = new Set<string>();
  let expectedResult: ExternalBackgroundReferenceResult = "PASS";
  for (const role of EXTERNAL_BACKGROUND_REFERENCE_ROLES) {
    const reference = references[role];
    assertV2Reference(reference, role);
    if (digests.has(reference.contentSha256) || handles.has(reference.opaqueHandle)) {
      throw new Error("External background references must have distinct identities");
    }
    digests.add(reference.contentSha256);
    handles.add(reference.opaqueHandle);
    if (reference.result === "FAIL") expectedResult = "FAIL";
  }
  if (manifest.result !== expectedResult) throw new Error("Manifest result is inconsistent");
}

function assertV2Reference(
  value: unknown,
  expectedRole?: ExternalBackgroundReferenceRole,
): asserts value is ExternalBackgroundReferenceV2 {
  const reference = assertExactObject(value, [
    "role",
    "contentSha256",
    "sizeBytes",
    "media",
    "opaqueHandle",
    "confirmedAt",
    "result",
  ]);
  if (
    !isExternalBackgroundReferenceRole(reference.role) ||
    (expectedRole !== undefined && reference.role !== expectedRole) ||
    !isSha256(reference.contentSha256) ||
    !isPositiveSafeInteger(reference.sizeBytes) ||
    !isOpaqueHandle(reference.opaqueHandle)
  ) {
    throw new Error("Invalid external background reference");
  }
  assertMedia(reference.media);
  assertCanonicalTime(reference.confirmedAt);
  assertResult(reference.result);
}

function assertSelectionReceipt(
  value: unknown,
): asserts value is ExternalBackgroundSelectionReceiptV1 {
  const receipt = assertExactObject(value, [
    "schemaVersion",
    "contentSha256",
    "sizeBytes",
    "media",
    "opaqueHandle",
    "status",
  ]);
  if (
    receipt.schemaVersion !== EXTERNAL_BACKGROUND_SELECTION_RECEIPT_SCHEMA_VERSION ||
    !isSha256(receipt.contentSha256) ||
    !isPositiveSafeInteger(receipt.sizeBytes) ||
    !isOpaqueHandle(receipt.opaqueHandle) ||
    receipt.status !== "ready"
  ) {
    throw new Error("Invalid external background selection receipt");
  }
  assertMedia(receipt.media);
}

function assertMedia(value: unknown): asserts value is ExternalBackgroundMediaMetadataV2 {
  const media = assertExactObject(value, [
    "mediaType",
    "widthPx",
    "heightPx",
    "frameRateNumerator",
    "frameRateDenominator",
    "frameCount",
    "durationMilliseconds",
  ]);
  if (
    media.mediaType !== "video" ||
    !isPositiveSafeInteger(media.widthPx) ||
    !isPositiveSafeInteger(media.heightPx) ||
    !isPositiveSafeInteger(media.frameRateNumerator) ||
    !isPositiveSafeInteger(media.frameRateDenominator) ||
    !isPositiveSafeInteger(media.frameCount) ||
    !isPositiveSafeInteger(media.durationMilliseconds)
  ) {
    throw new Error("Invalid external background media metadata");
  }
}

function assertV1Manifest(value: unknown): asserts value is ExternalBackgroundReferenceManifestV1 {
  const manifest = assertExactObject(value, ["schemaVersion", "references", "result"]);
  if (manifest.schemaVersion !== 1) throw new Error("Expected a v1 background manifest");
  const references = assertExactObject(manifest.references, LEGACY_BACKGROUND_REFERENCE_ROLES);
  assertResult(manifest.result);
  let expectedResult: ExternalBackgroundReferenceResult = "PASS";
  for (const role of LEGACY_BACKGROUND_REFERENCE_ROLES) {
    const reference = assertExactObject(references[role], [
      "role",
      "contentSha256",
      "sizeBytes",
      "mediaType",
      "widthPx",
      "heightPx",
      "opaqueHandle",
      "confirmedAt",
      "result",
    ]);
    if (
      reference.role !== role ||
      !isSha256(reference.contentSha256) ||
      !isPositiveSafeInteger(reference.sizeBytes) ||
      (reference.mediaType !== "image" && reference.mediaType !== "video") ||
      !isPositiveSafeInteger(reference.widthPx) ||
      !isPositiveSafeInteger(reference.heightPx) ||
      !isOpaqueHandle(reference.opaqueHandle)
    ) {
      throw new Error("Invalid legacy external background reference");
    }
    assertCanonicalTime(reference.confirmedAt);
    assertResult(reference.result);
    if (reference.result === "FAIL") expectedResult = "FAIL";
  }
  if (manifest.result !== expectedResult) throw new Error("Legacy manifest result is inconsistent");
}

function copyV2Manifest(
  manifest: ExternalBackgroundReferenceManifestV2,
): ExternalBackgroundReferenceManifestV2 {
  return {
    schemaVersion: EXTERNAL_BACKGROUND_REFERENCE_MANIFEST_SCHEMA_VERSION,
    references: Object.fromEntries(
      EXTERNAL_BACKGROUND_REFERENCE_ROLES.map((role) => [
        role,
        copyV2Reference(manifest.references[role]),
      ]),
    ) as ExternalBackgroundReferenceMapV2,
    result: manifest.result,
  };
}

function copyV2Reference(reference: ExternalBackgroundReferenceV2): ExternalBackgroundReferenceV2 {
  return {
    role: reference.role,
    contentSha256: reference.contentSha256,
    sizeBytes: reference.sizeBytes,
    media: copyMedia(reference.media),
    opaqueHandle: reference.opaqueHandle,
    confirmedAt: reference.confirmedAt,
    result: reference.result,
  };
}

function copyV1Manifest(
  manifest: ExternalBackgroundReferenceManifestV1,
): ExternalBackgroundReferenceManifestV1 {
  return {
    schemaVersion: 1,
    references: {
      background_reference_1: copyV1Reference(manifest.references.background_reference_1),
      background_reference_2: copyV1Reference(manifest.references.background_reference_2),
      background_reference_3: copyV1Reference(manifest.references.background_reference_3),
    },
    result: manifest.result,
  };
}

function copyV1Reference(reference: LegacyBackgroundReferenceV1): LegacyBackgroundReferenceV1 {
  return {
    role: reference.role,
    contentSha256: reference.contentSha256,
    sizeBytes: reference.sizeBytes,
    mediaType: reference.mediaType,
    widthPx: reference.widthPx,
    heightPx: reference.heightPx,
    opaqueHandle: reference.opaqueHandle,
    confirmedAt: reference.confirmedAt,
    result: reference.result,
  };
}

function copyMedia(media: ExternalBackgroundMediaMetadataV2): ExternalBackgroundMediaMetadataV2 {
  return {
    mediaType: media.mediaType,
    widthPx: media.widthPx,
    heightPx: media.heightPx,
    frameRateNumerator: media.frameRateNumerator,
    frameRateDenominator: media.frameRateDenominator,
    frameCount: media.frameCount,
    durationMilliseconds: media.durationMilliseconds,
  };
}

function sameMedia(
  left: ExternalBackgroundMediaMetadataV2,
  right: ExternalBackgroundMediaMetadataV2,
): boolean {
  return (
    left.mediaType === right.mediaType &&
    left.widthPx === right.widthPx &&
    left.heightPx === right.heightPx &&
    left.frameRateNumerator === right.frameRateNumerator &&
    left.frameRateDenominator === right.frameRateDenominator &&
    left.frameCount === right.frameCount &&
    left.durationMilliseconds === right.durationMilliseconds
  );
}

function assertExactObject(value: unknown, expected: readonly string[]): Record<string, unknown> {
  if (
    typeof value !== "object" ||
    value === null ||
    Object.getPrototypeOf(value) !== Object.prototype
  ) {
    throw new Error("Manifest values must be plain objects");
  }
  const keys = Reflect.ownKeys(value);
  if (
    keys.length !== expected.length ||
    keys.some((key) => {
      if (typeof key !== "string" || !expected.includes(key)) return true;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return !descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value");
    })
  ) {
    throw new Error("Unexpected external background manifest field");
  }
  return value as Record<string, unknown>;
}

function assertCanonicalTime(value: unknown): asserts value is string {
  if (typeof value !== "string" || new Date(value).toISOString() !== value) {
    throw new Error("Confirmation time must be a canonical ISO-8601 instant");
  }
}

function assertResult(value: unknown): asserts value is ExternalBackgroundReferenceResult {
  if (value !== "PASS" && value !== "FAIL") throw new Error("Invalid acceptance result");
}

function isExternalBackgroundReferenceRole(
  value: unknown,
): value is ExternalBackgroundReferenceRole {
  return (
    typeof value === "string" &&
    (EXTERNAL_BACKGROUND_REFERENCE_ROLES as readonly string[]).includes(value)
  );
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && /^[a-f\d]{64}$/u.test(value);
}

function isOpaqueHandle(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function deepFreeze<Value>(value: Value): Value {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    if (!Object.isFrozen(value)) Object.freeze(value);
  }
  return value;
}
