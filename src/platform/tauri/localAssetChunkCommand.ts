import type { LocalSelection, LocalSelectionKind, ProjectInvoker } from "./projectCommand.ts";

export const LOCAL_ASSET_CHUNK_SCHEMA_VERSION = 1 as const;
export const MAX_LOCAL_ASSET_CHUNK_BYTES = 1024 * 1024;

export type LocalAssetChunkKind = Extract<LocalSelectionKind, "svg" | "wav">;

export type LocalAssetChunkErrorCode =
  | "unsupported_schema_version"
  | "invalid_handle"
  | "unknown_handle"
  | "kind_mismatch"
  | "unsupported_kind"
  | "invalid_digest"
  | "digest_mismatch"
  | "integer_overflow"
  | "byte_limit_exceeded"
  | "range_out_of_bounds"
  | "path_rejected"
  | "asset_unavailable"
  | "asset_changed"
  | "registry_unavailable";

interface LocalAssetChunkResponse {
  readonly schemaVersion: number;
  readonly handle: string;
  readonly kind: LocalSelectionKind;
  readonly sha256: string;
  readonly offset: number;
  readonly totalSize: number | null;
  readonly bytes: readonly number[];
  readonly error: LocalAssetChunkErrorCode | null;
}

export type LocalAssetChunkResult =
  | Readonly<{
      ok: true;
      handle: string;
      kind: LocalAssetChunkKind;
      sha256: string;
      offset: number;
      totalSize: number;
      bytes: Uint8Array;
    }>
  | Readonly<{
      ok: false;
      error: LocalAssetChunkErrorCode;
      bytes: Uint8Array;
    }>;

const ERROR_CODES = new Set<LocalAssetChunkErrorCode>([
  "unsupported_schema_version",
  "invalid_handle",
  "unknown_handle",
  "kind_mismatch",
  "unsupported_kind",
  "invalid_digest",
  "digest_mismatch",
  "integer_overflow",
  "byte_limit_exceeded",
  "range_out_of_bounds",
  "path_rejected",
  "asset_unavailable",
  "asset_changed",
  "registry_unavailable",
]);

function defaultInvoker<Result>(command: string, args: Record<string, unknown>): Promise<Result> {
  const internals = (
    globalThis as typeof globalThis & {
      __TAURI_INTERNALS__?: { invoke: ProjectInvoker };
    }
  ).__TAURI_INTERNALS__;
  if (!internals) return Promise.reject(new Error("Tauri IPC is unavailable"));
  return internals.invoke<Result>(command, args);
}

function isChunkKind(kind: LocalSelectionKind): kind is LocalAssetChunkKind {
  return kind === "svg" || kind === "wav";
}

function validDigest(digest: string): boolean {
  return /^[a-f\d]{64}$/i.test(digest);
}

function validByteArray(bytes: readonly number[]): boolean {
  return (
    Array.isArray(bytes) &&
    bytes.length <= MAX_LOCAL_ASSET_CHUNK_BYTES &&
    bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)
  );
}

export async function readLocalAssetChunk(
  selection: Pick<LocalSelection, "handle" | "kind">,
  sha256: string,
  offset: number,
  length: number,
  invoke: ProjectInvoker = defaultInvoker,
): Promise<LocalAssetChunkResult> {
  if (!isChunkKind(selection.kind)) {
    return Object.freeze({
      ok: false,
      error: "unsupported_kind",
      bytes: new Uint8Array(),
    });
  }
  if (typeof selection.handle !== "string" || selection.handle.length === 0) {
    return Object.freeze({ ok: false, error: "invalid_handle", bytes: new Uint8Array() });
  }
  if (!validDigest(sha256)) {
    return Object.freeze({ ok: false, error: "invalid_digest", bytes: new Uint8Array() });
  }
  if (length > MAX_LOCAL_ASSET_CHUNK_BYTES) {
    return Object.freeze({
      ok: false,
      error: "byte_limit_exceeded",
      bytes: new Uint8Array(),
    });
  }
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    !Number.isSafeInteger(offset + length)
  ) {
    return Object.freeze({ ok: false, error: "integer_overflow", bytes: new Uint8Array() });
  }

  const response = await invoke<LocalAssetChunkResponse>("read_local_asset_chunk_command", {
    request: {
      schemaVersion: LOCAL_ASSET_CHUNK_SCHEMA_VERSION,
      handle: selection.handle,
      kind: selection.kind,
      sha256: sha256.toLowerCase(),
      offset,
      length,
    },
  });
  if (
    response.schemaVersion !== LOCAL_ASSET_CHUNK_SCHEMA_VERSION ||
    response.handle !== selection.handle ||
    response.kind !== selection.kind ||
    response.sha256.toLowerCase() !== sha256.toLowerCase() ||
    response.offset !== offset ||
    !validByteArray(response.bytes)
  ) {
    throw new Error("Invalid LocalAssetChunk response");
  }
  if (response.error !== null) {
    if (
      !ERROR_CODES.has(response.error) ||
      response.bytes.length !== 0 ||
      response.totalSize !== null
    ) {
      throw new Error("Invalid rejected LocalAssetChunk response");
    }
    return Object.freeze({ ok: false, error: response.error, bytes: new Uint8Array() });
  }
  if (
    !Number.isSafeInteger(response.totalSize) ||
    response.totalSize === null ||
    response.totalSize < offset + response.bytes.length ||
    response.bytes.length !== length
  ) {
    throw new Error("Invalid accepted LocalAssetChunk response");
  }
  return Object.freeze({
    ok: true,
    handle: response.handle,
    kind: response.kind,
    sha256: response.sha256.toLowerCase(),
    offset,
    totalSize: response.totalSize,
    bytes: Uint8Array.from(response.bytes),
  });
}
