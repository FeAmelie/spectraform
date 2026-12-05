import type { ConfigFamily } from "../../config/registry.ts";

export const PROJECT_COMMAND_CONTRACT_VERSION = 1 as const;
export const PROJECT_LAYOUT_VERSION = 1 as const;
export const LOCAL_SELECTION_SCHEMA_VERSION = 1 as const;
export const DIGEST_RECEIPT_SCHEMA_VERSION = 1 as const;

export const PROJECT_CONFIG_REFERENCES = Object.freeze({
  app: "config/app.yaml",
  audio: "config/audio.yaml",
  asset: "config/asset.yaml",
  mapping: "config/mapping.yaml",
  palette: "config/palette.yaml",
  scene: "config/scene.yaml",
  show: "config/show.yaml",
  import: "config/import.yaml",
  contrast: "config/contrast.yaml",
  export: "config/export.yaml",
} satisfies Record<ConfigFamily, string>);

export type ProjectConfigReferences = Readonly<Record<ConfigFamily, string>>;
export type ProjectConfigSources = Readonly<Record<ConfigFamily, string>>;

export type LocalSelectionKind = "svg" | "wav" | "export_target";
export type LocalSelectionStatus = "ready";

export interface DigestReceipt {
  readonly schemaVersion: typeof DIGEST_RECEIPT_SCHEMA_VERSION;
  readonly handle: string;
  readonly kind: Extract<LocalSelectionKind, "svg" | "wav">;
  readonly sha256: string;
}

export interface LocalSelection {
  readonly schemaVersion: typeof LOCAL_SELECTION_SCHEMA_VERSION;
  readonly handle: string;
  readonly kind: LocalSelectionKind;
  readonly name: string;
  readonly size: number;
  readonly status: LocalSelectionStatus;
  readonly digestReceipt?: DigestReceipt;
}

export interface LocalSelectionContext {
  readonly svg?: LocalSelection;
  readonly wav?: LocalSelection;
  readonly exportTarget?: LocalSelection;
}

interface LocalSelectionResponse {
  readonly schemaVersion: number;
  readonly outcome: "selected" | "cancelled";
  readonly selection: LocalSelection | null;
}

export interface ProjectSnapshotResponse {
  readonly commandContractVersion: typeof PROJECT_COMMAND_CONTRACT_VERSION;
  readonly projectLayoutVersion: typeof PROJECT_LAYOUT_VERSION;
  readonly projectRoot: string;
  readonly sources: ProjectConfigSources;
}

export type ProjectInvoker = <Result>(
  command: string,
  args: Record<string, unknown>,
) => Promise<Result>;

type TauriInternals = { invoke: ProjectInvoker };

function defaultInvoker<Result>(command: string, args: Record<string, unknown>): Promise<Result> {
  const internals = (globalThis as typeof globalThis & { __TAURI_INTERNALS__?: TauriInternals })
    .__TAURI_INTERNALS__;
  if (!internals) return Promise.reject(new Error("Tauri IPC is unavailable"));
  return internals.invoke<Result>(command, args);
}

export function readProjectSnapshot(
  projectRoot: string,
  configFiles: ProjectConfigReferences = PROJECT_CONFIG_REFERENCES,
  invoke: ProjectInvoker = defaultInvoker,
): Promise<ProjectSnapshotResponse> {
  return invoke<ProjectSnapshotResponse>("load_project_snapshot", {
    request: {
      commandContractVersion: PROJECT_COMMAND_CONTRACT_VERSION,
      projectLayoutVersion: PROJECT_LAYOUT_VERSION,
      projectRoot,
      configFiles,
    },
  });
}

function contextKey(kind: LocalSelectionKind): keyof LocalSelectionContext {
  if (kind === "export_target") return "exportTarget";
  return kind;
}

function assertSelectionResponse(
  response: LocalSelectionResponse,
  expectedKind: LocalSelectionKind,
): LocalSelection | null {
  if (response.schemaVersion !== LOCAL_SELECTION_SCHEMA_VERSION) {
    throw new Error("Unsupported LocalSelection schema version");
  }
  if (response.outcome === "cancelled") {
    if (response.selection !== null) throw new Error("Invalid cancelled LocalSelection response");
    return null;
  }
  if (response.outcome !== "selected") throw new Error("Invalid LocalSelection outcome");
  const selection = response.selection;
  if (
    !selection ||
    selection.schemaVersion !== LOCAL_SELECTION_SCHEMA_VERSION ||
    selection.kind !== expectedKind ||
    selection.status !== "ready" ||
    typeof selection.name !== "string" ||
    selection.name.length === 0 ||
    typeof selection.handle !== "string" ||
    selection.handle.length === 0 ||
    !Number.isSafeInteger(selection.size) ||
    selection.size < 0
  ) {
    throw new Error("Invalid LocalSelection response");
  }
  const receipt = selection.digestReceipt;
  if (expectedKind === "svg" || expectedKind === "wav") {
    if (
      !receipt ||
      receipt.schemaVersion !== DIGEST_RECEIPT_SCHEMA_VERSION ||
      receipt.handle !== selection.handle ||
      receipt.kind !== selection.kind ||
      !/^[a-f\d]{64}$/.test(receipt.sha256)
    ) {
      throw new Error("Invalid LocalSelection response");
    }
  } else if (receipt !== undefined) {
    throw new Error("Invalid LocalSelection response");
  }
  return selection;
}

export async function selectOneLocalFile(
  kind: LocalSelectionKind,
  currentContext: LocalSelectionContext,
  invoke: ProjectInvoker = defaultInvoker,
): Promise<LocalSelectionContext> {
  const response = await invoke<LocalSelectionResponse>("register_local_selection", {
    request: {
      schemaVersion: LOCAL_SELECTION_SCHEMA_VERSION,
      kind,
    },
  });
  const selection = assertSelectionResponse(response, kind);
  if (selection === null) return currentContext;
  return Object.freeze({ ...currentContext, [contextKey(kind)]: Object.freeze(selection) });
}
