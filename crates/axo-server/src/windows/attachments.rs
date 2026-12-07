//! Bounded, atomic local snapshots. Codex and queued prompts refer only to completed copies.
use super::{controls::safe_name, invalid};
use axo_protocol::asset::{AssetHash, MAX_ASSET_BYTES};
use sha2::{Digest, Sha256};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
// Win32 FILE_SHARE_READ; the standard library accepts the DWORD directly.
const FILE_SHARE_READ: u32 = 0x0000_0001;

pub(super) fn snapshot(directory: &Path, path: &Path) -> io::Result<PathBuf> {
    if !path.is_absolute() || !path.is_file() {
        return Err(invalid("Attachment must be an existing absolute file path"));
    }
    let name = path
        .file_name()
        .ok_or_else(|| invalid("Attachment filename missing"))?
        .to_string_lossy();
    if !safe_name(&name) {
        return Err(invalid("Attachment filename is not supported on Windows"));
    }
    // Deny concurrent writers/deletion while copying, including already-open writers.
    // A queued prompt must not observe later edits to the selected file.
    let mut source = open_read_only(path)?;
    let metadata = source.metadata()?;
    if !metadata.is_file() {
        return Err(invalid("Attachment must be an existing absolute file path"));
    }
    if metadata.len() > MAX_ASSET_BYTES {
        return Err(invalid("Attachment exceeds 5 GiB"));
    }
    let cache = directory.join("attachments");
    std::fs::create_dir_all(&cache)?;
    let mut temporary =
        Temporary::create(cache.join(format!(".snapshot-{}", axo_protocol::new_uuid_v4()?)))?;
    let hash = temporary.copy_from(&mut source, MAX_ASSET_BYTES)?;
    let folder = cache.join(hash.hex());
    std::fs::create_dir_all(&folder)?;
    let stored = folder.join(name.as_ref());
    // A hard link publishes the completed bytes without overwriting an existing
    // snapshot or exposing a partially written destination to another prompt.
    match std::fs::hard_link(&temporary.path, &stored) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            let mut existing = open_read_only(&stored)?;
            if copy_hashed(&mut existing, &mut io::sink(), MAX_ASSET_BYTES)? != hash {
                return Err(invalid("Cached attachment does not match its content hash"));
            }
        }
        Err(error) => return Err(error),
    }
    Ok(stored)
}

fn open_read_only(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(path)
}

