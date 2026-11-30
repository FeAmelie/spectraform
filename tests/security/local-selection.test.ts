import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  LOCAL_SELECTION_SCHEMA_VERSION,
  selectOneLocalFile,
  type LocalSelection,
  type LocalSelectionContext,
  type LocalSelectionKind,
  type NativeDialogOptions,
  type ProjectInvoker,
} from "../../src/platform/tauri/projectCommand.ts";

const rustSourceUrl = new URL("../../src-tauri/src/commands/local_selection.rs", import.meta.url);

function selection(kind: LocalSelectionKind, name: string, size: number): LocalSelection {
  return {
    schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
    handle: `local-${kind}-0000000000000001`,
    kind,
    name,
    size,
    status: "ready",
  };
}

function successfulInvoker(selected: LocalSelection): ProjectInvoker {
  return async (command, args) => {
    assert.equal(command, "register_local_selection");
    assert.deepEqual(args, {
      request: {
        schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
        kind: selected.kind,
        dialogSelection: {
          authorizedRoot: "/synthetic/authorized",
          selectedPath: `/synthetic/authorized/${selected.name}`,
        },
      },
    });
    return {
      schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
      outcome: "selected",
      selection: selected,
    } as never;
  };
}

test("SVG and WAV dialogs select exactly one item and expose display-safe metadata", async () => {
  const seenOptions: NativeDialogOptions[] = [];
  const openDialog = (name: string) => async (options: NativeDialogOptions) => {
    seenOptions.push(options);
    return {
      authorizedRoot: "/synthetic/authorized",
      selectedPath: `/synthetic/authorized/${name}`,
    };
  };
  let context: LocalSelectionContext = Object.freeze({});
  const svg = selection("svg", "mask.svg", 128);
  context = await selectOneLocalFile("svg", context, openDialog(svg.name), successfulInvoker(svg));
  const wav = selection("wav", "sound.wav", 4096);
  context = await selectOneLocalFile("wav", context, openDialog(wav.name), successfulInvoker(wav));

  assert.deepEqual(seenOptions, [
    { kind: "svg", multiple: false, extensions: ["svg"] },
    { kind: "wav", multiple: false, extensions: ["wav"] },
  ]);
  assert.deepEqual(context.svg, svg);
  assert.deepEqual(context.wav, wav);
  assert.equal("selectedPath" in context.svg!, false);
  assert.equal("authorizedRoot" in context.wav!, false);
});

test("dialog cancellation preserves the last valid context by identity", async () => {
  const previous = Object.freeze({ svg: selection("svg", "last-valid.svg", 64) });
  let invoked = false;
  const invoke: ProjectInvoker = async () => {
    invoked = true;
    throw new Error("cancelled selection must not invoke native registration");
  };

  const result = await selectOneLocalFile("svg", previous, async () => null, invoke);

  assert.equal(result, previous);
  assert.equal(invoked, false);
});

test("unknown schema and mismatched selection kinds fail closed without replacing context", async () => {
  const previous = Object.freeze({ wav: selection("wav", "last-valid.wav", 512) });
  const dialog = async () => ({
    authorizedRoot: "/synthetic/authorized",
    selectedPath: "/synthetic/authorized/new.wav",
  });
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
    () => selectOneLocalFile("wav", previous, dialog, wrongSchema),
    /Unsupported LocalSelection schema version/,
  );
  await assert.rejects(
    () => selectOneLocalFile("wav", previous, dialog, wrongKind),
    /Invalid LocalSelection response/,
  );
  await assert.rejects(
    () => selectOneLocalFile("wav", previous, dialog, unknownOutcome),
    /Invalid LocalSelection outcome/,
  );
  assert.equal(previous.wav?.name, "last-valid.wav");
});

test("native registration defines traversal, symlink and visible-authorization errors without logging paths", async () => {
  const source = await readFile(rustSourceUrl, "utf8");

  assert.match(source, /reason: "traversal"/);
  assert.match(source, /reason: "symlink_escape"/);
  assert.match(source, /reason: "not_visibly_authorized"/);
  assert.match(source, /native_dialog_authorization_required/);
  assert.match(source, /authorize_existing/);
  assert.match(source, /authorize_new_file/);
  assert.doesNotMatch(source, /println!|eprintln!|dbg!|tracing::|log::/);
});
