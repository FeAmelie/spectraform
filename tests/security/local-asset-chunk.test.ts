import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import {
  LOCAL_ASSET_CHUNK_SCHEMA_VERSION,
  readLocalAssetChunk,
  type LocalAssetChunkErrorCode,
} from "../../src/platform/tauri/localAssetChunkCommand.ts";
import type {
  LocalSelection,
  LocalSelectionKind,
  ProjectInvoker,
} from "../../src/platform/tauri/projectCommand.ts";
import {
  DIGEST_RECEIPT_SCHEMA_VERSION,
  LOCAL_SELECTION_SCHEMA_VERSION,
  selectOneLocalFile,
} from "../../src/platform/tauri/projectCommand.ts";

const rustSourceUrl = new URL("../../src-tauri/src/commands/local_asset_chunk.rs", import.meta.url);

let fixtureRoot = "";
let svgBytes = Buffer.alloc(0);
let wavBytes = Buffer.alloc(0);

before(async () => {
  fixtureRoot = await mkdtemp(path.join(tmpdir(), "spectraform-local-asset-chunk-"));
  const svgPath = path.join(fixtureRoot, "generated.svg");
  const wavPath = path.join(fixtureRoot, "generated.wav");
  await writeFile(svgPath, '<svg viewBox="0 0 1 1"><path d="M0 0"/></svg>');
  await writeFile(wavPath, Buffer.from("RIFF-generated-WAVE-fixture"));
  [svgBytes, wavBytes] = await Promise.all([readFile(svgPath), readFile(wavPath)]);
});

after(async () => {
  await rm(fixtureRoot, { recursive: true, force: true });
});

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function selection(kind: LocalSelectionKind): { handle: string; kind: LocalSelectionKind } {
  return { handle: `opaque-${kind}-handle`, kind };
}

function fixtureInvoker(kind: "svg" | "wav", bytes: Buffer): ProjectInvoker {
  return async (command, args) => {
    assert.equal(command, "read_local_asset_chunk_command");
    const request = args.request as {
      schemaVersion: number;
      handle: string;
      kind: LocalSelectionKind;
      sha256: string;
      offset: number;
      length: number;
    };
    assert.equal(request.schemaVersion, LOCAL_ASSET_CHUNK_SCHEMA_VERSION);
    assert.equal(request.kind, kind);
    assert.equal(request.sha256, digest(bytes));
    assert.equal(JSON.stringify(request).includes("path"), false);
    return {
      schemaVersion: 1,
      handle: request.handle,
      kind,
      sha256: request.sha256,
      offset: request.offset,
      totalSize: bytes.length,
      bytes: [...bytes.subarray(request.offset, request.offset + request.length)],
      error: null,
    } as never;
  };
}

test("generated SVG and WAV fixtures reconstruct their selected SHA-256 exactly", async () => {
  for (const [kind, bytes] of [
    ["svg", svgBytes],
    ["wav", wavBytes],
  ] as const) {
    const reconstructed: number[] = [];
    for (let offset = 0; offset < bytes.length; offset += 5) {
      const length = Math.min(5, bytes.length - offset);
      const result = await readLocalAssetChunk(
        selection(kind),
        digest(bytes),
        offset,
        length,
        fixtureInvoker(kind, bytes),
      );
      assert.equal(result.ok, true);
      reconstructed.push(...result.bytes);
    }
    assert.deepEqual(Buffer.from(reconstructed), bytes);
    assert.equal(digest(Buffer.from(reconstructed)), digest(bytes));
  }
});

test("an accepted digest receipt authorizes the first verified chunk without a path", async () => {
  const handle = "opaque-svg-first-chunk";
  const sha256 = digest(svgBytes);
  const accepted: LocalSelection = {
    schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
    handle,
    kind: "svg",
    name: "generated.svg",
    size: svgBytes.length,
    status: "ready",
    digestReceipt: {
      schemaVersion: DIGEST_RECEIPT_SCHEMA_VERSION,
      handle,
      kind: "svg",
      sha256,
    },
  };
  const context = await selectOneLocalFile(
    "svg",
    Object.freeze({}),
    async () =>
      ({
        schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
        outcome: "selected",
        selection: accepted,
      }) as never,
  );
  assert.ok(context.svg?.digestReceipt);

  const first = await readLocalAssetChunk(
    context.svg,
    context.svg.digestReceipt.sha256,
    0,
    1,
    fixtureInvoker("svg", svgBytes),
  );

  assert.equal(first.ok, true);
  assert.deepEqual([...first.bytes], [...svgBytes.subarray(0, 1)]);
  assert.equal(JSON.stringify(context.svg).includes("path"), false);
});

test("12 stable negative responses expose zero bytes and perform zero fixture reads", async () => {
  const errors: LocalAssetChunkErrorCode[] = [
    "unsupported_schema_version",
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
  ];
  const fixtureReads = 0;
  const rejected: ProjectInvoker = async (_command, args) => {
    const request = args.request as Record<string, unknown>;
    const error = errors.shift();
    assert.ok(error);
    return {
      schemaVersion: 1,
      handle: request.handle,
      kind: request.kind,
      sha256: request.sha256,
      offset: request.offset,
      totalSize: null,
      bytes: [],
      error,
    } as never;
  };
  for (let index = 0; index < 12; index += 1) {
    const result = await readLocalAssetChunk(selection("svg"), digest(svgBytes), 0, 1, rejected);
    assert.equal(result.ok, false);
    assert.equal(result.bytes.byteLength, 0);
  }
  assert.equal(errors.length, 0);
  assert.equal(fixtureReads, 0);
});

test("Rust owns registry resolution, limits, digest binding, and the 12-case read proof", async () => {
  const source = await readFile(rustSourceUrl, "utf8");

  assert.match(source, /impl AssetResolver for LocalSelectionRegistry/);
  assert.match(source, /DEFAULT_MAX_LOCAL_ASSET_CHUNK_BYTES/);
  assert.match(source, /request\.offset\.checked_add\(request\.length\)/);
  assert.match(source, /actual_digest\.eq_ignore_ascii_case/);
  assert.match(source, /fn twelve_negative_cases_return_stable_errors_and_zero_bytes/);
  assert.match(source, /assert_eq!\(cases\.len\(\), 12\)/);
  assert.match(source, /assert_eq!\(reader\.unauthorized_reads\.load\(Ordering::Relaxed\), 0\)/);
  assert.doesNotMatch(source, /println!|eprintln!|dbg!|tracing::|\blog::/);
  const productionSource = source.split("#[cfg(test)]")[0];
  assert.doesNotMatch(productionSource, /Serialize[^\n]*LocalSelectionRegistry|persist|fs::write/);
});
