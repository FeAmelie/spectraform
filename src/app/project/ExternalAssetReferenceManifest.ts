import type { SafeSvgDocumentV1 } from "../../import/SvgSafety.ts";
import type { LocalSelection } from "../../platform/tauri/projectCommand.ts";

export const EXTERNAL_ASSET_REFERENCE_MANIFEST_SCHEMA_VERSION = 1 as const;
export const STRUCTURAL_FINGERPRINT_SCHEMA_VERSION = 1 as const;

export type ExternalSvgReferenceRole = "svg_current" | "svg_updated";

export interface StructuralFingerprintV1 {
  readonly schemaVersion: typeof STRUCTURAL_FINGERPRINT_SCHEMA_VERSION;
  readonly structureSha256: string;
  readonly elementCount: number;
  readonly maxDepth: number;
}

export interface ExternalSvgReferenceV1 {
  readonly role: ExternalSvgReferenceRole;
  readonly contentSha256: string;
  readonly sizeBytes: number;
  readonly structuralFingerprint: StructuralFingerprintV1;
  readonly opaqueHandle: string;
  readonly acceptedAt: string;
  readonly result: "accepted";
}

export interface ExternalAssetReferenceManifestV1 {
  readonly schemaVersion: typeof EXTERNAL_ASSET_REFERENCE_MANIFEST_SCHEMA_VERSION;
  readonly references: Readonly<{
    readonly svg_current: ExternalSvgReferenceV1;
    readonly svg_updated: ExternalSvgReferenceV1;
  }>;
  readonly result: "accepted";
}

/**
 * Turns one user-authorized, already sanitized local SVG selection into path-free
 * acceptance metadata. Source bytes and source text are inspected but never retained.
 */
export async function acceptExternalSvgReference(
  role: ExternalSvgReferenceRole,
  selection: LocalSelection,
  document: SafeSvgDocumentV1,
  acceptedAt: string,
): Promise<ExternalSvgReferenceV1> {
  assertAcceptedAt(acceptedAt);
  assertOpaqueSvgSelection(selection, document);
  const structuralFingerprint = await fingerprintSafeSvg(document);

  return deepFreeze({
    role,
    contentSha256: document.contentSha256,
    sizeBytes: selection.size,
    structuralFingerprint,
    opaqueHandle: selection.handle,
    acceptedAt,
    result: "accepted" as const,
  });
}

/** A manifest exists only after both independently selected roles are accepted. */
export function finalizeExternalAssetReferenceManifest(
  svgCurrent: ExternalSvgReferenceV1,
  svgUpdated: ExternalSvgReferenceV1,
): ExternalAssetReferenceManifestV1 {
  assertReference(svgCurrent, "svg_current");
  assertReference(svgUpdated, "svg_updated");
  if (svgCurrent.opaqueHandle === svgUpdated.opaqueHandle) {
    throw new Error("External SVG roles require separate visible selections");
  }

  const ownedCurrent = copyReference(svgCurrent);
  const ownedUpdated = copyReference(svgUpdated);

  return deepFreeze({
    schemaVersion: EXTERNAL_ASSET_REFERENCE_MANIFEST_SCHEMA_VERSION,
    references: { svg_current: ownedCurrent, svg_updated: ownedUpdated },
    result: "accepted" as const,
  });
}

export function isExternalAssetReferenceManifestAccepted(
  manifest: ExternalAssetReferenceManifestV1 | null | undefined,
): manifest is ExternalAssetReferenceManifestV1 {
  if (!manifest) return false;
  try {
    assertExactKeys(manifest, ["schemaVersion", "references", "result"]);
    if (manifest.schemaVersion !== EXTERNAL_ASSET_REFERENCE_MANIFEST_SCHEMA_VERSION) return false;
    assertExactKeys(manifest.references, ["svg_current", "svg_updated"]);
    if (manifest.result !== "accepted") return false;
    assertReference(manifest.references.svg_current, "svg_current");
    assertReference(manifest.references.svg_updated, "svg_updated");
    return (
      manifest.references.svg_current.opaqueHandle !== manifest.references.svg_updated.opaqueHandle
    );
  } catch {
    return false;
  }
}

async function fingerprintSafeSvg(document: SafeSvgDocumentV1): Promise<StructuralFingerprintV1> {
  assertSafeDocument(document);
  const { tokens, elementCount, maxDepth } = tokenizeStructure(document.sourceText);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tokens.join("\0")));
  const structureSha256 = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return deepFreeze({
    schemaVersion: STRUCTURAL_FINGERPRINT_SCHEMA_VERSION,
    structureSha256,
    elementCount,
    maxDepth,
  });
}

