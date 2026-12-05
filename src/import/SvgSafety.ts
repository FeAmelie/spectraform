import {
  MAX_LOCAL_ASSET_CHUNK_BYTES,
  readLocalAssetChunk,
} from "../platform/tauri/localAssetChunkCommand.ts";
import {
  DIGEST_RECEIPT_SCHEMA_VERSION,
  type LocalSelection,
  type ProjectInvoker,
} from "../platform/tauri/projectCommand.ts";

export const SAFE_SVG_DOCUMENT_SCHEMA_VERSION = 1 as const;
export const SVG_SANITIZER_REVISION = "passive-svg-v1" as const;
export const SVG_IMPORT_CHUNK_BYTES = 64 * 1024;
export const MAX_SAFE_SVG_BYTES = 16 * 1024 * 1024;

export type SvgRejectionCode =
  | "invalid_selection"
  | "invalid_receipt"
  | "asset_too_large"
  | "chunk_rejected"
  | "chunk_contract_violation"
  | "digest_mismatch"
  | "invalid_utf8"
  | "non_canonical_utf8"
  | "malformed_svg"
  | "doctype"
  | "processing_instruction"
  | "foreign_object"
  | "active_element"
  | "event_handler"
  | "style_content"
  | "external_reference"
  | "unsafe_presentation"
  | "invalid_intrinsic_size";

export interface SafeSvgDocumentV1 {
  readonly schemaVersion: typeof SAFE_SVG_DOCUMENT_SCHEMA_VERSION;
  readonly sourceBytes: readonly number[];
  readonly sourceText: string;
  readonly contentSha256: string;
  readonly sourceHashes: Readonly<{
    beforeImport: string;
    afterAnalysis: string;
    afterPreviewPreparation: string;
  }>;
  readonly sanitizer: Readonly<{
    schemaVersion: typeof SAFE_SVG_DOCUMENT_SCHEMA_VERSION;
    revision: typeof SVG_SANITIZER_REVISION;
  }>;
  readonly rejectionCode: null;
  readonly intrinsic: Readonly<{
    width: number;
    height: number;
    viewBox: readonly [number, number, number, number];
  }>;
  readonly preview: Readonly<{
    lifecycle: "local-inline";
    state: "ready";
    remoteRequestsAllowed: false;
  }>;
}

export class SvgSafetyError extends Error {
  readonly code: SvgRejectionCode;

  constructor(code: SvgRejectionCode) {
    super(`SVG rejected: ${code}`);
    this.name = "SvgSafetyError";
    this.code = code;
  }
}

export async function loadSafeSvgDocument(
  selection: LocalSelection,
  invoke?: ProjectInvoker,
): Promise<SafeSvgDocumentV1> {
  assertTrustedSvgSelection(selection);
  const receipt = selection.digestReceipt!;
  const chunks: Uint8Array[] = [];
  let observedTotal = selection.size;

  for (let offset = 0; offset < selection.size;) {
    const length = Math.min(SVG_IMPORT_CHUNK_BYTES, selection.size - offset);
    const result = await readLocalAssetChunk(selection, receipt.sha256, offset, length, invoke);
    if (!result.ok) throw new SvgSafetyError("chunk_rejected");
    if (
      result.offset !== offset ||
      result.bytes.byteLength !== length ||
      result.totalSize !== selection.size ||
      result.handle !== selection.handle ||
      result.kind !== "svg" ||
      result.sha256 !== receipt.sha256
    ) {
      throw new SvgSafetyError("chunk_contract_violation");
    }
    observedTotal = result.totalSize;
    chunks.push(result.bytes);
    offset += length;
  }
  if (observedTotal !== selection.size) throw new SvgSafetyError("chunk_contract_violation");

  const bytes = new Uint8Array(selection.size);
  let cursor = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return analyzeSvgBytes(bytes, receipt.sha256);
}

