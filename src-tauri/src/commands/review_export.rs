use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::local_selection::{LocalSelectionKind, LocalSelectionRegistry};
use crate::export::encoder_job::{
    ReviewContainer, ReviewExportArgumentSpec, review_export_arguments,
};
use crate::export::ffmpeg::{self, FfmpegCapability};

pub const REVIEW_EXPORT_SCHEMA_VERSION: u16 = 1;
pub const EXPORT_MANIFEST_SCHEMA_VERSION: u16 = 1;
const MAX_DIMENSION: u32 = 3_840;
const MAX_FRAME_COUNT: u32 = 36_000;
const PROCESS_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BeginReviewExportRequest {
    pub schema_version: u16,
    pub wav_handle: String,
    pub export_target_handle: String,
    pub renderer_revision: String,
    pub container: ReviewContainer,
    pub width: u32,
    pub height: u32,
    pub fps_numerator: u32,
    pub fps_denominator: u32,
    pub frame_count: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WriteReviewFrameRequest {
    pub schema_version: u16,
    pub job_handle: String,
    pub frame_index: u32,
    pub rgba: Vec<u8>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FinalizeReviewExportRequest {
    pub schema_version: u16,
    pub job_handle: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CancelReviewExportRequest {
    pub schema_version: u16,
    pub job_handle: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BeginReviewExportResponse {
    pub schema_version: u16,
    pub job_handle: String,
    pub expected_frame_count: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteReviewFrameResponse {
    pub schema_version: u16,
    pub accepted_frame_index: u32,
    pub next_frame_index: u32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelReviewExportResponse {
    pub schema_version: u16,
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportVerification {
    pub video_streams: u16,
    pub audio_streams: u16,
    pub decode_exit_code: i32,
    pub duration_error_seconds: f64,
    pub av_start_offset_seconds: f64,
    pub av_end_offset_seconds: f64,
    pub frame_tolerance_seconds: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportManifest {
    pub schema_version: u16,
    pub renderer_revision: String,
    pub container: ReviewContainer,
    pub width: u32,
    pub height: u32,
    pub fps_numerator: u32,
    pub fps_denominator: u32,
    pub frame_count: u32,
    pub verification: ExportVerification,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum ReviewExportError {
    UnsupportedSchemaVersion { expected: u16, received: u16 },
    InvalidRequest { reason: &'static str },
    InvalidHandle { kind: &'static str },
    CapabilityUnavailable { reason: String },
    SessionUnavailable,
    FrameSequence { expected: u32, received: u32 },
    FrameSize { expected: usize, received: usize },
    OutputExists,
    IoFailure { stage: &'static str },
    EncoderFailure,
    ProbeFailure,
    DecodeFailure,
    TimingFailure { metric: &'static str },
}

struct ReviewSession {
    wav_path: PathBuf,
    wav_identity: PathIdentity,
    target_path: PathBuf,
    target_parent_identity: PathIdentity,
    temporary_directory: PathBuf,
    temporary_directory_handle: File,
    temporary_directory_identity: PathIdentity,
    temporary_output: PathBuf,
    renderer_revision: String,
    container: ReviewContainer,
    width: u32,
    height: u32,
    fps_numerator: u32,
    fps_denominator: u32,
    frame_count: u32,
    next_frame_index: u32,
}

#[derive(Default)]
pub struct ReviewExportBroker {
    next_id: AtomicU64,
    sessions: Mutex<BTreeMap<String, ReviewSession>>,
}

impl Drop for ReviewExportBroker {
    fn drop(&mut self) {
        if let Ok(sessions) = self.sessions.get_mut() {
            for session in sessions.values() {
                cleanup_session(session);
            }
        }
    }
}

struct PathIdentity {
    canonical_path: PathBuf,
    #[cfg(unix)]
    device: u64,
    #[cfg(unix)]
    inode: u64,
}

impl PathIdentity {
    fn capture(path: &Path) -> Result<Self, ()> {
        let link_metadata = fs::symlink_metadata(path).map_err(|_| ())?;
        if link_metadata.file_type().is_symlink() {
            return Err(());
        }
        let canonical_path = path.canonicalize().map_err(|_| ())?;
        let metadata = fs::metadata(&canonical_path).map_err(|_| ())?;
        Ok(Self {
            canonical_path,
            #[cfg(unix)]
            device: {
                use std::os::unix::fs::MetadataExt;
                metadata.dev()
            },
            #[cfg(unix)]
            inode: {
                use std::os::unix::fs::MetadataExt;
                metadata.ino()
            },
        })
    }

    fn still_matches(&self, path: &Path) -> bool {
        let Ok(link_metadata) = fs::symlink_metadata(path) else {
            return false;
        };
        if link_metadata.file_type().is_symlink() {
            return false;
        }
        let Ok(canonical_path) = path.canonicalize() else {
            return false;
        };
        if canonical_path != self.canonical_path {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let Ok(metadata) = fs::metadata(&canonical_path) else {
                return false;
            };
            if metadata.dev() != self.device || metadata.ino() != self.inode {
                return false;
            }
        }
        true
    }

    fn same_file(&self, path: &Path) -> bool {
        let Ok(link_metadata) = fs::symlink_metadata(path) else {
            return false;
        };
        if link_metadata.file_type().is_symlink() {
            return false;
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            link_metadata.dev() == self.device && link_metadata.ino() == self.inode
        }
        #[cfg(not(unix))]
        {
            path.canonicalize()
                .is_ok_and(|canonical| canonical == self.canonical_path)
        }
    }
}

#[tauri::command]
pub fn begin_review_export_v1(
    registry: tauri::State<'_, LocalSelectionRegistry>,
    broker: tauri::State<'_, ReviewExportBroker>,
    request: BeginReviewExportRequest,
) -> Result<BeginReviewExportResponse, ReviewExportError> {
    validate_begin(&request)?;
    let wav_path = registry
        .resolve(&request.wav_handle, LocalSelectionKind::Wav)
        .ok_or(ReviewExportError::InvalidHandle { kind: "wav" })?;
    let target_path = registry
        .resolve(
            &request.export_target_handle,
            LocalSelectionKind::ExportTarget,
        )
        .ok_or(ReviewExportError::InvalidHandle {
            kind: "export_target",
        })?;
    begin_with_paths(&broker, request, wav_path, target_path)
}

#[tauri::command]
pub fn write_review_frame_v1(
    broker: tauri::State<'_, ReviewExportBroker>,
    request: WriteReviewFrameRequest,
) -> Result<WriteReviewFrameResponse, ReviewExportError> {
    write_frame(&broker, request)
}

#[tauri::command]
pub fn finalize_review_export_v1(
    broker: tauri::State<'_, ReviewExportBroker>,
    request: FinalizeReviewExportRequest,
) -> Result<ExportManifest, ReviewExportError> {
    finalize(&broker, request)
}

#[tauri::command]
pub fn cancel_review_export_v1(
    broker: tauri::State<'_, ReviewExportBroker>,
    request: CancelReviewExportRequest,
) -> Result<CancelReviewExportResponse, ReviewExportError> {
    validate_version(request.schema_version)?;
    let session = broker
        .sessions
        .lock()
        .map_err(|_| ReviewExportError::SessionUnavailable)?
        .remove(&request.job_handle);
    if let Some(session) = session.as_ref() {
        cleanup_session(session);
    }
    Ok(CancelReviewExportResponse {
        schema_version: REVIEW_EXPORT_SCHEMA_VERSION,
        cancelled: session.is_some(),
    })
}

fn begin_with_paths(
    broker: &ReviewExportBroker,
    request: BeginReviewExportRequest,
    wav_path: PathBuf,
    target_path: PathBuf,
) -> Result<BeginReviewExportResponse, ReviewExportError> {
    begin_with_paths_and_capability(broker, request, wav_path, target_path, require_capabilities)
}

fn begin_with_paths_and_capability(
    broker: &ReviewExportBroker,
    request: BeginReviewExportRequest,
    wav_path: PathBuf,
    target_path: PathBuf,
    capability_check: impl FnOnce() -> Result<(), ReviewExportError>,
) -> Result<BeginReviewExportResponse, ReviewExportError> {
    validate_begin(&request)?;
    validate_native_paths(&wav_path, &target_path, request.container)?;
    let wav_identity = PathIdentity::capture(&wav_path)
        .map_err(|()| ReviewExportError::InvalidHandle { kind: "wav" })?;
    let target_parent_identity = PathIdentity::capture(target_path.parent().ok_or(
        ReviewExportError::InvalidHandle {
            kind: "export_target",
        },
    )?)
    .map_err(|()| ReviewExportError::InvalidHandle {
        kind: "export_target",
    })?;
    capability_check()?;
    reject_existing_target(&target_path)?;

    let parent = target_path
        .parent()
        .ok_or(ReviewExportError::InvalidRequest {
            reason: "target_parent_missing",
        })?;
    let mut sessions = broker
        .sessions
        .lock()
        .map_err(|_| ReviewExportError::SessionUnavailable)?;
    let id = broker.next_id.fetch_add(1, Ordering::Relaxed) + 1;
    let job_handle = format!("review-export-{id:016x}");
    let temporary_directory = parent.join(format!(
        ".spectraform-review-{}-{id:016x}",
        std::process::id()
    ));
    create_private_directory(&temporary_directory).map_err(|_| ReviewExportError::IoFailure {
        stage: "create_private_session",
    })?;
    let temporary_output =
        temporary_directory.join(format!("encoded.{}", request.container.extension()));
    let temporary_directory_handle = File::open(&temporary_directory).map_err(|_| {
        let _ = fs::remove_dir_all(&temporary_directory);
        ReviewExportError::IoFailure {
            stage: "pin_private_session",
        }
    })?;
    let temporary_directory_identity =
        PathIdentity::capture(&temporary_directory).map_err(|()| {
            let _ = fs::remove_dir_all(&temporary_directory);
            ReviewExportError::IoFailure {
                stage: "identify_private_session",
            }
        })?;
    let session = ReviewSession {
        wav_path,
        wav_identity,
        target_path,
        target_parent_identity,
        temporary_directory,
        temporary_directory_handle,
        temporary_directory_identity,
        temporary_output,
        renderer_revision: request.renderer_revision,
        container: request.container,
        width: request.width,
        height: request.height,
        fps_numerator: request.fps_numerator,
        fps_denominator: request.fps_denominator,
        frame_count: request.frame_count,
        next_frame_index: 0,
    };
    sessions.insert(job_handle.clone(), session);
    Ok(BeginReviewExportResponse {
        schema_version: REVIEW_EXPORT_SCHEMA_VERSION,
        job_handle,
        expected_frame_count: request.frame_count,
    })
}

fn write_frame(
    broker: &ReviewExportBroker,
    request: WriteReviewFrameRequest,
) -> Result<WriteReviewFrameResponse, ReviewExportError> {
    validate_version(request.schema_version)?;
    let mut sessions = broker
        .sessions
        .lock()
        .map_err(|_| ReviewExportError::SessionUnavailable)?;
    let result = {
        let session = sessions
            .get_mut(&request.job_handle)
            .ok_or(ReviewExportError::SessionUnavailable)?;
        write_frame_to_session(session, &request)
    };
    if result.is_err()
        && let Some(session) = sessions.remove(&request.job_handle)
    {
        cleanup_session(&session);
    }
    result
}

fn write_frame_to_session(
    session: &mut ReviewSession,
    request: &WriteReviewFrameRequest,
) -> Result<WriteReviewFrameResponse, ReviewExportError> {
    validate_session_authority(session)?;
    if request.frame_index != session.next_frame_index || request.frame_index >= session.frame_count
    {
        return Err(ReviewExportError::FrameSequence {
            expected: session.next_frame_index,
            received: request.frame_index,
        });
    }
    let expected = frame_byte_count(session.width, session.height)?;
    if request.rgba.len() != expected {
        return Err(ReviewExportError::FrameSize {
            expected,
            received: request.rgba.len(),
        });
    }
    let path = session
        .temporary_directory
        .join(format!("frame-{:09}.ppm", request.frame_index));
    write_ppm(&path, session.width, session.height, &request.rgba)?;
    session.next_frame_index += 1;
    Ok(WriteReviewFrameResponse {
        schema_version: REVIEW_EXPORT_SCHEMA_VERSION,
        accepted_frame_index: request.frame_index,
        next_frame_index: session.next_frame_index,
    })
}

fn finalize(
    broker: &ReviewExportBroker,
    request: FinalizeReviewExportRequest,
) -> Result<ExportManifest, ReviewExportError> {
    validate_version(request.schema_version)?;
    let session = broker
        .sessions
        .lock()
        .map_err(|_| ReviewExportError::SessionUnavailable)?
        .remove(&request.job_handle)
        .ok_or(ReviewExportError::SessionUnavailable)?;
    let result = finalize_session(&session);
    cleanup_session(&session);
    result
}

fn finalize_session(session: &ReviewSession) -> Result<ExportManifest, ReviewExportError> {
    validate_session_authority(session)?;
    if session.next_frame_index != session.frame_count {
        return Err(ReviewExportError::FrameSequence {
            expected: session.frame_count,
            received: session.next_frame_index,
        });
    }
    reject_existing_target(&session.target_path)?;
    let pattern = session.temporary_directory.join("frame-%09d.ppm");
    let arguments = review_export_arguments(ReviewExportArgumentSpec {
        frame_pattern: &pattern,
        audio_input: &session.wav_path,
        output: &session.temporary_output,
        width: session.width,
        height: session.height,
        fps_numerator: session.fps_numerator,
        fps_denominator: session.fps_denominator,
        container: session.container,
    });
    validate_session_authority(session)?;
    let encoded = ffmpeg::run_allowlisted(OsStr::new("ffmpeg"), &arguments, PROCESS_TIMEOUT)
        .map_err(|_| ReviewExportError::EncoderFailure)?;
    validate_session_authority(session)?;
    if !encoded.status.success() || !session.temporary_output.is_file() {
        return Err(ReviewExportError::EncoderFailure);
    }
    validate_session_authority(session)?;
    let verification = verify_media(session)?;
    validate_session_authority(session)?;
    fs::hard_link(&session.temporary_output, &session.target_path).map_err(|error| {
        if error.kind() == io::ErrorKind::AlreadyExists {
            ReviewExportError::OutputExists
        } else {
            ReviewExportError::IoFailure {
                stage: "atomic_publish",
            }
        }
    })?;
    Ok(ExportManifest {
        schema_version: EXPORT_MANIFEST_SCHEMA_VERSION,
        renderer_revision: session.renderer_revision.clone(),
        container: session.container,
        width: session.width,
        height: session.height,
        fps_numerator: session.fps_numerator,
        fps_denominator: session.fps_denominator,
        frame_count: session.frame_count,
        verification,
    })
}

fn verify_media(session: &ReviewSession) -> Result<ExportVerification, ReviewExportError> {
    validate_session_authority(session)?;
    let probe_arguments: Vec<OsString> = [
        "-v",
        "error",
        "-show_streams",
        "-show_packets",
        "-show_entries",
        "stream=index,codec_type,start_time:packet=stream_index,pts_time,duration_time",
        "-of",
        "compact=p=1:nk=0",
    ]
    .into_iter()
    .map(Into::into)
    .chain(std::iter::once(
        session.temporary_output.as_os_str().to_os_string(),
    ))
    .collect();
    let probed = ffmpeg::run_allowlisted(
        OsStr::new("ffprobe"),
        &probe_arguments,
        Duration::from_secs(20),
    )
    .map_err(|_| ReviewExportError::ProbeFailure)?;
    validate_session_authority(session)?;
    if !probed.status.success() {
        return Err(ReviewExportError::ProbeFailure);
    }
    let streams = parse_streams(&probed.stdout)?;
    let video: Vec<_> = streams
        .iter()
        .filter(|stream| stream.kind == "video")
        .collect();
    let audio: Vec<_> = streams
        .iter()
        .filter(|stream| stream.kind == "audio")
        .collect();
    if video.is_empty() || audio.is_empty() {
        return Err(ReviewExportError::ProbeFailure);
    }
    let decode_arguments: Vec<OsString> = ["-nostdin", "-v", "error", "-i"]
        .into_iter()
        .map(Into::into)
        .chain(std::iter::once(
            session.temporary_output.as_os_str().to_os_string(),
        ))
        .chain(["-f", "null", "-"].into_iter().map(Into::into))
        .collect();
    validate_session_authority(session)?;
    let decoded = ffmpeg::run_allowlisted(OsStr::new("ffmpeg"), &decode_arguments, PROCESS_TIMEOUT)
        .map_err(|_| ReviewExportError::DecodeFailure)?;
    validate_session_authority(session)?;
    if !decoded.status.success() {
        return Err(ReviewExportError::DecodeFailure);
    }
    let frame_tolerance = session.fps_denominator as f64 / session.fps_numerator as f64;
    let expected_duration = session.frame_count as f64 * frame_tolerance;
    let video_start = video[0].start;
    let audio_start = audio[0].start;
    let video_end = video[0].end;
    let audio_end = audio[0].end;
    let duration_error = (video_end - video_start - expected_duration).abs();
    let start_offset = (video_start - audio_start).abs();
    let end_offset = (video_end - audio_end).abs();
    for (metric, value) in [
        ("duration", duration_error),
        ("av_start", start_offset),
        ("av_end", end_offset),
    ] {
        if !value.is_finite() || value > frame_tolerance + 0.000_001 {
            return Err(ReviewExportError::TimingFailure { metric });
        }
    }
    Ok(ExportVerification {
        video_streams: u16::try_from(video.len()).unwrap_or(u16::MAX),
        audio_streams: u16::try_from(audio.len()).unwrap_or(u16::MAX),
        decode_exit_code: decoded.status.code().unwrap_or(-1),
        duration_error_seconds: duration_error,
        av_start_offset_seconds: start_offset,
        av_end_offset_seconds: end_offset,
        frame_tolerance_seconds: frame_tolerance,
    })
}

#[derive(Debug)]
struct StreamTiming {
    kind: String,
    start: f64,
    end: f64,
}

fn parse_streams(output: &str) -> Result<Vec<StreamTiming>, ReviewExportError> {
    let mut streams = BTreeMap::<u32, (String, Option<f64>)>::new();
    let mut packet_ranges = BTreeMap::<u32, (f64, f64)>::new();
    for line in output.lines().filter(|line| !line.trim().is_empty()) {
        let mut fields = line.trim().split('|');
        let section = fields.next().unwrap_or_default();
        let values: BTreeMap<_, _> = fields.filter_map(|field| field.split_once('=')).collect();
        match section {
            "stream" => {
                let index = parse_probe_value::<u32>(&values, "index")?;
                let kind = values
                    .get("codec_type")
                    .ok_or(ReviewExportError::ProbeFailure)?
                    .to_string();
                let start = values
                    .get("start_time")
                    .and_then(|value| value.parse::<f64>().ok())
                    .filter(|value| value.is_finite());
                streams.insert(index, (kind, start));
            }
            "packet" => {
                let index = parse_probe_value::<u32>(&values, "stream_index")?;
                let pts = parse_probe_value::<f64>(&values, "pts_time")?;
                if !pts.is_finite() {
                    return Err(ReviewExportError::ProbeFailure);
                }
                let duration = values
                    .get("duration_time")
                    .and_then(|value| value.parse::<f64>().ok())
                    .filter(|value| value.is_finite() && *value >= 0.0)
                    .unwrap_or(0.0);
                packet_ranges
                    .entry(index)
                    .and_modify(|range| {
                        range.0 = range.0.min(pts);
                        range.1 = range.1.max(pts + duration);
                    })
                    .or_insert((pts, pts + duration));
            }
            _ => return Err(ReviewExportError::ProbeFailure),
        }
    }
    streams
        .into_iter()
        .map(|(index, (kind, declared_start))| {
            let (packet_start, packet_end) = packet_ranges
                .remove(&index)
                .ok_or(ReviewExportError::ProbeFailure)?;
            let start = declared_start.unwrap_or(packet_start);
            if !start.is_finite() || !packet_end.is_finite() || packet_end < start {
                return Err(ReviewExportError::ProbeFailure);
            }
            Ok(StreamTiming {
                kind,
                start,
                end: packet_end,
            })
        })
        .collect()
}

fn parse_probe_value<T: std::str::FromStr>(
    values: &BTreeMap<&str, &str>,
    key: &str,
) -> Result<T, ReviewExportError> {
    values
        .get(key)
        .and_then(|value| value.parse::<T>().ok())
        .ok_or(ReviewExportError::ProbeFailure)
}

fn validate_begin(request: &BeginReviewExportRequest) -> Result<(), ReviewExportError> {
    validate_version(request.schema_version)?;
    if request.wav_handle.is_empty() || request.export_target_handle.is_empty() {
        return Err(ReviewExportError::InvalidRequest {
            reason: "handle_missing",
        });
    }
    if request.renderer_revision.is_empty()
        || request.renderer_revision.len() > 64
        || !request
            .renderer_revision
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
    {
        return Err(ReviewExportError::InvalidRequest {
            reason: "renderer_revision_invalid",
        });
    }
    if !(2..=MAX_DIMENSION).contains(&request.width)
        || !(2..=MAX_DIMENSION).contains(&request.height)
        || !request.width.is_multiple_of(2)
        || !request.height.is_multiple_of(2)
    {
        return Err(ReviewExportError::InvalidRequest {
            reason: "dimensions_invalid",
        });
    }
    if !matches!(
        (request.fps_numerator, request.fps_denominator),
        (24 | 25 | 30 | 50 | 60, 1) | (24_000 | 30_000 | 60_000, 1_001)
    ) {
        return Err(ReviewExportError::InvalidRequest {
            reason: "fps_invalid",
        });
    }
    if request.frame_count == 0 || request.frame_count > MAX_FRAME_COUNT {
        return Err(ReviewExportError::InvalidRequest {
            reason: "frame_count_invalid",
        });
    }
    frame_byte_count(request.width, request.height)?;
    Ok(())
}

fn validate_version(received: u16) -> Result<(), ReviewExportError> {
    if received == REVIEW_EXPORT_SCHEMA_VERSION {
        Ok(())
    } else {
        Err(ReviewExportError::UnsupportedSchemaVersion {
            expected: REVIEW_EXPORT_SCHEMA_VERSION,
            received,
        })
    }
}

fn validate_native_paths(
    wav_path: &Path,
    target_path: &Path,
    container: ReviewContainer,
) -> Result<(), ReviewExportError> {
    let wav_metadata = fs::symlink_metadata(wav_path)
        .map_err(|_| ReviewExportError::InvalidHandle { kind: "wav" })?;
    if !wav_path.is_absolute() || wav_metadata.file_type().is_symlink() || !wav_metadata.is_file() {
        return Err(ReviewExportError::InvalidHandle { kind: "wav" });
    }
    let target_parent = target_path
        .parent()
        .ok_or(ReviewExportError::InvalidHandle {
            kind: "export_target",
        })?;
    let parent_metadata =
        fs::symlink_metadata(target_parent).map_err(|_| ReviewExportError::InvalidHandle {
            kind: "export_target",
        })?;
    if !target_path.is_absolute()
        || parent_metadata.file_type().is_symlink()
        || !parent_metadata.is_dir()
        || target_path.extension().and_then(|value| value.to_str()) != Some(container.extension())
    {
        return Err(ReviewExportError::InvalidHandle {
            kind: "export_target",
        });
    }
    Ok(())
}

fn validate_session_authority(session: &ReviewSession) -> Result<(), ReviewExportError> {
    if !session
        .temporary_directory_identity
        .still_matches(&session.temporary_directory)
    {
        return Err(ReviewExportError::IoFailure {
            stage: "private_session_replaced",
        });
    }
    if !session.wav_identity.still_matches(&session.wav_path) {
        return Err(ReviewExportError::InvalidHandle { kind: "wav" });
    }
    let parent = session
        .target_path
        .parent()
        .ok_or(ReviewExportError::InvalidHandle {
            kind: "export_target",
        })?;
    if !session.target_parent_identity.still_matches(parent) {
        return Err(ReviewExportError::InvalidHandle {
            kind: "export_target",
        });
    }
    Ok(())
}

fn create_private_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;

        let mut builder = fs::DirBuilder::new();
        builder.mode(0o700).create(path)
    }
    #[cfg(not(unix))]
    {
        fs::create_dir(path)
    }
}

fn cleanup_session(session: &ReviewSession) {
    let pinned_path = pinned_directory_path(&session.temporary_directory_handle)
        .unwrap_or_else(|| session.temporary_directory.clone());
    if session.temporary_directory_identity.same_file(&pinned_path) {
        let _ = fs::remove_dir_all(pinned_path);
    }
}

#[cfg(target_os = "macos")]
fn pinned_directory_path(directory: &File) -> Option<PathBuf> {
    use std::ffi::{CStr, c_char};
    use std::os::fd::AsRawFd;
    use std::os::unix::ffi::OsStrExt;

    const F_GETPATH: i32 = 50;
    const MAX_PATH_BYTES: usize = 1_024;
    unsafe extern "C" {
        fn fcntl(file_descriptor: i32, command: i32, ...) -> i32;
    }
    let mut buffer = [0 as c_char; MAX_PATH_BYTES];
    // SAFETY: F_GETPATH writes a NUL-terminated path into the fixed-size macOS MAXPATHLEN buffer.
    let status = unsafe { fcntl(directory.as_raw_fd(), F_GETPATH, buffer.as_mut_ptr()) };
    if status == -1 {
        return None;
    }
    // SAFETY: successful F_GETPATH guarantees a NUL-terminated string in `buffer`.
    let path = unsafe { CStr::from_ptr(buffer.as_ptr()) };
    Some(PathBuf::from(OsStr::from_bytes(path.to_bytes())))
}

#[cfg(target_os = "linux")]
fn pinned_directory_path(directory: &File) -> Option<PathBuf> {
    use std::os::fd::AsRawFd;

    fs::read_link(format!("/proc/self/fd/{}", directory.as_raw_fd())).ok()
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn pinned_directory_path(_directory: &File) -> Option<PathBuf> {
    None
}

fn require_capabilities() -> Result<(), ReviewExportError> {
    match ffmpeg::detect_ffmpeg() {
        FfmpegCapability::Available { .. } => {}
        FfmpegCapability::Unsupported { reason, .. }
        | FfmpegCapability::Unavailable { reason, .. } => {
            return Err(ReviewExportError::CapabilityUnavailable { reason });
        }
    }
    if !ffmpeg::tool_is_available(OsStr::new("ffprobe"), "-version") {
        return Err(ReviewExportError::CapabilityUnavailable {
            reason: "ffprobe_unavailable".into(),
        });
    }
    Ok(())
}

fn reject_existing_target(path: &Path) -> Result<(), ReviewExportError> {
    match fs::symlink_metadata(path) {
        Ok(_) => Err(ReviewExportError::OutputExists),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(_) => Err(ReviewExportError::IoFailure {
            stage: "inspect_target",
        }),
    }
}

fn frame_byte_count(width: u32, height: u32) -> Result<usize, ReviewExportError> {
    let pixels = width
        .checked_mul(height)
        .and_then(|value| value.checked_mul(4))
        .and_then(|value| usize::try_from(value).ok())
        .ok_or(ReviewExportError::InvalidRequest {
            reason: "frame_size_overflow",
        })?;
    Ok(pixels)
}

fn write_ppm(path: &Path, width: u32, height: u32, rgba: &[u8]) -> Result<(), ReviewExportError> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| ReviewExportError::IoFailure {
            stage: "create_frame",
        })?;
    write!(file, "P6\n{width} {height}\n255\n").map_err(|_| ReviewExportError::IoFailure {
        stage: "write_frame_header",
    })?;
    let mut rgb = Vec::with_capacity(rgba.len() / 4 * 3);
    for pixel in rgba.as_chunks::<4>().0 {
        rgb.extend_from_slice(&pixel[..3]);
    }
    file.write_all(&rgb)
        .map_err(|_| ReviewExportError::IoFailure {
            stage: "write_frame_bytes",
        })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_ID: AtomicU64 = AtomicU64::new(0);

    struct Fixture {
        base: PathBuf,
        wav: PathBuf,
        output: PathBuf,
        container: ReviewContainer,
    }

    impl Fixture {
        fn create(seconds: u32) -> Self {
            Self::create_with_container(seconds, ReviewContainer::Mp4)
        }

        fn create_with_container(seconds: u32, container: ReviewContainer) -> Self {
            let base = std::env::temp_dir().join(format!(
                "spectraform-review-export-test-{}-{}",
                std::process::id(),
                TEST_ID.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&base).expect("test directory");
            let wav = base.join("synthetic.wav");
            write_wav(&wav, seconds);
            Self {
                output: base.join(format!("review.{}", container.extension())),
                base,
                wav,
                container,
            }
        }

        fn request(&self, frame_count: u32) -> BeginReviewExportRequest {
            BeginReviewExportRequest {
                schema_version: 1,
                wav_handle: "opaque-wav".into(),
                export_target_handle: "opaque-export".into(),
                renderer_revision: "renderer-test-v1".into(),
                container: self.container,
                width: 16,
                height: 16,
                fps_numerator: 30,
                fps_denominator: 1,
                frame_count,
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.base);
        }
    }

    #[test]
    fn request_contracts_reject_paths_roots_executables_arguments_and_unknown_versions() {
        for forged in [
            json!({"schemaVersion":1,"wavHandle":"w","exportTargetHandle":"e","rendererRevision":"r","container":"mp4","width":16,"height":16,"fpsNumerator":30,"fpsDenominator":1,"frameCount":1,"outputPath":"/tmp/x"}),
            json!({"schemaVersion":1,"wavHandle":"w","exportTargetHandle":"e","rendererRevision":"r","container":"mp4","width":16,"height":16,"fpsNumerator":30,"fpsDenominator":1,"frameCount":1,"projectRoot":"/tmp"}),
            json!({"schemaVersion":1,"wavHandle":"w","exportTargetHandle":"e","rendererRevision":"r","container":"mp4","width":16,"height":16,"fpsNumerator":30,"fpsDenominator":1,"frameCount":1,"executable":"ffmpeg"}),
            json!({"schemaVersion":1,"wavHandle":"w","exportTargetHandle":"e","rendererRevision":"r","container":"mp4","width":16,"height":16,"fpsNumerator":30,"fpsDenominator":1,"frameCount":1,"arguments":["-y"]}),
        ] {
            assert!(serde_json::from_value::<BeginReviewExportRequest>(forged).is_err());
        }
        assert_eq!(
            validate_version(2),
            Err(ReviewExportError::UnsupportedSchemaVersion {
                expected: 1,
                received: 2
            })
        );
        assert!(
            serde_json::from_value::<WriteReviewFrameRequest>(json!({
                "schemaVersion": 1,
                "jobHandle": "opaque",
                "frameIndex": 0,
                "rgba": [0, 0, 0, 255],
                "inputPath": "/tmp/frame"
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<FinalizeReviewExportRequest>(json!({
                "schemaVersion": 1,
                "jobHandle": "opaque",
                "arguments": ["-y"]
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<CancelReviewExportRequest>(json!({
                "schemaVersion": 1,
                "jobHandle": "opaque",
                "outputPath": "/tmp/render.mp4"
            }))
            .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn native_path_validation_rejects_replaced_wav_and_parent_symlinks() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::create(1);
        let linked_wav = fixture.base.join("linked.wav");
        symlink(&fixture.wav, &linked_wav).expect("wav symlink");
        assert!(matches!(
            validate_native_paths(&linked_wav, &fixture.output, ReviewContainer::Mp4),
            Err(ReviewExportError::InvalidHandle { kind: "wav" })
        ));

        let real_parent = fixture.base.join("real-parent");
        fs::create_dir(&real_parent).expect("real parent");
        let linked_parent = fixture.base.join("linked-parent");
        symlink(&real_parent, &linked_parent).expect("parent symlink");
        assert!(matches!(
            validate_native_paths(
                &fixture.wav,
                &linked_parent.join("review.mp4"),
                ReviewContainer::Mp4,
            ),
            Err(ReviewExportError::InvalidHandle {
                kind: "export_target"
            })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn post_begin_wav_and_parent_replacements_fail_before_io_or_encoder() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::create(1);
        let broker = ReviewExportBroker::default();
        if require_capabilities().is_err() {
            return;
        }

        let begun = begin_fixture(&broker, &fixture, 1);
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        write_frame(
            &broker,
            WriteReviewFrameRequest {
                schema_version: 1,
                job_handle: begun.job_handle.clone(),
                frame_index: 0,
                rgba: vec![0; 16 * 16 * 4],
            },
        )
        .expect("frame before wav replacement");
        let original_wav = fixture.base.join("original.wav");
        fs::rename(&fixture.wav, &original_wav).expect("move wav");
        symlink(&original_wav, &fixture.wav).expect("replace wav with symlink");
        assert!(matches!(
            finalize(
                &broker,
                FinalizeReviewExportRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle,
                }
            ),
            Err(ReviewExportError::InvalidHandle { kind: "wav" })
        ));
        assert!(!temporary_directory.exists());
        assert!(!fixture.output.exists());

        fs::remove_file(&fixture.wav).expect("remove wav symlink");
        fs::rename(&original_wav, &fixture.wav).expect("restore wav");
        let export_parent = fixture.base.join("export-parent");
        fs::create_dir(&export_parent).expect("export parent");
        let output = export_parent.join("review.mp4");
        let begun = begin_with_paths(&broker, fixture.request(1), fixture.wav.clone(), output)
            .expect("begin parent replacement");
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        let private_name = temporary_directory
            .file_name()
            .expect("private name")
            .to_owned();
        let moved_parent = fixture.base.join("moved-export-parent");
        fs::rename(&export_parent, &moved_parent).expect("move export parent");
        let foreign_parent = fixture.base.join("foreign-parent");
        fs::create_dir(&foreign_parent).expect("foreign parent");
        symlink(&foreign_parent, &export_parent).expect("replace parent with symlink");
        assert!(matches!(
            write_frame(
                &broker,
                WriteReviewFrameRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle,
                    frame_index: 0,
                    rgba: vec![0; 16 * 16 * 4],
                }
            ),
            Err(ReviewExportError::IoFailure {
                stage: "private_session_replaced"
            })
        ));
        assert!(!foreign_parent.join(&private_name).exists());
        assert!(!moved_parent.join(&private_name).exists());
        assert!(broker.sessions.lock().expect("lock").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn private_session_is_created_with_atomic_owner_only_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let fixture = Fixture::create(1);
        let broker = ReviewExportBroker::default();
        if require_capabilities().is_err() {
            return;
        }
        let begun = begin_fixture(&broker, &fixture, 1);
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        let mode = fs::symlink_metadata(&temporary_directory)
            .expect("private metadata")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o700);
        assert!(cancel_for_test(&broker, &begun.job_handle));
        assert!(!temporary_directory.exists());
    }

    #[cfg(unix)]
    #[test]
    fn replaced_private_session_symlink_fails_before_frame_io_and_cleans_original() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::create(1);
        let broker = ReviewExportBroker::default();
        if require_capabilities().is_err() {
            return;
        }
        let begun = begin_fixture(&broker, &fixture, 1);
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        let moved_private = fixture.base.join("moved-private-symlink-case");
        fs::rename(&temporary_directory, &moved_private).expect("move private session");
        let foreign_directory = fixture.base.join("foreign-symlink-target");
        fs::create_dir(&foreign_directory).expect("foreign directory");
        symlink(&foreign_directory, &temporary_directory).expect("replace private with symlink");

        assert!(matches!(
            write_frame(
                &broker,
                WriteReviewFrameRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle,
                    frame_index: 0,
                    rgba: vec![0; 16 * 16 * 4],
                }
            ),
            Err(ReviewExportError::IoFailure {
                stage: "private_session_replaced"
            })
        ));
        assert!(!moved_private.exists());
        assert_directory_empty(&foreign_directory);
        assert!(
            fs::symlink_metadata(&temporary_directory)
                .expect("replacement metadata")
                .file_type()
                .is_symlink()
        );
        assert!(broker.sessions.lock().expect("lock").is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn replaced_private_session_directory_fails_before_finalize_io_and_cleans_original() {
        let fixture = Fixture::create(1);
        let broker = ReviewExportBroker::default();
        if require_capabilities().is_err() {
            return;
        }
        let begun = begin_fixture(&broker, &fixture, 1);
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        write_frame(
            &broker,
            WriteReviewFrameRequest {
                schema_version: 1,
                job_handle: begun.job_handle.clone(),
                frame_index: 0,
                rgba: vec![0; 16 * 16 * 4],
            },
        )
        .expect("frame before replacement");
        let moved_private = fixture.base.join("moved-private-directory-case");
        fs::rename(&temporary_directory, &moved_private).expect("move private session");
        fs::create_dir(&temporary_directory).expect("foreign replacement directory");

        assert!(matches!(
            finalize(
                &broker,
                FinalizeReviewExportRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle,
                }
            ),
            Err(ReviewExportError::IoFailure {
                stage: "private_session_replaced"
            })
        ));
        assert!(!moved_private.exists());
        assert_directory_empty(&temporary_directory);
        assert!(!fixture.output.exists());
        assert!(broker.sessions.lock().expect("lock").is_empty());
    }

    fn assert_directory_empty(path: &Path) {
        assert_eq!(fs::read_dir(path).expect("read directory").count(), 0);
    }

    #[test]
    fn frame_sequence_and_size_fail_before_consuming_bytes_and_cancel_is_idempotent() {
        let fixture = Fixture::create(1);
        let broker = ReviewExportBroker::default();
        if require_capabilities().is_err() {
            return;
        }
        let begun = begin_fixture(&broker, &fixture, 2);
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        let wrong_index = write_frame(
            &broker,
            WriteReviewFrameRequest {
                schema_version: 1,
                job_handle: begun.job_handle.clone(),
                frame_index: 1,
                rgba: vec![0; 16 * 16 * 4],
            },
        );
        assert!(matches!(
            wrong_index,
            Err(ReviewExportError::FrameSequence { .. })
        ));
        assert!(!temporary_directory.exists());
        assert!(matches!(
            write_frame(
                &broker,
                WriteReviewFrameRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle,
                    frame_index: 0,
                    rgba: vec![0; 16 * 16 * 4],
                }
            ),
            Err(ReviewExportError::SessionUnavailable)
        ));

        let begun = begin_fixture(&broker, &fixture, 2);
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        let wrong_size = write_frame(
            &broker,
            WriteReviewFrameRequest {
                schema_version: 1,
                job_handle: begun.job_handle.clone(),
                frame_index: 0,
                rgba: vec![0; 7],
            },
        );
        assert!(matches!(
            wrong_size,
            Err(ReviewExportError::FrameSize { .. })
        ));
        assert!(!temporary_directory.exists());

        let begun = begin_fixture(&broker, &fixture, 2);
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        let accepted = write_frame(
            &broker,
            WriteReviewFrameRequest {
                schema_version: 1,
                job_handle: begun.job_handle.clone(),
                frame_index: 0,
                rgba: vec![0; 16 * 16 * 4],
            },
        )
        .expect("first frame");
        assert_eq!(accepted.next_frame_index, 1);
        assert!(matches!(
            write_frame(
                &broker,
                WriteReviewFrameRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle,
                    frame_index: 0,
                    rgba: vec![0; 16 * 16 * 4],
                }
            ),
            Err(ReviewExportError::FrameSequence { .. })
        ));
        assert!(!temporary_directory.exists());

        let begun = begin_fixture(&broker, &fixture, 1);
        write_frame(
            &broker,
            WriteReviewFrameRequest {
                schema_version: 1,
                job_handle: begun.job_handle.clone(),
                frame_index: 0,
                rgba: vec![0; 16 * 16 * 4],
            },
        )
        .expect("only frame");
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        assert!(matches!(
            write_frame(
                &broker,
                WriteReviewFrameRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle,
                    frame_index: 1,
                    rgba: vec![0; 16 * 16 * 4],
                }
            ),
            Err(ReviewExportError::FrameSequence { .. })
        ));
        assert!(!temporary_directory.exists());

        let begun = begin_fixture(&broker, &fixture, 1);
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        let first = cancel_for_test(&broker, &begun.job_handle);
        let second = cancel_for_test(&broker, &begun.job_handle);
        assert!(first);
        assert!(!second);
        assert!(!temporary_directory.exists());
        assert!(!fixture.output.exists());
        assert!(matches!(
            write_frame(
                &broker,
                WriteReviewFrameRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle,
                    frame_index: 1,
                    rgba: vec![0; 16 * 16 * 4],
                }
            ),
            Err(ReviewExportError::SessionUnavailable)
        ));
    }

    fn begin_fixture(
        broker: &ReviewExportBroker,
        fixture: &Fixture,
        frame_count: u32,
    ) -> BeginReviewExportResponse {
        begin_with_paths(
            broker,
            fixture.request(frame_count),
            fixture.wav.clone(),
            fixture.output.clone(),
        )
        .expect("begin")
    }

    fn session_temp_directory(broker: &ReviewExportBroker, handle: &str) -> PathBuf {
        broker
            .sessions
            .lock()
            .expect("lock")
            .get(handle)
            .expect("session")
            .temporary_directory
            .clone()
    }

    fn private_session_count(directory: &Path) -> usize {
        fs::read_dir(directory)
            .expect("read fixture directory")
            .filter_map(Result::ok)
            .filter(|entry| {
                entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".spectraform-review-")
            })
            .count()
    }

    #[test]
    fn a_target_race_preserves_existing_bytes_and_removes_private_state() {
        let fixture = Fixture::create(1);
        let broker = ReviewExportBroker::default();
        if require_capabilities().is_err() {
            return;
        }
        let begun = begin_with_paths(
            &broker,
            fixture.request(1),
            fixture.wav.clone(),
            fixture.output.clone(),
        )
        .expect("begin");
        let temporary_directory = broker
            .sessions
            .lock()
            .expect("lock")
            .get(&begun.job_handle)
            .expect("session")
            .temporary_directory
            .clone();
        write_frame(
            &broker,
            WriteReviewFrameRequest {
                schema_version: 1,
                job_handle: begun.job_handle.clone(),
                frame_index: 0,
                rgba: vec![0; 16 * 16 * 4],
            },
        )
        .expect("frame");
        fs::write(&fixture.output, b"existing-wins-race").expect("race fixture");
        assert!(matches!(
            finalize(
                &broker,
                FinalizeReviewExportRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle,
                }
            ),
            Err(ReviewExportError::OutputExists)
        ));
        assert_eq!(
            fs::read(&fixture.output).expect("preserved output"),
            b"existing-wins-race"
        );
        assert!(!temporary_directory.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_target_symlink_race_never_replaces_or_follows_the_link() {
        use std::os::unix::fs::symlink;

        let fixture = Fixture::create(1);
        let broker = ReviewExportBroker::default();
        if require_capabilities().is_err() {
            return;
        }
        let begun = begin_fixture(&broker, &fixture, 1);
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        write_frame(
            &broker,
            WriteReviewFrameRequest {
                schema_version: 1,
                job_handle: begun.job_handle.clone(),
                frame_index: 0,
                rgba: vec![0; 16 * 16 * 4],
            },
        )
        .expect("frame");
        let protected = fixture.base.join("protected.mp4");
        fs::write(&protected, b"protected-bytes").expect("protected fixture");
        symlink(&protected, &fixture.output).expect("target symlink race");
        assert!(matches!(
            finalize(
                &broker,
                FinalizeReviewExportRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle,
                }
            ),
            Err(ReviewExportError::OutputExists)
        ));
        assert!(
            fs::symlink_metadata(&fixture.output)
                .expect("target metadata")
                .file_type()
                .is_symlink()
        );
        assert_eq!(
            fs::read(&protected).expect("protected bytes"),
            b"protected-bytes"
        );
        assert!(!temporary_directory.exists());
    }

    #[test]
    fn capability_and_incomplete_finalize_failures_leave_no_private_or_final_output() {
        let fixture = Fixture::create(1);
        let broker = ReviewExportBroker::default();
        let capability_failure = begin_with_paths_and_capability(
            &broker,
            fixture.request(1),
            fixture.wav.clone(),
            fixture.output.clone(),
            || {
                Err(ReviewExportError::CapabilityUnavailable {
                    reason: "synthetic_unavailable".into(),
                })
            },
        );
        assert!(matches!(
            capability_failure,
            Err(ReviewExportError::CapabilityUnavailable { .. })
        ));
        assert!(broker.sessions.lock().expect("lock").is_empty());
        assert_eq!(private_session_count(&fixture.base), 0);
        assert!(!fixture.output.exists());

        if require_capabilities().is_err() {
            return;
        }
        let begun = begin_fixture(&broker, &fixture, 2);
        let temporary_directory = session_temp_directory(&broker, &begun.job_handle);
        write_frame(
            &broker,
            WriteReviewFrameRequest {
                schema_version: 1,
                job_handle: begun.job_handle.clone(),
                frame_index: 0,
                rgba: vec![0; 16 * 16 * 4],
            },
        )
        .expect("first frame");
        assert!(matches!(
            finalize(
                &broker,
                FinalizeReviewExportRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle,
                }
            ),
            Err(ReviewExportError::FrameSequence { .. })
        ));
        assert!(!temporary_directory.exists());
        assert!(!fixture.output.exists());
        assert!(broker.sessions.lock().expect("lock").is_empty());
    }

    #[test]
    fn real_ten_second_export_has_video_audio_decode_timing_and_no_clobber() {
        let fixture = Fixture::create(10);
        let broker = ReviewExportBroker::default();
        if require_capabilities().is_err() {
            return;
        }
        let request = fixture.request(300);
        let begun = begin_with_paths(
            &broker,
            request,
            fixture.wav.clone(),
            fixture.output.clone(),
        )
        .expect("begin");
        for frame_index in 0..300 {
            let shade = (frame_index % 255) as u8;
            let mut rgba = vec![0; 16 * 16 * 4];
            for pixel in rgba.as_chunks_mut::<4>().0 {
                pixel.copy_from_slice(&[shade, 32, 255 - shade, 255]);
            }
            write_frame(
                &broker,
                WriteReviewFrameRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle.clone(),
                    frame_index,
                    rgba,
                },
            )
            .expect("frame");
        }
        let manifest = finalize(
            &broker,
            FinalizeReviewExportRequest {
                schema_version: 1,
                job_handle: begun.job_handle,
            },
        )
        .expect("finalize");
        assert!(fixture.output.is_file());
        assert!(manifest.verification.video_streams >= 1);
        assert!(manifest.verification.audio_streams >= 1);
        assert_eq!(manifest.verification.decode_exit_code, 0);
        assert!(manifest.verification.duration_error_seconds <= 1.0 / 30.0 + 0.000_001);
        assert!(manifest.verification.av_start_offset_seconds <= 1.0 / 30.0 + 0.000_001);
        assert!(manifest.verification.av_end_offset_seconds <= 1.0 / 30.0 + 0.000_001);
        let serialized = serde_json::to_string(&manifest).expect("manifest JSON");
        assert!(!serialized.contains(fixture.base.to_string_lossy().as_ref()));

        let existing = begin_with_paths(
            &broker,
            fixture.request(1),
            fixture.wav.clone(),
            fixture.output.clone(),
        );
        assert_eq!(existing, Err(ReviewExportError::OutputExists));
    }

    #[test]
    fn real_webm_export_uses_packet_timing_when_stream_duration_is_unavailable() {
        let fixture = Fixture::create_with_container(1, ReviewContainer::Webm);
        let broker = ReviewExportBroker::default();
        if require_capabilities().is_err() {
            return;
        }
        let begun = begin_fixture(&broker, &fixture, 30);
        for frame_index in 0..30 {
            write_frame(
                &broker,
                WriteReviewFrameRequest {
                    schema_version: 1,
                    job_handle: begun.job_handle.clone(),
                    frame_index,
                    rgba: vec![frame_index as u8; 16 * 16 * 4],
                },
            )
            .expect("webm frame");
        }
        let manifest = finalize(
            &broker,
            FinalizeReviewExportRequest {
                schema_version: 1,
                job_handle: begun.job_handle,
            },
        )
        .expect("webm finalize");
        assert!(fixture.output.is_file());
        assert_eq!(manifest.container, ReviewContainer::Webm);
        assert_eq!(manifest.verification.decode_exit_code, 0);
        assert!(manifest.verification.duration_error_seconds <= 1.0 / 30.0 + 0.000_001);
        assert!(manifest.verification.av_start_offset_seconds <= 1.0 / 30.0 + 0.000_001);
        assert!(manifest.verification.av_end_offset_seconds <= 1.0 / 30.0 + 0.000_001);
    }

    fn cancel_for_test(broker: &ReviewExportBroker, handle: &str) -> bool {
        let session = broker.sessions.lock().expect("lock").remove(handle);
        if let Some(session) = session.as_ref() {
            fs::remove_dir_all(&session.temporary_directory).expect("cleanup");
        }
        session.is_some()
    }

    fn write_wav(path: &Path, seconds: u32) {
        let sample_rate = 48_000u32;
        let samples = sample_rate * seconds;
        let data_size = samples * 2;
        let mut file = File::create(path).expect("wav");
        file.write_all(b"RIFF").expect("riff");
        file.write_all(&(36 + data_size).to_le_bytes())
            .expect("size");
        file.write_all(b"WAVEfmt ").expect("wave");
        file.write_all(&16u32.to_le_bytes()).expect("fmt size");
        file.write_all(&1u16.to_le_bytes()).expect("pcm");
        file.write_all(&1u16.to_le_bytes()).expect("mono");
        file.write_all(&sample_rate.to_le_bytes()).expect("rate");
        file.write_all(&(sample_rate * 2).to_le_bytes())
            .expect("bytes/sec");
        file.write_all(&2u16.to_le_bytes()).expect("align");
        file.write_all(&16u16.to_le_bytes()).expect("bits");
        file.write_all(b"data").expect("data");
        file.write_all(&data_size.to_le_bytes()).expect("data size");
        for index in 0..samples {
            let sample = (((index % 100) as i32 - 50) * 200) as i16;
            file.write_all(&sample.to_le_bytes()).expect("sample");
        }
    }
}