function tokenizeStructure(source: string): {
  readonly tokens: readonly string[];
  readonly elementCount: number;
  readonly maxDepth: number;
} {
  const tokens: string[] = [];
  const stack: string[] = [];
  let maxDepth = 0;
  let elementCount = 0;
  let cursor = 0;

  while (cursor < source.length) {
    const opening = source.indexOf("<", cursor);
    if (opening < 0) break;
    if (source.startsWith("<!--", opening)) {
      const commentEnd = source.indexOf("-->", opening + 4);
      if (commentEnd < 0) throw new Error("Malformed SVG comment");
      cursor = commentEnd + 3;
      continue;
    }
    const closing = findTagEnd(source, opening + 1);
    const body = source.slice(opening + 1, closing).trim();
    cursor = closing + 1;
    if (body.startsWith("?")) continue;
    const isClosing = body.startsWith("/");
    const isSelfClosing = body.endsWith("/");
    const nameMatch = /^\/?([A-Za-z_][\w.-]*)/u.exec(body);
    if (!nameMatch) throw new Error("Malformed SVG element");
    const name = nameMatch[1]!;

    if (isClosing) {
      if (isSelfClosing || stack.pop() !== name) throw new Error("Malformed SVG hierarchy");
      tokens.push(`-${name}`);
      continue;
    }

    elementCount += 1;
    tokens.push(`+${name}`);
    if (isSelfClosing) {
      tokens.push(`-${name}`);
    } else {
      stack.push(name);
      maxDepth = Math.max(maxDepth, stack.length);
    }
  }

  if (stack.length !== 0 || tokens.length === 0 || tokens[0] !== "+svg") {
    throw new Error("Malformed SVG hierarchy");
  }
  return { tokens: Object.freeze(tokens), elementCount, maxDepth };
}

function findTagEnd(source: string, start: number): number {
  let quote: '"' | "'" | null = null;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index]!;
    if (quote) {
      if (character === quote) quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === ">") {
      return index;
    }
  }
  throw new Error("Malformed SVG tag");
}

function assertSafeDocument(document: SafeSvgDocumentV1): void {
  const digest = document.contentSha256;
  if (
    document.schemaVersion !== 1 ||
    document.rejectionCode !== null ||
    !isSha256(digest) ||
    document.sourceBytes.length === 0 ||
    document.sourceHashes.beforeImport !== digest ||
    document.sourceHashes.afterAnalysis !== digest ||
    document.sourceHashes.afterPreviewPreparation !== digest
  ) {
    throw new Error("SVG document has not passed the immutable import invariants");
  }
}

function assertOpaqueSvgSelection(selection: LocalSelection, document: SafeSvgDocumentV1): void {
  assertSafeDocument(document);
  const receipt = selection.digestReceipt;
  if (
    selection.kind !== "svg" ||
    selection.status !== "ready" ||
    !Number.isSafeInteger(selection.size) ||
    selection.size <= 0 ||
    selection.size !== document.sourceBytes.length ||
    !isOpaqueHandle(selection.handle) ||
    !receipt ||
    receipt.schemaVersion !== 1 ||
    receipt.kind !== "svg" ||
    receipt.handle !== selection.handle ||
    receipt.sha256 !== document.contentSha256
  ) {
    throw new Error("External SVG acceptance requires a matching visible local selection");
  }
}

function assertReference(
  reference: ExternalSvgReferenceV1,
  expectedRole: ExternalSvgReferenceRole,
): void {
  assertExactKeys(reference, [
    "role",
    "contentSha256",
    "sizeBytes",
    "structuralFingerprint",
    "opaqueHandle",
    "acceptedAt",
    "result",
  ]);
  assertExactKeys(reference.structuralFingerprint, [
    "schemaVersion",
    "structureSha256",
    "elementCount",
    "maxDepth",
  ]);
  if (
    reference.role !== expectedRole ||
    reference.result !== "accepted" ||
    !isSha256(reference.contentSha256) ||
    !Number.isSafeInteger(reference.sizeBytes) ||
    reference.sizeBytes <= 0 ||
    !isOpaqueHandle(reference.opaqueHandle) ||
    reference.structuralFingerprint.schemaVersion !== STRUCTURAL_FINGERPRINT_SCHEMA_VERSION ||
    !isSha256(reference.structuralFingerprint.structureSha256) ||
    !Number.isSafeInteger(reference.structuralFingerprint.elementCount) ||
    reference.structuralFingerprint.elementCount <= 0 ||
    !Number.isSafeInteger(reference.structuralFingerprint.maxDepth) ||
    reference.structuralFingerprint.maxDepth <= 0
  ) {
    throw new Error(`Invalid ${expectedRole} reference`);
  }
  assertAcceptedAt(reference.acceptedAt);
}

function assertAcceptedAt(value: string): void {
  if (typeof value !== "string" || new Date(value).toISOString() !== value) {
    throw new Error("Acceptance time must be a canonical ISO-8601 instant");
  }
}

function copyReference(reference: ExternalSvgReferenceV1): ExternalSvgReferenceV1 {
  return {
    role: reference.role,
    contentSha256: reference.contentSha256,
    sizeBytes: reference.sizeBytes,
    structuralFingerprint: {
      schemaVersion: reference.structuralFingerprint.schemaVersion,
      structureSha256: reference.structuralFingerprint.structureSha256,
      elementCount: reference.structuralFingerprint.elementCount,
      maxDepth: reference.structuralFingerprint.maxDepth,
    },
    opaqueHandle: reference.opaqueHandle,
    acceptedAt: reference.acceptedAt,
    result: reference.result,
  };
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
    throw new Error("Unexpected manifest field");
  }
}

function isSha256(value: string): boolean {
  return /^[a-f\d]{64}$/u.test(value);
}

function isOpaqueHandle(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,255}$/u.test(value);
}

function deepFreeze<Value>(value: Value): Value {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    if (!Object.isFrozen(value)) Object.freeze(value);
  }
  return value;
}
