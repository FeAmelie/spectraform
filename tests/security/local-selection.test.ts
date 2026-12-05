import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  DIGEST_RECEIPT_SCHEMA_VERSION,
  LOCAL_SELECTION_SCHEMA_VERSION,
  selectOneLocalFile,
  type LocalSelection,
  type LocalSelectionContext,
  type LocalSelectionKind,
  type ProjectInvoker,
} from "../../src/platform/tauri/projectCommand.ts";

const rustSourceUrl = new URL("../../src-tauri/src/commands/local_selection.rs", import.meta.url);
const chunkSourceUrl = new URL(
  "../../src-tauri/src/commands/local_asset_chunk.rs",
  import.meta.url,
);

function selection(kind: LocalSelectionKind, name: string, size: number): LocalSelection {
  const handle = `local-${kind}-0000000000000001`;
  const selected: LocalSelection = {
    schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
    handle,
    kind,
    name,
    size,
    status: "ready",
  };
  if (kind === "svg" || kind === "wav") {
    return {
      ...selected,
      digestReceipt: {
        schemaVersion: DIGEST_RECEIPT_SCHEMA_VERSION,
        handle,
        kind,
        sha256: "a".repeat(64),
      },
    };
  }
  return selected;
}

function successfulInvoker(selected: LocalSelection): ProjectInvoker {
  return async (command, args) => {
    assert.equal(command, "register_local_selection");
    assert.deepEqual(args, {
      request: {
        schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
        kind: selected.kind,
      },
    });
    assert.equal(JSON.stringify(args).includes("selectedPath"), false);
    assert.equal(JSON.stringify(args).includes("authorizedRoot"), false);
    return {
      schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
      outcome: "selected",
      selection: selected,
    } as never;
  };
}

test("SVG and WAV requests expose only kind and schema while returning safe metadata", async () => {
  let context: LocalSelectionContext = Object.freeze({});
  const svg = selection("svg", "mask.svg", 128);
  context = await selectOneLocalFile("svg", context, successfulInvoker(svg));
  const wav = selection("wav", "sound.wav", 4096);
  context = await selectOneLocalFile("wav", context, successfulInvoker(wav));

  assert.deepEqual(context.svg, svg);
  assert.deepEqual(context.wav, wav);
  assert.equal("selectedPath" in context.svg!, false);
  assert.equal("authorizedRoot" in context.wav!, false);
  assert.equal(context.svg?.digestReceipt?.handle, context.svg?.handle);
  assert.equal(context.wav?.digestReceipt?.kind, "wav");
});

test("native cancellation preserves the last valid context by identity", async () => {
  const previous = Object.freeze({ svg: selection("svg", "last-valid.svg", 64) });
  const cancelled: ProjectInvoker = async (command, args) => {
    assert.equal(command, "register_local_selection");
    assert.deepEqual(args, {
      request: { schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION, kind: "svg" },
    });
    return {
      schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
      outcome: "cancelled",
      selection: null,
    } as never;
  };

  const result = await selectOneLocalFile("svg", previous, cancelled);

  assert.equal(result, previous);
});

test("unknown schema and mismatched selection kinds fail closed without replacing context", async () => {
  const previous = Object.freeze({ wav: selection("wav", "last-valid.wav", 512) });
  const wrongSchema: ProjectInvoker = async () =>
    ({
      schemaVersion: 2,
      outcome: "selected",
      selection: selection("wav", "new.wav", 1024),
    }) as never;
  const wrongKind: ProjectInvoker = async () =>
    ({
      schemaVersion: 1,
      outcome: "selected",
      selection: selection("svg", "new.svg", 1024),
    }) as never;
  const unknownOutcome: ProjectInvoker = async () =>
    ({
      schemaVersion: 1,
      outcome: "pending",
      selection: selection("wav", "new.wav", 1024),
    }) as never;

  await assert.rejects(
    () => selectOneLocalFile("wav", previous, wrongSchema),
    /Unsupported LocalSelection schema version/,
  );
  await assert.rejects(
    () => selectOneLocalFile("wav", previous, wrongKind),
    /Invalid LocalSelection response/,
  );
  await assert.rejects(
    () => selectOneLocalFile("wav", previous, unknownOutcome),
    /Invalid LocalSelection outcome/,
  );
  assert.equal(previous.wav?.name, "last-valid.wav");
});

test("missing, malformed, mismatched, or non-hex digest receipts fail with the stable response error", async () => {
  const base = selection("svg", "mask.svg", 128);
  const invalidSelections: unknown[] = [
    { ...base, digestReceipt: undefined },
    { ...base, digestReceipt: null },
    { ...base, digestReceipt: { ...base.digestReceipt, schemaVersion: 2 } },
    { ...base, digestReceipt: { ...base.digestReceipt, handle: "other-handle" } },
    { ...base, digestReceipt: { ...base.digestReceipt, kind: "wav" } },
    { ...base, digestReceipt: { ...base.digestReceipt, sha256: "A".repeat(64) } },
  ];

  for (const invalidSelection of invalidSelections) {
    const invalid: ProjectInvoker = async () =>
      ({
        schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
        outcome: "selected",
        selection: invalidSelection,
      }) as never;
    await assert.rejects(
      () => selectOneLocalFile("svg", Object.freeze({}), invalid),
      /^Error: Invalid LocalSelection response$/,
    );
  }
});

test("native registration owns authorization and rejects forged path fields", async () => {
  const source = await readFile(rustSourceUrl, "utf8");

  assert.match(source, /trait TrustedDialogBoundary/);
  assert.match(source, /deny_unknown_fields/);
  assert.match(source, /blocking_pick_file/);
  assert.match(source, /add_filter\("SVG artwork", &\["svg"\]\)/);
  assert.match(source, /add_filter\("WAV audio", &\["wav"\]\)/);
  assert.match(source, /forged_webview_paths_fail_deserialization_without_registry_mutation/);
  assert.match(source, /reason: "traversal"/);
  assert.match(source, /reason: "symlink_escape"/);
  assert.match(source, /DIGEST_RECEIPT_SCHEMA_VERSION/);
  assert.match(source, /sha256_file\(&approved\)/);
  assert.doesNotMatch(source, /pub\s+selected_path|pub\s+authorized_root/);
  assert.doesNotMatch(source, /println!|eprintln!|dbg!|tracing::|\blog::/);
});

test("LocalAssetChunk consumes the accepted registry without broadening selection semantics", async () => {
  const [selectionSource, chunkSource] = await Promise.all([
    readFile(rustSourceUrl, "utf8"),
    readFile(chunkSourceUrl, "utf8"),
  ]);

  assert.match(selectionSource, /pub\(crate\) fn resolve/);
  assert.match(chunkSource, /impl AssetResolver for LocalSelectionRegistry/);
  assert.match(chunkSource, /self\.resolve\(handle, kind\)/);
  assert.doesNotMatch(chunkSource, /blocking_pick_file|blocking_save_file|DialogExt/);
  assert.doesNotMatch(chunkSource, /\.insert\(/);
});