fn copy_hashed(
    reader: &mut impl Read,
    writer: &mut impl Write,
    limit: u64,
) -> io::Result<AssetHash> {
    let mut buffer = [0_u8; 64 * 1024];
    let mut total = 0_u64;
    let mut hash = Sha256::new();
    loop {
        let count = match reader.read(&mut buffer) {
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if count == 0 {
            return Ok(AssetHash::from_digest(hash.finalize().into()));
        }
        total += count as u64;
        if total > limit {
            return Err(invalid("Attachment exceeds 5 GiB"));
        }
        writer.write_all(&buffer[..count])?;
        hash.update(&buffer[..count]);
    }
}

struct Temporary {
    path: PathBuf,
    file: Option<File>,
}

impl Temporary {
    fn create(path: PathBuf) -> io::Result<Self> {
        // Do not acquire cleanup ownership until exclusive creation succeeds.
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(FILE_SHARE_READ)
            .open(&path)?;
        Ok(Self {
            path,
            file: Some(file),
        })
    }

    fn copy_from(&mut self, source: &mut impl Read, limit: u64) -> io::Result<AssetHash> {
        // This method's local File closes on every return path, before the caller
        // can publish the snapshot or drop its cleanup guard (Windows denies deletion).
        let mut file = self
            .file
            .take()
            .ok_or_else(|| invalid("Snapshot already closed"))?;
        let hash = copy_hashed(source, &mut file, limit)?;
        file.sync_all()?;
        Ok(hash)
    }
}

impl Drop for Temporary {
    fn drop(&mut self) {
        // Also cover a successfully created snapshot that was never copied.
        drop(self.file.take());
        if let Err(error) = std::fs::remove_file(&self.path) {
            if error.kind() != io::ErrorKind::NotFound {
                log::warn!(
                    "event=attachment.snapshot_cleanup_failed error_kind={:?}",
                    error.kind()
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!(
                "axo-snapshot-{}",
                axo_protocol::new_uuid_v4().unwrap()
            ));
            std::fs::create_dir(&root).unwrap();
            Self(root)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn exclusive_creation_collision_preserves_the_file_we_do_not_own() {
        let fixture = Fixture::new();
        let path = fixture.0.join("existing-snapshot");
        std::fs::write(&path, b"owned by another operation").unwrap();
        let error = Temporary::create(path.clone()).err().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read(&path).unwrap(), b"owned by another operation");
    }

    #[test]
    fn unused_guard_closes_its_deny_delete_handle_before_cleanup() {
        let fixture = Fixture::new();
        let path = fixture.0.join("unused-snapshot");
        let temporary = Temporary::create(path.clone()).unwrap();
        assert!(std::fs::remove_file(&path).is_err());
        drop(temporary);
        assert!(!path.exists());
    }

    #[test]
    fn failed_copy_closes_the_writer_and_removes_only_its_partial_snapshot() {
        struct Fails;
        impl Read for Fails {
            fn read(&mut self, _buffer: &mut [u8]) -> io::Result<usize> {
                Err(io::Error::other("synthetic read failure"))
            }
        }
        let fixture = Fixture::new();
        let path = fixture.0.join("partial-snapshot");
        let unowned = fixture.0.join("unowned");
        std::fs::write(&unowned, b"untouched").unwrap();
        let result = (|| {
            let mut temporary = Temporary::create(path.clone())?;
            let mut source = io::Cursor::new(b"partial").chain(Fails);
            temporary.copy_from(&mut source, MAX_ASSET_BYTES)
        })();
        assert_eq!(result.unwrap_err().to_string(), "synthetic read failure");
        assert!(!path.exists());
        assert_eq!(std::fs::read(&unowned).unwrap(), b"untouched");
    }

    #[test]
    fn streaming_bounds_apply_to_actual_bytes_including_growing_sources() {
        let data = b"synthetic bytes";
        let expected = AssetHash::from_digest(Sha256::digest(data).into());
        let mut output = vec![];
        assert_eq!(
            copy_hashed(&mut &data[..], &mut output, data.len() as u64).unwrap(),
            expected
        );
        assert_eq!(output, data);
        assert!(copy_hashed(&mut &data[..], &mut io::sink(), data.len() as u64 - 1).is_err());
        assert_eq!(MAX_ASSET_BYTES, 5 * 1024 * 1024 * 1024);
    }

    #[test]
    fn snapshots_above_single_put_limit_are_immutable_and_reusable() {
        let fixture = Fixture::new();
        let source = fixture.0.join("synthetic-video.mp4");
        let mut file = File::create(&source).unwrap();
        let block = [0x5a_u8; 64 * 1024];
        let mut hash = Sha256::new();
        for _ in 0..1601 {
            file.write_all(&block).unwrap();
            hash.update(block);
        }
        drop(file);
        assert!(std::fs::metadata(&source).unwrap().len() > axo_protocol::asset::SINGLE_PUT_BYTES);
        let stored = snapshot(&fixture.0, &source).unwrap();
        let expected = AssetHash::from_digest(hash.finalize().into());
        assert_eq!(
            stored.parent().unwrap().file_name().unwrap(),
            expected.hex().as_str()
        );
        assert_eq!(snapshot(&fixture.0, &source).unwrap(), stored);
        std::fs::write(&source, b"edited later").unwrap();
        let actual = copy_hashed(
            &mut open_read_only(&stored).unwrap(),
            &mut io::sink(),
            MAX_ASSET_BYTES,
        )
        .unwrap();
        assert_eq!(actual, expected);
        assert_eq!(
            std::fs::read_dir(fixture.0.join("attachments"))
                .unwrap()
                .count(),
            1
        );
    }

    #[test]
    fn rejects_writers_unsafe_names_and_corrupted_existing_snapshots() {
        let fixture = Fixture::new();
        let source = fixture.0.join("supplied.txt");
        std::fs::write(&source, b"supplied data").unwrap();
        let writer = OpenOptions::new().write(true).open(&source).unwrap();
        assert!(snapshot(&fixture.0, &source).is_err());
        drop(writer);
        assert!(snapshot(&fixture.0, Path::new("relative.txt")).is_err());
        assert!(snapshot(&fixture.0, &fixture.0).is_err());
        assert!(!safe_name("CON.txt"));
        let stored = snapshot(&fixture.0, &source).unwrap();
        std::fs::write(&stored, b"corrupted").unwrap();
        assert!(snapshot(&fixture.0, &source).is_err());
        assert_eq!(
            std::fs::read_dir(fixture.0.join("attachments"))
                .unwrap()
                .count(),
            1
        );
    }
}
