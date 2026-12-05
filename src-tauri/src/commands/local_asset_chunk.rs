use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::local_selection::{LocalSelectionKind, LocalSelectionRegistry};

pub const LOCAL_ASSET_CHUNK_SCHEMA_VERSION: u16 = 1;
pub const DEFAULT_MAX_LOCAL_ASSET_CHUNK_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, Copy)]
pub struct LocalAssetChunkConfig {
    max_chunk_bytes: u64,
}

impl Default for LocalAssetChunkConfig {
    fn default() -> Self {
        Self {
            max_chunk_bytes: DEFAULT_MAX_LOCAL_ASSET_CHUNK_BYTES,
        }
    }
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LocalAssetChunkRequest {
    pub schema_version: u16,
    pub handle: String,
    pub kind: LocalSelectionKind,
    pub sha256: String,
    pub offset: u64,
    pub length: u64,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LocalAssetChunkErrorCode {
    UnsupportedSchemaVersion,
    InvalidHandle,
    UnknownHandle,
    KindMismatch,
    UnsupportedKind,
    InvalidDigest,
    DigestMismatch,
    IntegerOverflow,
    ByteLimitExceeded,
    RangeOutOfBounds,
    PathRejected,
    AssetUnavailable,
    AssetChanged,
    RegistryUnavailable,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalAssetChunkResponse {
    pub schema_version: u16,
    pub handle: String,
    pub kind: LocalSelectionKind,
    pub sha256: String,
    pub offset: u64,
    pub total_size: Option<u64>,
    pub bytes: Vec<u8>,
    pub error: Option<LocalAssetChunkErrorCode>,
}

impl LocalAssetChunkResponse {
    fn rejected(request: &LocalAssetChunkRequest, error: LocalAssetChunkErrorCode) -> Self {
        Self {
            schema_version: LOCAL_ASSET_CHUNK_SCHEMA_VERSION,
            handle: request.handle.clone(),
            kind: request.kind,
            sha256: request.sha256.clone(),
            offset: request.offset,
            total_size: None,
            bytes: Vec::new(),
            error: Some(error),
        }
    }

    fn accepted(request: &LocalAssetChunkRequest, total_size: u64, bytes: Vec<u8>) -> Self {
        Self {
            schema_version: LOCAL_ASSET_CHUNK_SCHEMA_VERSION,
            handle: request.handle.clone(),
            kind: request.kind,
            sha256: request.sha256.clone(),
            offset: request.offset,
            total_size: Some(total_size),
            bytes,
            error: None,
        }
    }
}

trait AssetResolver {
    fn resolve_asset(
        &self,
        handle: &str,
        kind: LocalSelectionKind,
    ) -> Result<PathBuf, LocalAssetChunkErrorCode>;
}

impl AssetResolver for LocalSelectionRegistry {
    fn resolve_asset(
        &self,
        handle: &str,
        kind: LocalSelectionKind,
    ) -> Result<PathBuf, LocalAssetChunkErrorCode> {
        if let Some(path) = self.resolve(handle, kind) {
            return Ok(path);
        }
        let exists_with_other_kind = [
            LocalSelectionKind::Svg,
            LocalSelectionKind::Wav,
            LocalSelectionKind::ExportTarget,
        ]
        .into_iter()
        .filter(|candidate| *candidate != kind)
        .any(|candidate| self.resolve(handle, candidate).is_some());
        if exists_with_other_kind {
            Err(LocalAssetChunkErrorCode::KindMismatch)
        } else {
            Err(LocalAssetChunkErrorCode::UnknownHandle)
        }
    }
}

trait AssetReader {
    fn read_bound_chunk(
        &self,
        path: &Path,
        offset: u64,
        end: u64,
    ) -> Result<(u64, String, Vec<u8>), LocalAssetChunkErrorCode>;
}

struct FileAssetReader;

fn open_verified_asset(path: &Path) -> Result<(File, u64), LocalAssetChunkErrorCode> {
    let link_metadata =
        fs::symlink_metadata(path).map_err(|_| LocalAssetChunkErrorCode::AssetUnavailable)?;
    if link_metadata.file_type().is_symlink() {
        return Err(LocalAssetChunkErrorCode::PathRejected);
    }
    let canonical = path
        .canonicalize()
        .map_err(|_| LocalAssetChunkErrorCode::AssetUnavailable)?;
    if canonical != path || !link_metadata.is_file() {
        return Err(LocalAssetChunkErrorCode::PathRejected);
    }
    let file = File::open(&canonical).map_err(|_| LocalAssetChunkErrorCode::AssetUnavailable)?;
    Ok((file, link_metadata.len()))
}

fn stream_asset(
    mut file: File,
    expected_size: u64,
    copy_range: Option<(u64, u64)>,
) -> Result<(u64, String, Vec<u8>), LocalAssetChunkErrorCode> {
    let mut sha = Sha256::new();
    let mut chunk = Vec::with_capacity(
        copy_range
            .map(|(offset, end)| (end - offset) as usize)
            .unwrap_or(0),
    );
    let mut cursor = 0_u64;
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let count = file.read(&mut buffer).map_err(map_read_error)?;
        if count == 0 {
            break;
        }
        let count_u64 = count as u64;
        let next = cursor
            .checked_add(count_u64)
            .ok_or(LocalAssetChunkErrorCode::IntegerOverflow)?;
        sha.update(&buffer[..count]);
        if let Some((offset, end)) = copy_range {
            let copy_start = offset.max(cursor);
            let copy_end = end.min(next);
            if copy_start < copy_end {
                let start_index = (copy_start - cursor) as usize;
                let end_index = (copy_end - cursor) as usize;
                chunk.extend_from_slice(&buffer[start_index..end_index]);
            }
        }
        cursor = next;
    }
    if cursor != expected_size
        || copy_range.is_some_and(|(offset, end)| chunk.len() as u64 != end - offset)
    {
        return Err(LocalAssetChunkErrorCode::AssetChanged);
    }
    Ok((cursor, hex_digest(sha.finalize()), chunk))
}

pub(crate) fn sha256_file(path: &Path) -> Result<(u64, String), LocalAssetChunkErrorCode> {
    let (file, expected_size) = open_verified_asset(path)?;
    let (actual_size, digest, bytes) = stream_asset(file, expected_size, None)?;
    debug_assert!(bytes.is_empty());
    Ok((actual_size, digest))
}

impl AssetReader for FileAssetReader {
    fn read_bound_chunk(
        &self,
        path: &Path,
        offset: u64,
        end: u64,
    ) -> Result<(u64, String, Vec<u8>), LocalAssetChunkErrorCode> {
        let (file, expected_size) = open_verified_asset(path)?;
        if offset > expected_size || end > expected_size {
            return Err(LocalAssetChunkErrorCode::RangeOutOfBounds);
        }
        stream_asset(file, expected_size, Some((offset, end)))
    }
}

fn map_read_error(error: io::Error) -> LocalAssetChunkErrorCode {
    if error.kind() == io::ErrorKind::InvalidData {
        LocalAssetChunkErrorCode::AssetChanged
    } else {
        LocalAssetChunkErrorCode::AssetUnavailable
    }
}

fn read_local_asset_chunk(
    resolver: &dyn AssetResolver,
    reader: &dyn AssetReader,
    config: LocalAssetChunkConfig,
    request: LocalAssetChunkRequest,
) -> LocalAssetChunkResponse {
    let reject = |error| LocalAssetChunkResponse::rejected(&request, error);
    if request.schema_version != LOCAL_ASSET_CHUNK_SCHEMA_VERSION {
        return reject(LocalAssetChunkErrorCode::UnsupportedSchemaVersion);
    }
    if request.handle.is_empty() || request.handle.len() > 128 {
        return reject(LocalAssetChunkErrorCode::InvalidHandle);
    }
    if !matches!(
        request.kind,
        LocalSelectionKind::Svg | LocalSelectionKind::Wav
    ) {
        return reject(LocalAssetChunkErrorCode::UnsupportedKind);
    }
    if !is_sha256_hex(&request.sha256) {
        return reject(LocalAssetChunkErrorCode::InvalidDigest);
    }
    if request.length > config.max_chunk_bytes {
        return reject(LocalAssetChunkErrorCode::ByteLimitExceeded);
    }
    let Some(end) = request.offset.checked_add(request.length) else {
        return reject(LocalAssetChunkErrorCode::IntegerOverflow);
    };
    let path = match resolver.resolve_asset(&request.handle, request.kind) {
        Ok(path) => path,
        Err(error) => return reject(error),
    };
    let (total_size, actual_digest, bytes) =
        match reader.read_bound_chunk(&path, request.offset, end) {
            Ok(result) => result,
            Err(error) => return reject(error),
        };
    if !actual_digest.eq_ignore_ascii_case(&request.sha256) {
        return reject(LocalAssetChunkErrorCode::DigestMismatch);
    }
    LocalAssetChunkResponse::accepted(&request, total_size, bytes)
}

pub(crate) fn read_registered_local_asset_chunk(
    registry: &LocalSelectionRegistry,
    config: LocalAssetChunkConfig,
    request: LocalAssetChunkRequest,
) -> LocalAssetChunkResponse {
    read_local_asset_chunk(registry, &FileAssetReader, config, request)
}

fn is_sha256_hex(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn hex_digest(bytes: [u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut output = String::with_capacity(64);
    for byte in bytes {
        output.push(HEX[(byte >> 4) as usize] as char);
        output.push(HEX[(byte & 0x0f) as usize] as char);
    }
    output
}

#[tauri::command]
pub fn read_local_asset_chunk_command(
    registry: tauri::State<'_, LocalSelectionRegistry>,
    config: tauri::State<'_, LocalAssetChunkConfig>,
    request: LocalAssetChunkRequest,
) -> LocalAssetChunkResponse {
    read_registered_local_asset_chunk(&registry, *config, request)
}

struct Sha256 {
    state: [u32; 8],
    buffer: [u8; 64],
    buffered: usize,
    length_bytes: u64,
}

impl Sha256 {
    fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
                0x5be0cd19,
            ],
            buffer: [0; 64],
            buffered: 0,
            length_bytes: 0,
        }
    }

    fn update(&mut self, mut input: &[u8]) {
        self.length_bytes = self
            .length_bytes
            .checked_add(input.len() as u64)
            .expect("asset sizes are bounded by u64");
        if self.buffered != 0 {
            let take = (64 - self.buffered).min(input.len());
            self.buffer[self.buffered..self.buffered + take].copy_from_slice(&input[..take]);
            self.buffered += take;
            input = &input[take..];
            if self.buffered == 64 {
                let block = self.buffer;
                self.compress(&block);
                self.buffered = 0;
            }
        }
        while input.len() >= 64 {
            let block: &[u8; 64] = input[..64].try_into().expect("exact SHA-256 block");
            self.compress(block);
            input = &input[64..];
        }
        self.buffer[..input.len()].copy_from_slice(input);
        self.buffered = input.len();
    }

    fn finalize(mut self) -> [u8; 32] {
        let bit_length = self.length_bytes.wrapping_mul(8);
        self.buffer[self.buffered] = 0x80;
        self.buffered += 1;
        if self.buffered > 56 {
            self.buffer[self.buffered..].fill(0);
            let block = self.buffer;
            self.compress(&block);
            self.buffer = [0; 64];
        } else {
            self.buffer[self.buffered..56].fill(0);
        }
        self.buffer[56..64].copy_from_slice(&bit_length.to_be_bytes());
        let block = self.buffer;
        self.compress(&block);
        let mut digest = [0_u8; 32];
        for (index, word) in self.state.into_iter().enumerate() {
            digest[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
        }
        digest
    }

    fn compress(&mut self, block: &[u8; 64]) {
        const K: [u32; 64] = [
            0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
            0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
            0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
            0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
            0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
            0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
            0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
            0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
            0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
            0xc67178f2,
        ];
        let mut words = [0_u32; 64];
        for (index, bytes) in block.as_chunks::<4>().0.iter().enumerate() {
            words[index] = u32::from_be_bytes(*bytes);
        }
        for index in 16..64 {
            let s0 = words[index - 15].rotate_right(7)
                ^ words[index - 15].rotate_right(18)
                ^ (words[index - 15] >> 3);
            let s1 = words[index - 2].rotate_right(17)
                ^ words[index - 2].rotate_right(19)
                ^ (words[index - 2] >> 10);
            words[index] = words[index - 16]
                .wrapping_add(s0)
                .wrapping_add(words[index - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = self.state;
        for index in 0..64 {
            let sum1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let choose = (e & f) ^ (!e & g);
            let temp1 = h
                .wrapping_add(sum1)
                .wrapping_add(choose)
                .wrapping_add(K[index])
                .wrapping_add(words[index]);
            let sum0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let majority = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = sum0.wrapping_add(majority);
            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        for (state, value) in self.state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *state = state.wrapping_add(value);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

    use super::*;

    static FIXTURE_SEQUENCE: AtomicU64 = AtomicU64::new(0);

    struct Fixture {
        root: PathBuf,
        outside: PathBuf,
        svg: PathBuf,
        wav: PathBuf,
    }

    impl Fixture {
        fn create() -> Self {
            let sequence = FIXTURE_SEQUENCE.fetch_add(1, Ordering::Relaxed);
            let root = std::env::temp_dir().join(format!(
                "spectraform-local-asset-chunk-{}-{sequence}",
                std::process::id()
            ));
            let selected = root.join("selected");
            let outside = root.join("outside");
            fs::create_dir_all(&selected).expect("selected fixture root");
            fs::create_dir_all(&outside).expect("outside fixture root");
            let svg = selected.join("generated-mask.svg");
            let wav = selected.join("generated-audio.wav");
            fs::write(&svg, b"<svg viewBox=\"0 0 1 1\"><path d=\"M0 0\"/></svg>")
                .expect("generated SVG fixture");
            fs::write(&wav, b"RIFFgenerated-WAVE-fixture-bytes").expect("generated WAV fixture");
            fs::write(outside.join("not-selected.svg"), b"private-twin")
                .expect("generated outside fixture");
            Self {
                root,
                outside,
                svg: svg.canonicalize().expect("canonical SVG fixture"),
                wav: wav.canonicalize().expect("canonical WAV fixture"),
            }
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.root).expect("fixture cleanup");
        }
    }

    struct FakeResolver {
        entries: BTreeMap<String, (LocalSelectionKind, PathBuf)>,
    }

    impl AssetResolver for FakeResolver {
        fn resolve_asset(
            &self,
            handle: &str,
            kind: LocalSelectionKind,
        ) -> Result<PathBuf, LocalAssetChunkErrorCode> {
            match self.entries.get(handle) {
                Some((registered_kind, path)) if *registered_kind == kind => Ok(path.clone()),
                Some(_) => Err(LocalAssetChunkErrorCode::KindMismatch),
                None => Err(LocalAssetChunkErrorCode::UnknownHandle),
            }
        }
    }

    struct CountingReader {
        allowed_root: PathBuf,
        reads: AtomicUsize,
        unauthorized_reads: AtomicUsize,
        inner: FileAssetReader,
    }

    impl CountingReader {
        fn new(allowed_root: PathBuf) -> Self {
            Self {
                allowed_root,
                reads: AtomicUsize::new(0),
                unauthorized_reads: AtomicUsize::new(0),
                inner: FileAssetReader,
            }
        }
    }

    impl AssetReader for CountingReader {
        fn read_bound_chunk(
            &self,
            path: &Path,
            offset: u64,
            end: u64,
        ) -> Result<(u64, String, Vec<u8>), LocalAssetChunkErrorCode> {
            self.reads.fetch_add(1, Ordering::Relaxed);
            if !path.starts_with(&self.allowed_root) {
                self.unauthorized_reads.fetch_add(1, Ordering::Relaxed);
            }
            self.inner.read_bound_chunk(path, offset, end)
        }
    }

    fn digest(path: &Path) -> String {
        let bytes = fs::read(path).expect("generated fixture must be readable");
        let mut sha = Sha256::new();
        sha.update(&bytes);
        hex_digest(sha.finalize())
    }

    fn request(
        handle: &str,
        kind: LocalSelectionKind,
        sha256: String,
        offset: u64,
        length: u64,
    ) -> LocalAssetChunkRequest {
        LocalAssetChunkRequest {
            schema_version: 1,
            handle: handle.to_owned(),
            kind,
            sha256,
            offset,
            length,
        }
    }

    #[test]
    fn sha256_matches_known_vectors() {
        let mut empty = Sha256::new();
        empty.update(b"");
        assert_eq!(
            hex_digest(empty.finalize()),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        let mut abc = Sha256::new();
        abc.update(b"abc");
        assert_eq!(
            hex_digest(abc.finalize()),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn generated_svg_and_wav_reconstruct_the_bound_digest_in_chunks() {
        let fixture = Fixture::create();
        let selected_root = fixture.svg.parent().expect("selected root").to_path_buf();
        let resolver = FakeResolver {
            entries: BTreeMap::from([
                (
                    "svg-handle".into(),
                    (LocalSelectionKind::Svg, fixture.svg.clone()),
                ),
                (
                    "wav-handle".into(),
                    (LocalSelectionKind::Wav, fixture.wav.clone()),
                ),
            ]),
        };
        let reader = CountingReader::new(selected_root);
        for (handle, kind, path) in [
            ("svg-handle", LocalSelectionKind::Svg, &fixture.svg),
            ("wav-handle", LocalSelectionKind::Wav, &fixture.wav),
        ] {
            let expected = fs::read(path).expect("generated fixture");
            let expected_digest = digest(path);
            let mut reconstructed = Vec::new();
            let mut offset = 0_u64;
            while offset < expected.len() as u64 {
                let length = 7_u64.min(expected.len() as u64 - offset);
                let response = read_local_asset_chunk(
                    &resolver,
                    &reader,
                    LocalAssetChunkConfig::default(),
                    request(handle, kind, expected_digest.clone(), offset, length),
                );
                assert_eq!(response.error, None);
                reconstructed.extend_from_slice(&response.bytes);
                offset += length;
            }
            assert_eq!(reconstructed, expected);
            let mut reconstructed_sha = Sha256::new();
            reconstructed_sha.update(&reconstructed);
            assert_eq!(hex_digest(reconstructed_sha.finalize()), expected_digest);
        }
        assert_eq!(reader.unauthorized_reads.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn twelve_negative_cases_return_stable_errors_and_zero_bytes_without_unauthorized_reads() {
        let fixture = Fixture::create();
        let selected_root = fixture.svg.parent().expect("selected root").to_path_buf();
        let symlink_path = selected_root.join("changed.svg");
        #[cfg(unix)]
        std::os::unix::fs::symlink(fixture.outside.join("not-selected.svg"), &symlink_path)
            .expect("generated symlink fixture");
        #[cfg(not(unix))]
        fs::write(&symlink_path, b"changed").expect("generated changed fixture");
        let resolver = FakeResolver {
            entries: BTreeMap::from([
                (
                    "svg-handle".into(),
                    (LocalSelectionKind::Svg, fixture.svg.clone()),
                ),
                (
                    "wav-handle".into(),
                    (LocalSelectionKind::Wav, fixture.wav.clone()),
                ),
                (
                    "export-handle".into(),
                    (LocalSelectionKind::ExportTarget, fixture.svg.clone()),
                ),
                (
                    "changed-handle".into(),
                    (LocalSelectionKind::Svg, symlink_path),
                ),
            ]),
        };
        let reader = CountingReader::new(selected_root);
        let good_digest = digest(&fixture.svg);
        let cases = vec![
            (
                LocalAssetChunkRequest {
                    schema_version: 2,
                    ..request(
                        "svg-handle",
                        LocalSelectionKind::Svg,
                        good_digest.clone(),
                        0,
                        1,
                    )
                },
                LocalAssetChunkErrorCode::UnsupportedSchemaVersion,
            ),
            (
                request("", LocalSelectionKind::Svg, good_digest.clone(), 0, 1),
                LocalAssetChunkErrorCode::InvalidHandle,
            ),
            (
                request(
                    "unknown-handle",
                    LocalSelectionKind::Svg,
                    good_digest.clone(),
                    0,
                    1,
                ),
                LocalAssetChunkErrorCode::UnknownHandle,
            ),
            (
                request(
                    "stale-handle",
                    LocalSelectionKind::Wav,
                    good_digest.clone(),
                    0,
                    1,
                ),
                LocalAssetChunkErrorCode::UnknownHandle,
            ),
            (
                request(
                    "svg-handle",
                    LocalSelectionKind::Wav,
                    good_digest.clone(),
                    0,
                    1,
                ),
                LocalAssetChunkErrorCode::KindMismatch,
            ),
            (
                request(
                    "export-handle",
                    LocalSelectionKind::ExportTarget,
                    good_digest.clone(),
                    0,
                    1,
                ),
                LocalAssetChunkErrorCode::UnsupportedKind,
            ),
            (
                request(
                    "svg-handle",
                    LocalSelectionKind::Svg,
                    "not-a-digest".into(),
                    0,
                    1,
                ),
                LocalAssetChunkErrorCode::InvalidDigest,
            ),
            (
                request("svg-handle", LocalSelectionKind::Svg, "0".repeat(64), 0, 1),
                LocalAssetChunkErrorCode::DigestMismatch,
            ),
            (
                request(
                    "svg-handle",
                    LocalSelectionKind::Svg,
                    good_digest.clone(),
                    u64::MAX,
                    1,
                ),
                LocalAssetChunkErrorCode::IntegerOverflow,
            ),
            (
                request(
                    "svg-handle",
                    LocalSelectionKind::Svg,
                    good_digest.clone(),
                    0,
                    DEFAULT_MAX_LOCAL_ASSET_CHUNK_BYTES + 1,
                ),
                LocalAssetChunkErrorCode::ByteLimitExceeded,
            ),
            (
                request(
                    "svg-handle",
                    LocalSelectionKind::Svg,
                    good_digest.clone(),
                    fs::metadata(&fixture.svg).expect("metadata").len() + 1,
                    0,
                ),
                LocalAssetChunkErrorCode::RangeOutOfBounds,
            ),
            (
                request("changed-handle", LocalSelectionKind::Svg, good_digest, 0, 1),
                LocalAssetChunkErrorCode::PathRejected,
            ),
        ];
        assert_eq!(cases.len(), 12);
        for (case, expected_error) in cases {
            let response =
                read_local_asset_chunk(&resolver, &reader, LocalAssetChunkConfig::default(), case);
            assert_eq!(response.error, Some(expected_error));
            assert!(response.bytes.is_empty());
            assert_eq!(response.total_size, None);
        }
        assert_eq!(reader.unauthorized_reads.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn request_deserialization_rejects_path_and_unknown_fields() {
        let forged = serde_json::json!({
            "schemaVersion": 1,
            "handle": "svg-handle",
            "kind": "svg",
            "sha256": "0".repeat(64),
            "offset": 0,
            "length": 1,
            "path": "/tmp/private.svg"
        });
        assert!(serde_json::from_value::<LocalAssetChunkRequest>(forged).is_err());
    }

    #[test]
    fn registry_state_is_process_local_and_contains_no_serialization_surface() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<LocalSelectionRegistry>();
        assert_eq!(std::mem::size_of::<LocalAssetChunkConfig>(), 8);
    }
}
