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
    let temporary = Temporary(cache.join(format!(".snapshot-{}", axo_protocol::new_uuid_v4()?)));
    let mut copy = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary.0)?;
    let hash = copy_hashed(&mut source, &mut copy, MAX_ASSET_BYTES)?;
    copy.sync_all()?;
    drop(copy);
    let folder = cache.join(hash.hex());
    std::fs::create_dir_all(&folder)?;
    let stored = folder.join(name.as_ref());
    // A hard link publishes the completed bytes without overwriting an existing
    // snapshot or exposing a partially written destination to another prompt.
    match std::fs::hard_link(&temporary.0, &stored) {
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

struct Temporary(PathBuf);

impl Drop for Temporary {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_file(&self.0) {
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
