use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::security::path_policy::{CanonicalPathPolicy, PathPolicyError, PathScope};

pub const LOCAL_SELECTION_SCHEMA_VERSION: u16 = 1;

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
#[serde(rename_all = "camelCase")]
pub struct NativeDialogSelection {
    pub authorized_root: String,
    pub selected_path: String,
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalSelectionRequest {
    pub schema_version: u16,
    pub kind: LocalSelectionKind,
    /// `None` is the only cancellation representation. A path is accepted only
    /// together with the directory visibly authorized by the native dialog.
    pub dialog_selection: Option<NativeDialogSelection>,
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
}

fn path_error_reason(error: &PathPolicyError) -> &'static str {
    match error {
        PathPolicyError::NonAbsolutePath => "non_absolute_path",
        PathPolicyError::ForeignPlatformPath => "foreign_platform_path",
        PathPolicyError::Traversal => "traversal",
        PathPolicyError::RootUnavailable => "authorization_root_unavailable",
        PathPolicyError::RootIsNotDirectory => "authorization_root_not_directory",
        PathPolicyError::CandidateUnavailable => "selection_unavailable",
        PathPolicyError::MissingFileName => "missing_file_name",
        PathPolicyError::OutsideApprovedRoot => "not_visibly_authorized",
        PathPolicyError::SymlinkEscape => "symlink_escape",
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

fn authorize_local_selection(
    registry: &LocalSelectionRegistry,
    request: LocalSelectionRequest,
) -> Result<LocalSelectionResponse, LocalSelectionError> {
    if request.schema_version != LOCAL_SELECTION_SCHEMA_VERSION {
        return Err(LocalSelectionError::UnsupportedSchemaVersion {
            expected: LOCAL_SELECTION_SCHEMA_VERSION,
            received: request.schema_version,
        });
    }

    let Some(dialog_selection) = request.dialog_selection else {
        return Ok(LocalSelectionResponse {
            schema_version: LOCAL_SELECTION_SCHEMA_VERSION,
            outcome: LocalSelectionOutcome::Cancelled,
            selection: None,
        });
    };
    if dialog_selection.authorized_root.is_empty() || dialog_selection.selected_path.is_empty() {
        return Err(LocalSelectionError::InvalidAuthorization {
            reason: "native_dialog_authorization_required",
        });
    }

    let root = PathBuf::from(dialog_selection.authorized_root);
    let selected = PathBuf::from(dialog_selection.selected_path);
    let policy = CanonicalPathPolicy::new(&root, &root, &root).map_err(|error| {
        LocalSelectionError::InvalidAuthorization {
            reason: path_error_reason(&error),
        }
    })?;
    let approved = match request.kind {
        LocalSelectionKind::Svg | LocalSelectionKind::Wav => policy
            .authorize_existing(PathScope::Project, &selected)
            .map_err(|error| LocalSelectionError::PathRejected {
                reason: path_error_reason(&error),
            })?,
        LocalSelectionKind::ExportTarget => policy
            .authorize_new_file(PathScope::Export, &selected)
            .map_err(|error| LocalSelectionError::PathRejected {
                reason: path_error_reason(&error),
            })?,
    };
    validate_extension(&approved, request.kind)?;

    let (name, size) = match request.kind {
        LocalSelectionKind::Svg | LocalSelectionKind::Wav => {
            let metadata =
                fs::metadata(&approved).map_err(|_| LocalSelectionError::MetadataUnavailable)?;
            if !metadata.is_file() {
                return Err(LocalSelectionError::NotAFile);
            }
            (file_name(&approved)?, metadata.len())
        }
        LocalSelectionKind::ExportTarget => (file_name(&approved)?, 0),
    };
    let handle = registry.insert(request.kind, approved)?;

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
pub fn register_local_selection(
    registry: tauri::State<'_, LocalSelectionRegistry>,
    request: LocalSelectionRequest,
) -> Result<LocalSelectionResponse, LocalSelectionError> {
    authorize_local_selection(&registry, request)
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    static FIXTURE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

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

        fn request(&self, kind: LocalSelectionKind, selected: PathBuf) -> LocalSelectionRequest {
            LocalSelectionRequest {
                schema_version: 1,
                kind,
                dialog_selection: Some(NativeDialogSelection {
                    authorized_root: self.selected_root.to_string_lossy().into_owned(),
                    selected_path: selected.to_string_lossy().into_owned(),
                }),
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.base).expect("fixture root must be removable");
        }
    }

    #[test]
    fn registers_metadata_and_keeps_the_path_behind_an_opaque_handle() {
        let fixture = Fixture::create();
        let registry = LocalSelectionRegistry::default();
        let response = authorize_local_selection(
            &registry,
            fixture.request(
                LocalSelectionKind::Svg,
                fixture.selected_root.join("mask.svg"),
            ),
        )
        .expect("selected SVG must be accepted");
        let selection = response.selection.expect("selection must be present");

        assert_eq!(selection.name, "mask.svg");
        assert_eq!(selection.size, 13);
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
    }

    #[test]
    fn cancellation_returns_no_selection_and_does_not_change_the_registry() {
        let registry = LocalSelectionRegistry::default();
        let response = authorize_local_selection(
            &registry,
            LocalSelectionRequest {
                schema_version: 1,
                kind: LocalSelectionKind::Wav,
                dialog_selection: None,
            },
        )
        .expect("cancellation must be successful");

        assert_eq!(response.outcome, LocalSelectionOutcome::Cancelled);
        assert_eq!(response.selection, None);
        assert!(
            registry
                .selections
                .lock()
                .expect("registry lock")
                .is_empty()
        );
    }

    #[test]
    fn rejects_traversal_outside_and_wrong_file_types_with_defined_errors() {
        let fixture = Fixture::create();
        let registry = LocalSelectionRegistry::default();
        let traversal = fixture
            .selected_root
            .join("nested/../../outside/private.svg");
        assert_eq!(
            authorize_local_selection(
                &registry,
                fixture.request(LocalSelectionKind::Svg, traversal)
            ),
            Err(LocalSelectionError::PathRejected {
                reason: "traversal"
            })
        );
        assert_eq!(
            authorize_local_selection(
                &registry,
                fixture.request(
                    LocalSelectionKind::Svg,
                    fixture.outside_root.join("private.svg")
                )
            ),
            Err(LocalSelectionError::PathRejected {
                reason: "not_visibly_authorized"
            })
        );
        assert_eq!(
            authorize_local_selection(
                &registry,
                fixture.request(
                    LocalSelectionKind::Svg,
                    fixture.selected_root.join("sound.wav")
                )
            ),
            Err(LocalSelectionError::WrongFileType { expected: "svg" })
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_a_symlink_escape_with_a_defined_error() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::create();
        let registry = LocalSelectionRegistry::default();
        let escape = fixture.selected_root.join("escape.svg");
        symlink(fixture.outside_root.join("private.svg"), &escape)
            .expect("synthetic symlink must be created");

        assert_eq!(
            authorize_local_selection(&registry, fixture.request(LocalSelectionKind::Svg, escape)),
            Err(LocalSelectionError::PathRejected {
                reason: "symlink_escape"
            })
        );
    }
}