export async function analyzeSvgBytes(
  input: Uint8Array,
  expectedSha256: string,
): Promise<SafeSvgDocumentV1> {
  const bytes = Uint8Array.from(input);
  const beforeImport = await sha256Hex(bytes);
  if (beforeImport !== expectedSha256) throw new SvgSafetyError("digest_mismatch");

  let sourceText: string;
  try {
    sourceText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new SvgSafetyError("invalid_utf8");
  }
  const encoded = new TextEncoder().encode(sourceText);
  if (!equalBytes(bytes, encoded)) throw new SvgSafetyError("non_canonical_utf8");

  const intrinsic = inspectPassiveSvg(sourceText);
  const afterAnalysis = await sha256Hex(bytes);
  const afterPreviewPreparation = await sha256Hex(bytes);
  if (afterAnalysis !== beforeImport || afterPreviewPreparation !== beforeImport) {
    throw new SvgSafetyError("digest_mismatch");
  }

  return Object.freeze({
    schemaVersion: SAFE_SVG_DOCUMENT_SCHEMA_VERSION,
    sourceBytes: Object.freeze([...bytes]),
    sourceText,
    contentSha256: beforeImport,
    sourceHashes: Object.freeze({ beforeImport, afterAnalysis, afterPreviewPreparation }),
    sanitizer: Object.freeze({
      schemaVersion: SAFE_SVG_DOCUMENT_SCHEMA_VERSION,
      revision: SVG_SANITIZER_REVISION,
    }),
    rejectionCode: null,
    intrinsic,
    preview: Object.freeze({
      lifecycle: "local-inline",
      state: "ready",
      remoteRequestsAllowed: false,
    }),
  });
}

function assertTrustedSvgSelection(selection: LocalSelection): void {
  if (
    selection.kind !== "svg" ||
    selection.status !== "ready" ||
    !Number.isSafeInteger(selection.size) ||
    selection.size <= 0
  ) {
    throw new SvgSafetyError("invalid_selection");
  }
  if (selection.size > MAX_SAFE_SVG_BYTES || SVG_IMPORT_CHUNK_BYTES > MAX_LOCAL_ASSET_CHUNK_BYTES) {
    throw new SvgSafetyError("asset_too_large");
  }
  const receipt = selection.digestReceipt;
  if (
    !receipt ||
    receipt.schemaVersion !== DIGEST_RECEIPT_SCHEMA_VERSION ||
    receipt.handle !== selection.handle ||
    receipt.kind !== "svg" ||
    !/^[a-f\d]{64}$/u.test(receipt.sha256)
  ) {
    throw new SvgSafetyError("invalid_receipt");
  }
}

