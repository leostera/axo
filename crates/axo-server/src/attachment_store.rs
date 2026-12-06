//! `axo.session.attachment.store`: open one file under the caller's Session folder,
//! and hand the private uploader the descriptor, never a path to reopen or bytes over IPC.
use std::ffi::{CString, OsStr};
use std::fs::File;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

use crate::core::Core;
use axo_ipc::{ErrorCode, RpcError, TypedMethods};
use axo_protocol::SessionId;
use axo_protocol::asset::{AssetName, AssetType, Attachment, MAX_ASSET_BYTES};
use axo_protocol::rpc::method;
use jsonrpc_core::IoHandler;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    session_id: SessionId,
    path: PathBuf,
}

pub(crate) fn register(methods: &mut IoHandler, core: Arc<Core>) {
    methods.add_typed(
        method::SESSION_ATTACHMENT_STORE,
        "expected {sessionId, path}",
        move |req: Request| {
            let core = Arc::clone(&core);
            async move { store(&core, req).await }
        },
    );
}

fn refused(message: &'static str) -> RpcError {
    RpcError {
        code: ErrorCode::InvalidParams,
        message: message.into(),
        data: None,
    }
}

async fn store(core: &Core, req: Request) -> Result<Attachment, RpcError> {
    crate::callers::act_as(core, &axo_ipc::peer::current(), req.session_id)?;
    let handle = core
        .registry
        .get(req.session_id)
        .ok_or_else(|| refused("Session is not open"))?;
    let folder = handle
        .with(|s| s.folder())
        .await
        .map_err(|_| refused("Session is not open"))?;
    let (file, name) = tokio::task::spawn_blocking(move || open_attachment(&folder, &req.path))
        .await
        .map_err(|_| refused("Could not read the attachment"))?
        .map_err(refused)?;
    let source = core
        .assets
        .get()
        .ok_or_else(|| refused("Account is not connected"))?;
    let mime = private_type(&name);
    axo_relay::assets::upload_file(&source, file.into(), name, mime)
        .await
        .map_err(|_| refused("Could not store the private attachment"))
}

fn open_attachment(folder: &Path, requested: &Path) -> Result<(File, AssetName), &'static str> {
    let name = requested
        .file_name()
        .and_then(OsStr::to_str)
        .and_then(|s| AssetName::parse(s.to_owned()).ok())
        .ok_or("Invalid attachment filename")?;
    let folder = folder
        .canonicalize()
        .map_err(|_| "Session folder is unavailable")?;
    let path = folder
        .join(requested)
        .canonicalize()
        .map_err(|_| "Could not resolve the attachment")?;
    if !path.starts_with(&folder) {
        return Err("Attachment must be inside the Session folder");
    }
    // Resolve symlinks once; do not follow any newly substituted symlink while
    // opening the resolved path. Pin each directory descriptor until the next open.
    let file = open_resolved(&path).map_err(|_| "Could not open the attachment")?;
    let meta = file
        .metadata()
        .map_err(|_| "Could not read the attachment")?;
    if !meta.is_file() || meta.len() > MAX_ASSET_BYTES {
        return Err("Attachment must be a regular file of at most 5 GiB");
    }
    Ok((file, name))
}

fn open_resolved(path: &Path) -> io::Result<File> {
    let mut current = File::open("/")?;
    let mut components = path.components().peekable();
    if components.next() != Some(Component::RootDir) {
        return Err(io::Error::other("expected an absolute path"));
    }
    while let Some(component) = components.next() {
        let Component::Normal(name) = component else {
            return Err(io::Error::other("expected resolved components"));
        };
        let name = CString::new(name.as_bytes())?;
        let directory = if components.peek().is_some() {
            libc::O_DIRECTORY
        } else {
            0
        };
        // SAFETY: current and the NUL-terminated single component live through openat.
        // No creation flags; a successful call gives us a new owned fd.
        let fd = unsafe {
            libc::openat(
                current.as_raw_fd(),
                name.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK | directory,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        current = unsafe { File::from_raw_fd(fd) };
    }
    Ok(current)
}

fn private_type(name: &AssetName) -> AssetType {
    let ext = Path::new(name.as_str())
        .extension()
        .and_then(OsStr::to_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpeg" | "jpg" => "image/jpeg",
        "gif" => "image/gif",
        "heic" => "image/heic",
        "webp" => "image/webp",
        "txt" => "text/plain",
        "html" | "htm" => "text/html",
        "md" => "text/markdown",
        "csv" => "text/csv",
        "json" => "application/json",
        "zip" => "application/zip",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    };
    AssetType::parse(mime).expect("known private asset type")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;
    #[test]
    fn attachment_authority_follows_only_in_folder_symlinks_and_bounds_the_open_file() {
        let tmp = std::env::temp_dir().join(axo_protocol::new_uuid_v4().unwrap());
        let folder = tmp.join("session");
        fs::create_dir_all(&folder).unwrap();
        fs::write(tmp.join("outside"), b"outside").unwrap();
        fs::write(folder.join("movie.mp4"), b"inside").unwrap();
        symlink(tmp.join("outside"), folder.join("escape")).unwrap();
        symlink("movie.mp4", folder.join("inside.mov")).unwrap();
        File::create(folder.join("huge"))
            .unwrap()
            .set_len(MAX_ASSET_BYTES + 1)
            .unwrap();
        for path in [
            tmp.join("outside"),
            "../outside".into(),
            "escape".into(),
            folder.clone(),
            "huge".into(),
        ] {
            assert!(open_attachment(&folder, &path).is_err());
        }
        for path in [folder.join("movie.mp4"), "inside.mov".into()] {
            let (file, name) = open_attachment(&folder, &path).unwrap();
            assert_eq!(file.metadata().unwrap().len(), 6);
            assert_eq!(private_type(&name).as_str(), "application/octet-stream");
        }
        fs::remove_dir_all(tmp).unwrap();
    }
}
