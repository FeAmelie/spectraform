use std::collections::BTreeMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri_plugin_dialog::DialogExt;

use super::local_asset_chunk::sha256_file;

pub const LOCAL_SELECTION_SCHEMA_VERSION: u16 = 1;
pub const DIGEST_RECEIPT_SCHEMA_VERSION: u16 = 1;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LocalSelectionKind {
    Svg,
    Wav,
    ExportTarget,
}

impl LocalSelectionKind {
    fn handle_prefix(self) -> &'static str {
        match self {
            Self::Svg => "svg",
            Self::Wav => "wav",
            Self::ExportTarget => "export",
        }
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalSelectionRequest {
    pub schema_version: u16,
    pub kind: LocalSelectionKind,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalSelection {
    pub schema_version: u16,
    pub handle: String,
    pub kind: LocalSelectionKind,
    pub name: String,
    pub size: u64,
    pub status: LocalSelectionStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub digest_receipt: Option<DigestReceipt>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DigestReceipt {
    pub schema_version: u16,
    pub handle: String,
    pub kind: LocalSelectionKind,
    pub sha256: String,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LocalSelectionStatus {
    Ready,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LocalSelectionOutcome {
    Selected,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalSelectionResponse {
    pub schema_version: u16,
    pub outcome: LocalSelectionOutcome,
    pub selection: Option<LocalSelection>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum LocalSelectionError {
    UnsupportedSchemaVersion { expected: u16, received: u16 },
    InvalidAuthorization { reason: &'static str },
    PathRejected { reason: &'static str },
    WrongFileType { expected: &'static str },
    NotAFile,
    MetadataUnavailable,
    DigestUnavailable,
    RegistryUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct AuthorizedSelection {
    kind: LocalSelectionKind,
    path: PathBuf,
}

#[derive(Debug, Default)]
pub struct LocalSelectionRegistry {
    next_id: AtomicU64,
    selections: Mutex<BTreeMap<String, AuthorizedSelection>>,
}

impl LocalSelectionRegistry {
    fn insert(
        &self,
        kind: LocalSelectionKind,
        path: PathBuf,
    ) -> Result<String, LocalSelectionError> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        let handle = format!("local-{}-{id:016x}", kind.handle_prefix());
        self.selections
            .lock()
            .map_err(|_| LocalSelectionError::RegistryUnavailable)?
            .insert(handle.clone(), AuthorizedSelection { kind, path });
        Ok(handle)
    }

    #[allow(dead_code)]
    pub(crate) fn resolve(&self, handle: &str, kind: LocalSelectionKind) -> Option<PathBuf> {
        let selections = self.selections.lock().ok()?;
        let selection = selections.get(handle)?;
        (selection.kind == kind).then(|| selection.path.clone())
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.selections.lock().expect("registry lock").len()
    }
}

pub trait TrustedDialogBoundary: Send + Sync {
    fn pick_one(&self, kind: LocalSelectionKind) -> Result<Option<PathBuf>, LocalSelectionError>;
}

struct NativeTrustedDialogBoundary {
    app: tauri::AppHandle,
}

impl TrustedDialogBoundary for NativeTrustedDialogBoundary {
    fn pick_one(&self, kind: LocalSelectionKind) -> Result<Option<PathBuf>, LocalSelectionError> {
        let selected = match kind {
            LocalSelectionKind::Svg => self
                .app
                .dialog()
                .file()
                .set_title("Select SVG artwork")
                .add_filter("SVG artwork", &["svg"])
                .blocking_pick_file(),
            LocalSelectionKind::Wav => self
                .app
                .dialog()
                .file()
                .set_title("Select WAV audio")
                .add_filter("WAV audio", &["wav"])
                .blocking_pick_file(),
            LocalSelectionKind::ExportTarget => self
                .app
                .dialog()
                .file()
                .set_title("Select export target")
                .blocking_save_file(),
        };

        selected
            .map(|path| {
                path.into_path()
                    .map_err(|_| LocalSelectionError::InvalidAuthorization {
                        reason: "native_dialog_path_unavailable",
                    })
            })
            .transpose()
    }
}

pub struct TrustedDialogState {
    boundary: Arc<dyn TrustedDialogBoundary>,
}

impl TrustedDialogState {
    pub fn native(app: tauri::AppHandle) -> Self {
        Self {
            boundary: Arc::new(NativeTrustedDialogBoundary { app }),
        }
    }
}

fn expected_extension(kind: LocalSelectionKind) -> Option<&'static str> {
    match kind {
        LocalSelectionKind::Svg => Some("svg"),
        LocalSelectionKind::Wav => Some("wav"),
        LocalSelectionKind::ExportTarget => None,
    }
}

fn validate_extension(path: &Path, kind: LocalSelectionKind) -> Result<(), LocalSelectionError> {
    let Some(expected) = expected_extension(kind) else {
        return Ok(());
    };
    let matches = path
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case(expected));
    if matches {
        Ok(())
    } else {
        Err(LocalSelectionError::WrongFileType { expected })
    }
}

fn reject_untrusted_path_shape(path: &Path) -> Result<(), LocalSelectionError> {
    if !path.is_absolute() {
        return Err(LocalSelectionError::PathRejected {
            reason: "non_absolute_path",
        });
    }
    if path
        .components()
        .any(|component| component == Component::ParentDir)
    {
        return Err(LocalSelectionError::PathRejected {
            reason: "traversal",
        });
    }
    Ok(())
}

fn authorize_existing_selection(path: &Path) -> Result<PathBuf, LocalSelectionError> {
    reject_untrusted_path_shape(path)?;
    let link_metadata =
        fs::symlink_metadata(path).map_err(|_| LocalSelectionError::PathRejected {
            reason: "selection_unavailable",
        })?;
    if link_metadata.file_type().is_symlink() {
        return Err(LocalSelectionError::PathRejected {
            reason: "symlink_escape",
        });
    }
    let canonical = path
        .canonicalize()
        .map_err(|_| LocalSelectionError::PathRejected {
            reason: "selection_unavailable",
        })?;
    if !canonical.is_file() {
        return Err(LocalSelectionError::NotAFile);
    }
    Ok(canonical)
}

fn authorize_export_target(path: &Path) -> Result<PathBuf, LocalSelectionError> {
    reject_untrusted_path_shape(path)?;
    let parent = path.parent().ok_or(LocalSelectionError::PathRejected {
        reason: "missing_parent",
    })?;
    let canonical_parent =
        parent
            .canonicalize()
            .map_err(|_| LocalSelectionError::PathRejected {
                reason: "selection_unavailable",
            })?;
    let name = path.file_name().ok_or(LocalSelectionError::PathRejected {
        reason: "missing_file_name",
    })?;
    Ok(canonical_parent.join(name))
}

fn authorize_local_selection(
    registry: &LocalSelectionRegistry,
    dialog: &dyn TrustedDialogBoundary,
    request: LocalSelectionRequest,
) -> Result<LocalSelectionResponse, LocalSelectionError> {
    if request.schema_version != LOCAL_SELECTION_SCHEMA_VERSION {
        return Err(LocalSelectionError::UnsupportedSchemaVersion {
            expected: LOCAL_SELECTION_SCHEMA_VERSION,
            received: request.schema_version,
        });
    }

    let Some(selected_path) = dialog.pick_one(request.kind)? else {
        return Ok(LocalSelectionResponse {
            schema_version: LOCAL_SELECTION_SCHEMA_VERSION,
            outcome: LocalSelectionOutcome::Cancelled,
            selection: None,
        });
    };
    let approved = match request.kind {
        LocalSelectionKind::Svg | LocalSelectionKind::Wav => {
            authorize_existing_selection(&selected_path)?
        }
        LocalSelectionKind::ExportTarget => authorize_export_target(&selected_path)?,
    };
    validate_extension(&approved, request.kind)?;

    let (name, size, sha256) = match request.kind {
        LocalSelectionKind::Svg | LocalSelectionKind::Wav => {
            let (size, sha256) =
                sha256_file(&approved).map_err(|_| LocalSelectionError::DigestUnavailable)?;
            (file_name(&approved)?, size, Some(sha256))
        }
        LocalSelectionKind::ExportTarget => (file_name(&approved)?, 0, None),
    };
    let handle = registry.insert(request.kind, approved)?;
    let digest_receipt = sha256.map(|sha256| DigestReceipt {
        schema_version: DIGEST_RECEIPT_SCHEMA_VERSION,
        handle: handle.clone(),
        kind: request.kind,
        sha256,
    });

    Ok(LocalSelectionResponse {
        schema_version: LOCAL_SELECTION_SCHEMA_VERSION,
        outcome: LocalSelectionOutcome::Selected,
        selection: Some(LocalSelection {
            schema_version: LOCAL_SELECTION_SCHEMA_VERSION,
            handle,
            kind: request.kind,
            name,
            size,
            status: LocalSelectionStatus::Ready,
            digest_receipt,
        }),
    })
}

fn file_name(path: &Path) -> Result<String, LocalSelectionError> {
    path.file_name()
        .and_then(|name| name.to_str())
        .filter(|name| !name.is_empty())
        .map(str::to_owned)
        .ok_or(LocalSelectionError::PathRejected {
            reason: "missing_file_name",
        })
}

#[tauri::command]
pub async fn register_local_selection(
    registry: tauri::State<'_, LocalSelectionRegistry>,
    dialog: tauri::State<'_, TrustedDialogState>,
    request: LocalSelectionRequest,
) -> Result<LocalSelectionResponse, LocalSelectionError> {
    authorize_local_selection(&registry, dialog.boundary.as_ref(), request)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

    use serde_json::json;

    use super::*;
    use crate::commands::local_asset_chunk::{
        LocalAssetChunkConfig, LocalAssetChunkRequest, read_registered_local_asset_chunk,
    };

    static FIXTURE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    struct StubTrustedDialog {
        selected: Option<PathBuf>,
        calls: AtomicUsize,
    }

    impl StubTrustedDialog {
        fn returning(selected: Option<PathBuf>) -> Self {
            Self {
                selected,
                calls: AtomicUsize::new(0),
            }
        }

        fn calls(&self) -> usize {
            self.calls.load(Ordering::Relaxed)
        }
    }

    impl TrustedDialogBoundary for StubTrustedDialog {
        fn pick_one(
            &self,
            _kind: LocalSelectionKind,
        ) -> Result<Option<PathBuf>, LocalSelectionError> {
            self.calls.fetch_add(1, Ordering::Relaxed);
            Ok(self.selected.clone())
        }
    }

    struct Fixture {
        base: PathBuf,
        selected_root: PathBuf,
        outside_root: PathBuf,
    }

    impl Fixture {
        fn create() -> Self {
            let sequence = FIXTURE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let base = std::env::temp_dir().join(format!(
                "spectraform-local-selection-{}-{sequence}",
                std::process::id()
            ));
            let selected_root = base.join("selected");
            let outside_root = base.join("outside");
            fs::create_dir_all(&selected_root).expect("selected root must be created");
            fs::create_dir_all(&outside_root).expect("outside root must be created");
            fs::write(selected_root.join("mask.svg"), b"synthetic-svg")
                .expect("synthetic SVG twin must be created");
            fs::write(selected_root.join("sound.wav"), b"synthetic-wav")
                .expect("synthetic WAV twin must be created");
            fs::write(outside_root.join("private.svg"), b"outside")
                .expect("synthetic outside twin must be created");
            Self {
                base,
                selected_root,
                outside_root,
            }
        }

        fn request(kind: LocalSelectionKind) -> LocalSelectionRequest {
            LocalSelectionRequest {
                schema_version: 1,
                kind,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.base).expect("fixture root must be removable");
        }
    }

    #[test]
    fn trusted_dialog_registers_one_svg_and_keeps_its_path_behind_an_opaque_handle() {
        let fixture = Fixture::create();
        let registry = LocalSelectionRegistry::default();
        let dialog = StubTrustedDialog::returning(Some(fixture.selected_root.join("mask.svg")));
        let response = authorize_local_selection(
            &registry,
            &dialog,
            Fixture::request(LocalSelectionKind::Svg),
        )
        .expect("selected SVG must be accepted");
        let selection = response.selection.expect("selection must be present");

        assert_eq!(dialog.calls(), 1);
        assert_eq!(selection.name, "mask.svg");
        assert_eq!(selection.size, 13);
        let receipt = selection
            .digest_receipt
            .as_ref()
            .expect("accepted SVG must include a digest receipt");
        assert_eq!(receipt.schema_version, DIGEST_RECEIPT_SCHEMA_VERSION);
        assert_eq!(receipt.handle, selection.handle);
        assert_eq!(receipt.kind, LocalSelectionKind::Svg);
        assert_eq!(receipt.sha256.len(), 64);
        assert!(
            receipt
                .sha256
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        );
        assert!(!selection.handle.contains("mask.svg"));
        assert!(
            !selection
                .handle
                .contains(fixture.selected_root.to_string_lossy().as_ref())
        );
        assert_eq!(
            registry.resolve(&selection.handle, LocalSelectionKind::Svg),
            Some(
                fixture
                    .selected_root
                    .join("mask.svg")
                    .canonicalize()
                    .expect("fixture must canonicalize")
            )
        );
        let first_chunk = read_registered_local_asset_chunk(
            &registry,
            LocalAssetChunkConfig::default(),
            LocalAssetChunkRequest {
                schema_version: 1,
                handle: receipt.handle.clone(),
                kind: receipt.kind,
                sha256: receipt.sha256.clone(),
                offset: 0,
                length: selection.size,
            },
        );
        assert_eq!(first_chunk.error, None);
        assert_eq!(first_chunk.bytes, b"synthetic-svg");
    }

    #[test]
    fn export_target_keeps_v1_semantics_without_a_digest_receipt() {
        let fixture = Fixture::create();
        let registry = LocalSelectionRegistry::default();
        let target = fixture.selected_root.join("render.mp4");
        let dialog = StubTrustedDialog::returning(Some(target));
        let response = authorize_local_selection(
            &registry,
            &dialog,
            Fixture::request(LocalSelectionKind::ExportTarget),
        )
        .expect("export target must be accepted");
        let selection = response.selection.expect("selection must be present");

        assert_eq!(selection.kind, LocalSelectionKind::ExportTarget);
        assert_eq!(selection.digest_receipt, None);
        assert_eq!(selection.size, 0);
    }

    #[test]
    fn cancellation_opens_once_and_does_not_change_the_registry() {
        let registry = LocalSelectionRegistry::default();
        let dialog = StubTrustedDialog::returning(None);
        let response = authorize_local_selection(
            &registry,
            &dialog,
            Fixture::request(LocalSelectionKind::Wav),
        )
        .expect("cancellation must be successful");

        assert_eq!(dialog.calls(), 1);
        assert_eq!(response.outcome, LocalSelectionOutcome::Cancelled);
        assert_eq!(response.selection, None);
        assert_eq!(registry.len(), 0);
    }

    #[test]
    fn forged_webview_paths_fail_deserialization_without_registry_mutation() {
        let registry = LocalSelectionRegistry::default();
        for forged in [
            json!({"schemaVersion": 1, "kind": "svg", "selectedPath": "/tmp/private.svg"}),
            json!({"schemaVersion": 1, "kind": "wav", "authorizedRoot": "/tmp"}),
            json!({
                "schemaVersion": 1,
                "kind": "svg",
                "dialogSelection": {
                    "authorizedRoot": "/tmp",
                    "selectedPath": "/tmp/private.svg"
                }
            }),
        ] {
            assert!(serde_json::from_value::<LocalSelectionRequest>(forged).is_err());
        }
        assert_eq!(registry.len(), 0);
    }

    #[test]
    fn injected_boundary_rejects_traversal_and_wrong_file_types_with_defined_errors() {
        let fixture = Fixture::create();
        let registry = LocalSelectionRegistry::default();
        let traversal = fixture
            .selected_root
            .join("nested/../../outside/private.svg");
        let traversal_dialog = StubTrustedDialog::returning(Some(traversal));
        assert_eq!(
            authorize_local_selection(
                &registry,
                &traversal_dialog,
                Fixture::request(LocalSelectionKind::Svg),
            ),
            Err(LocalSelectionError::PathRejected {
                reason: "traversal"
            })
        );

        let wrong_type =
            StubTrustedDialog::returning(Some(fixture.selected_root.join("sound.wav")));
        assert_eq!(
            authorize_local_selection(
                &registry,
                &wrong_type,
                Fixture::request(LocalSelectionKind::Svg),
            ),
            Err(LocalSelectionError::WrongFileType { expected: "svg" })
        );
        assert_eq!(registry.len(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn injected_boundary_rejects_a_symlink_escape_with_a_defined_error() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::create();
        let registry = LocalSelectionRegistry::default();
        let escape = fixture.selected_root.join("escape.svg");
        symlink(fixture.outside_root.join("private.svg"), &escape)
            .expect("synthetic symlink must be created");
        let dialog = StubTrustedDialog::returning(Some(escape));

        assert_eq!(
            authorize_local_selection(
                &registry,
                &dialog,
                Fixture::request(LocalSelectionKind::Svg),
            ),
            Err(LocalSelectionError::PathRejected {
                reason: "symlink_escape"
            })
        );
        assert_eq!(registry.len(), 0);
    }
}