function inspectPassiveSvg(source: string): SafeSvgDocumentV1["intrinsic"] {
  if (/\0/u.test(source)) throw new SvgSafetyError("malformed_svg");
  if (/<!DOCTYPE|<!ENTITY|<!\[/iu.test(source)) throw new SvgSafetyError("doctype");
  const withoutDeclaration = source.replace(/^\s*<\?xml\s[^?]*\?>/iu, "");
  if (/<\?/u.test(withoutDeclaration)) throw new SvgSafetyError("processing_instruction");
  if (/<\s*foreignObject\b/iu.test(source)) throw new SvgSafetyError("foreign_object");
  if (
    /<\s*\/?\s*(?:script|iframe|object|embed|audio|video|canvas|a|animate|animateMotion|animateTransform|set|discard|handler|listener)\b/iu.test(
      source,
    )
  ) {
    throw new SvgSafetyError("active_element");
  }
  if (/<\s*\/?\s*[\w.-]+:/u.test(source) || /\s[\w.-]+:[\w.-]+\s*=/u.test(source)) {
    throw new SvgSafetyError("active_element");
  }
  if (/\son[a-z][\w:.-]*\s*=/iu.test(source)) throw new SvgSafetyError("event_handler");
  if (/<\s*\/?\s*style\b|\sstyle\s*=/iu.test(source)) {
    throw new SvgSafetyError("style_content");
  }
  if (/\s(?:href|xlink:href|src|xml:base)\s*=/iu.test(source) || /@import/iu.test(source)) {
    throw new SvgSafetyError("external_reference");
  }
  validatePresentationAttributes(source);

  const root = /^\s*(?:<\?xml\s[^?]*\?>\s*)?<svg\b([^>]*)>/iu.exec(source);
  if (!root || !/<\/svg>\s*$/iu.test(source)) throw new SvgSafetyError("malformed_svg");
  if (typeof DOMParser !== "undefined") {
    const parsed = new DOMParser().parseFromString(source, "image/svg+xml");
    if (
      parsed.documentElement.localName !== "svg" ||
      parsed.getElementsByTagName("parsererror").length > 0
    ) {
      throw new SvgSafetyError("malformed_svg");
    }
  }
  const attributes = root[1] ?? "";
  const viewBoxText = attributeValue(attributes, "viewBox");
  const viewBox = viewBoxText ? parseViewBox(viewBoxText) : null;
  const width = parseDimension(attributeValue(attributes, "width"));
  const height = parseDimension(attributeValue(attributes, "height"));

  const resolvedWidth = width ?? viewBox?.[2];
  const resolvedHeight = height ?? viewBox?.[3];
  if (
    !resolvedWidth ||
    !resolvedHeight ||
    !Number.isFinite(resolvedWidth) ||
    !Number.isFinite(resolvedHeight)
  ) {
    throw new SvgSafetyError("invalid_intrinsic_size");
  }
  if (resolvedWidth <= 0 || resolvedHeight <= 0) {
    throw new SvgSafetyError("invalid_intrinsic_size");
  }
  const resolvedViewBox = viewBox ?? ([0, 0, resolvedWidth, resolvedHeight] as const);
  return Object.freeze({
    width: resolvedWidth,
    height: resolvedHeight,
    viewBox: Object.freeze([...resolvedViewBox]) as readonly [number, number, number, number],
  });
}

const PAINT_ATTRIBUTES = new Set([
  "color",
  "fill",
  "flood-color",
  "lighting-color",
  "stop-color",
  "stroke",
]);

const LOCAL_REFERENCE_ATTRIBUTES = new Set([
  "clip-path",
  "filter",
  "marker",
  "marker-end",
  "marker-mid",
  "marker-start",
  "mask",
]);

function validatePresentationAttributes(source: string): void {
  const attributes = source.matchAll(
    /\s([a-z_][\w.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu,
  );
  for (const match of attributes) {
    const name = (match[1] ?? "").toLowerCase();
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    const collapsed = value.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/[\s\u0000-\u001f]+/gu, "");

    if (/[\\&]/u.test(value) || /@import/iu.test(collapsed)) {
      throw new SvgSafetyError("external_reference");
    }
    if (
      /url\(/iu.test(collapsed) &&
      !(
        (PAINT_ATTRIBUTES.has(name) && isSafePaint(value)) ||
        (LOCAL_REFERENCE_ATTRIBUTES.has(name) && isSafeLocalReference(value))
      )
    ) {
      throw new SvgSafetyError("external_reference");
    }
    if (PAINT_ATTRIBUTES.has(name) && !isSafePaint(value)) {
      throw new SvgSafetyError("unsafe_presentation");
    }
    if (LOCAL_REFERENCE_ATTRIBUTES.has(name) && !isSafeLocalReference(value)) {
      throw new SvgSafetyError("unsafe_presentation");
    }
    if (name === "cursor" || name === "color-profile") {
      throw new SvgSafetyError("unsafe_presentation");
    }
  }
}

function isSafePaint(value: string): boolean {
  const normalized = value.trim();
  return (
    /^(?:none|currentColor|transparent|[a-z]+)$/iu.test(normalized) ||
    /^#[a-f\d]{3,8}$/iu.test(normalized) ||
    /^(?:rgb|rgba|hsl|hsla)\([\d.%+\-\s,]+\)$/iu.test(normalized) ||
    /^url\(\s*#[a-z_][\w.-]*\s*\)$/iu.test(normalized)
  );
}

function isSafeLocalReference(value: string): boolean {
  const normalized = value.trim();
  return normalized === "none" || /^url\(\s*#[a-z_][\w.-]*\s*\)$/iu.test(normalized);
}

function attributeValue(attributes: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*["']([^"']+)["']`, "iu").exec(attributes);
  return match?.[1] ?? null;
}

function parseViewBox(value: string): readonly [number, number, number, number] | null {
  const numbers = value
    .trim()
    .split(/[\s,]+/u)
    .map(Number);
  if (numbers.length !== 4 || numbers.some((number) => !Number.isFinite(number))) return null;
  if ((numbers[2] ?? 0) <= 0 || (numbers[3] ?? 0) <= 0) return null;
  return numbers as [number, number, number, number];
}

function parseDimension(value: string | null): number | null {
  if (value === null) return null;
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)(?:px)?$/u.test(value.trim())) return null;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = Uint8Array.from(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy.buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}
