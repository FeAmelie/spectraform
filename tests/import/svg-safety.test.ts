import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { assetConfigSchemaV1 } from "../../src/config/schemas/asset.ts";
import {
  MAX_SAFE_SVG_BYTES,
  SAFE_SVG_DOCUMENT_SCHEMA_VERSION,
  SVG_IMPORT_CHUNK_BYTES,
  SVG_SANITIZER_REVISION,
  SvgSafetyError,
  analyzeSvgBytes,
  loadSafeSvgDocument,
  type SvgRejectionCode,
} from "../../src/import/SvgSafety.ts";
import {
  DIGEST_RECEIPT_SCHEMA_VERSION,
  LOCAL_SELECTION_SCHEMA_VERSION,
  type LocalSelection,
  type ProjectInvoker,
} from "../../src/platform/tauri/projectCommand.ts";
import { FG_READY_STATE, FOUNDATION_PASS_ORDER } from "../../src/visual/RenderGraph.ts";
import { SVG_FOREGROUND_READY_REQUIRED } from "../../src/visual/passes/SvgForegroundPass.ts";
import { createSyntheticSvg } from "../fixtures/generators/svg.ts";

const encoder = new TextEncoder();

function digest(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function selection(bytes: Uint8Array, handle = "opaque-svg-safe-preview"): LocalSelection {
  return {
    schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
    handle,
    kind: "svg",
    name: "generated.svg",
    size: bytes.byteLength,
    status: "ready",
    digestReceipt: {
      schemaVersion: DIGEST_RECEIPT_SCHEMA_VERSION,
      handle,
      kind: "svg",
      sha256: digest(bytes),
    },
  };
}

function chunkInvoker(bytes: Uint8Array, requests: Array<Record<string, unknown>>): ProjectInvoker {
  return async (command, args) => {
    assert.equal(command, "read_local_asset_chunk_command");
    const request = args.request as {
      schemaVersion: number;
      handle: string;
      kind: string;
      sha256: string;
      offset: number;
      length: number;
    };
    requests.push(request);
    assert.equal(request.schemaVersion, 1);
    assert.equal(request.kind, "svg");
    assert.equal(request.length <= SVG_IMPORT_CHUNK_BYTES, true);
    assert.equal(request.length <= 1024 * 1024, true);
    assert.equal(JSON.stringify(request).includes("path"), false);
    return {
      schemaVersion: 1,
      handle: request.handle,
      kind: "svg",
      sha256: request.sha256,
      offset: request.offset,
      totalSize: bytes.byteLength,
      bytes: [...bytes.subarray(request.offset, request.offset + request.length)],
      error: null,
    } as never;
  };
}

test("a generated passive SVG is assembled monotonically and remains byte-identical", async () => {
  const source = createSyntheticSvg(42);
  const bytes = encoder.encode(source);
  const requests: Array<Record<string, unknown>> = [];

  const document = await loadSafeSvgDocument(selection(bytes), chunkInvoker(bytes, requests));

  assert.equal(document.schemaVersion, SAFE_SVG_DOCUMENT_SCHEMA_VERSION);
  assert.equal(document.sanitizer.revision, SVG_SANITIZER_REVISION);
  assert.equal(document.sourceText, source);
  assert.deepEqual(document.sourceBytes, [...bytes]);
  assert.equal(document.contentSha256, digest(bytes));
  assert.deepEqual(document.sourceHashes, {
    beforeImport: digest(bytes),
    afterAnalysis: digest(bytes),
    afterPreviewPreparation: digest(bytes),
  });
  assert.equal(document.intrinsic.width, 128);
  assert.equal(document.intrinsic.height, 128);
  assert.deepEqual(document.intrinsic.viewBox, [0, 0, 128, 128]);
  assert.deepEqual(
    requests.map(({ offset, length }) => ({ offset, length })),
    [{ offset: 0, length: bytes.byteLength }],
  );
  assert.equal(Object.isFrozen(document), true);
  assert.equal(Object.isFrozen(document.sourceBytes), true);
  assert.equal(document.rejectionCode, null);
  assert.equal(document.preview.lifecycle, "local-inline");
  assert.equal(document.preview.remoteRequestsAllowed, false);

  const contract = JSON.stringify(document);
  for (const forbidden of [
    "foregroundId",
    "hierarchy",
    "roleMap",
    "transform",
    "pivot",
    "clip",
    "palette",
    "deformation",
    "animation",
    "mesh",
    "compositor",
    "passOrder",
  ]) {
    assert.equal(contract.includes(forbidden), false);
  }
  assert.deepEqual(FOUNDATION_PASS_ORDER, [
    "background",
    "deformation",
    "svg-foreground",
    "fx",
    "contrast",
    "composite",
  ]);
  assert.equal(SVG_FOREGROUND_READY_REQUIRED, false);
  assert.equal(FG_READY_STATE, "blocked");

  const assetMetadata = {
    schema_version: 1,
    id: "generated-safe-svg",
    source: {
      kind: "local-file",
      opaque_ref: "opaque-svg-safe-preview",
      content_sha256: digest(bytes),
    },
    original_policy: "immutable",
    safe_svg: {
      schema_version: 1,
      content_sha256: digest(bytes),
      sanitizer_revision: SVG_SANITIZER_REVISION,
      source_policy: "immutable",
    },
  };
  assert.equal(assetConfigSchemaV1.safeParse(assetMetadata).success, true);
  assert.equal(
    assetConfigSchemaV1.safeParse({
      ...assetMetadata,
      safe_svg: { ...assetMetadata.safe_svg, content_sha256: "f".repeat(64) },
    }).success,
    false,
  );
});

const attacks: ReadonlyArray<readonly [name: string, source: string, expected: SvgRejectionCode]> =
  [
    ["script", '<svg viewBox="0 0 1 1"><script>1</script></svg>', "active_element"],
    ["event-handler", '<svg viewBox="0 0 1 1" onload="alert(1)"><path/></svg>', "event_handler"],
    [
      "external-href",
      '<svg viewBox="0 0 1 1"><image href=https://example.invalid/x /></svg>',
      "external_reference",
    ],
    [
      "data-href",
      '<svg viewBox="0 0 1 1"><image href="data:image/svg+xml,x"/></svg>',
      "external_reference",
    ],
    ["foreign-object", '<svg viewBox="0 0 1 1"><foreignObject/></svg>', "foreign_object"],
    [
      "style-element",
      '<svg viewBox="0 0 1 1"><style>path{fill:red}</style></svg>',
      "style_content",
    ],
    ["style-attribute", '<svg viewBox="0 0 1 1"><path style="fill:red"/></svg>', "style_content"],
    ["css-url", '<svg viewBox="0 0 1 1"><path fill="url(https://x)"/></svg>', "external_reference"],
    ["doctype", '<!DOCTYPE svg><svg viewBox="0 0 1 1"></svg>', "doctype"],
    ["entity", '<!ENTITY x "y"><svg viewBox="0 0 1 1"></svg>', "doctype"],
    ["animation", '<svg viewBox="0 0 1 1"><animate attributeName="x"/></svg>', "active_element"],
    ["iframe", '<svg viewBox="0 0 1 1"><iframe/></svg>', "active_element"],
  ];

const cssEscapeAttacks: ReadonlyArray<readonly [name: string, source: string]> = [
  [
    "short-hex-escape",
    String.raw`<svg viewBox="0 0 1 1"><path fill="u\72l(https://example.invalid/a#p)"/></svg>`,
  ],
  [
    "leading-hex-escape",
    String.raw`<svg viewBox="0 0 1 1"><path stroke="\75rl(https://example.invalid/b#p)"/></svg>`,
  ],
  [
    "six-digit-hex-escape",
    String.raw`<svg viewBox="0 0 1 1"><path fill="u\000072l(https://example.invalid/c#p)"/></svg>`,
  ],
  [
    "fully-escaped-url",
    String.raw`<svg viewBox="0 0 1 1"><path fill="\75\72\6c(https://example.invalid/d#p)"/></svg>`,
  ],
  [
    "comment-split-url",
    '<svg viewBox="0 0 1 1"><path fill="u/**/rl(https://example.invalid/e#p)"/></svg>',
  ],
  [
    "entity-obfuscated-url",
    '<svg viewBox="0 0 1 1"><path fill="u&#x72;l(https://example.invalid/f#p)"/></svg>',
  ],
  [
    "escaped-filter-reference",
    String.raw`<svg viewBox="0 0 1 1"><path filter="u\72l(https://example.invalid/g#p)"/></svg>`,
  ],
  [
    "terminated-hex-escape",
    String.raw`<svg viewBox="0 0 1 1"><path fill="u\72 l(https://example.invalid/h#p)"/></svg>`,
  ],
];

test("12 named generated attack fixtures produce 12 defined fail-closed rejections", async () => {
  assert.equal(attacks.length, 12);
  for (const [name, source, expected] of attacks) {
    const bytes = encoder.encode(source);
    await assert.rejects(
      () => analyzeSvgBytes(bytes, digest(bytes)),
      (error: unknown) => {
        assert.ok(error instanceof SvgSafetyError, name);
        assert.equal(error.code, expected, name);
        return true;
      },
    );
  }
});

test("CSS escapes, comments, and entities cannot hide external presentation references", async () => {
  assert.equal(cssEscapeAttacks.length, 8);
  for (const [name, source] of cssEscapeAttacks) {
    const bytes = encoder.encode(source);
    await assert.rejects(
      () => analyzeSvgBytes(bytes, digest(bytes)),
      (error: unknown) => {
        assert.ok(error instanceof SvgSafetyError, name);
        assert.equal(error.code, "external_reference", name);
        return true;
      },
    );
  }
});

test("presentation values are allowlisted while local paint-server references remain passive", async () => {
  const source = [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4">',
    '  <defs><linearGradient id="g"><stop offset="0" stop-color="#7049ff"/></linearGradient></defs>',
    '  <rect width="4" height="4" fill="url(#g)" stroke="rgb(255, 255, 255)"/>',
    "</svg>",
  ].join("\n");
  const bytes = encoder.encode(source);
  const document = await analyzeSvgBytes(bytes, digest(bytes));
  assert.equal(document.sourceText, source);

  const unsafe = encoder.encode('<svg viewBox="0 0 1 1"><path fill="var(--remote-paint)"/></svg>');
  await assert.rejects(
    () => analyzeSvgBytes(unsafe, digest(unsafe)),
    (error: unknown) => error instanceof SvgSafetyError && error.code === "unsafe_presentation",
  );
});

test("invalid receipts and oversized selections fail before any chunk or parser input", async () => {
  const bytes = encoder.encode(createSyntheticSvg(7));
  const valid = selection(bytes);
  const invalid: LocalSelection[] = [
    { ...valid, digestReceipt: undefined },
    { ...valid, digestReceipt: { ...valid.digestReceipt!, schemaVersion: 2 as 1 } },
    { ...valid, digestReceipt: { ...valid.digestReceipt!, handle: "stale-handle" } },
    { ...valid, digestReceipt: { ...valid.digestReceipt!, kind: "wav" } },
    { ...valid, digestReceipt: { ...valid.digestReceipt!, sha256: "A".repeat(64) } },
    { ...valid, size: MAX_SAFE_SVG_BYTES + 1 },
  ];
  let chunkCalls = 0;
  const invoker: ProjectInvoker = async () => {
    chunkCalls += 1;
    throw new Error("must not be called");
  };

  for (const candidate of invalid) {
    await assert.rejects(() => loadSafeSvgDocument(candidate, invoker), SvgSafetyError);
  }
  assert.equal(chunkCalls, 0);
});

test("a rejected chunk or mismatched range exposes no bytes to SVG analysis", async () => {
  const bytes = encoder.encode(createSyntheticSvg(9));
  const selected = selection(bytes);
  const rejected: ProjectInvoker = async (_command, args) => {
    const request = args.request as Record<string, unknown>;
    return {
      schemaVersion: 1,
      handle: request.handle,
      kind: "svg",
      sha256: request.sha256,
      offset: request.offset,
      totalSize: null,
      bytes: [],
      error: "range_out_of_bounds",
    } as never;
  };
  await assert.rejects(
    () => loadSafeSvgDocument(selected, rejected),
    (error: unknown) => error instanceof SvgSafetyError && error.code === "chunk_rejected",
  );

  const wrongTotal: ProjectInvoker = async (_command, args) => {
    const request = args.request as {
      handle: string;
      sha256: string;
      offset: number;
      length: number;
    };
    return {
      schemaVersion: 1,
      handle: request.handle,
      kind: "svg",
      sha256: request.sha256,
      offset: request.offset,
      totalSize: bytes.byteLength + 1,
      bytes: [...bytes.subarray(request.offset, request.offset + request.length)],
      error: null,
    } as never;
  };
  await assert.rejects(
    () => loadSafeSvgDocument(selected, wrongTotal),
    (error: unknown) =>
      error instanceof SvgSafetyError && error.code === "chunk_contract_violation",
  );
});
