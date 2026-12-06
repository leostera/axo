//! Resolve only the calling Session's recorded Pi media, privately. Neither file paths nor
//! media bytes are accepted over IPC. Reads pin an open descriptor and its initial extent.
use std::collections::{HashMap, HashSet};
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::Arc;

use axo_ipc::{ErrorCode, RpcError, TypedMethods};
use axo_protocol::asset::{AssetHash, AssetName, AssetType, Attachment};
use axo_protocol::{SessionId, rpc::method};
use jsonrpc_core::IoHandler;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::core::Core;

const IMAGE_BYTES: usize = 32 * 1024 * 1024;
const LOCATORS: usize = 32;
// Enough for a complete batch's base64 and the enclosing Pi record. No aggregate transcript cap.
const RECORD_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Deserialize, Eq, PartialEq, Hash)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Locator {
    entry_id: String,
    index: usize,
    asset: Option<AssetHash>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    session_id: SessionId,
    images: Vec<Locator>,
}

#[derive(Serialize)]
struct Stored {
    images: Vec<Attachment>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum MarkerType {
    Raster,
    Video(&'static str),
}

fn video_mime(mime: &str, name: &str) -> Option<&'static str> {
    match mime {
        "video/mp4" => Some("video/mp4"),
        "video/webm" => Some("video/webm"),
        "video/quicktime" => Some("video/quicktime"),
        "application/octet-stream" => {
            match name.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
                "mp4" | "m4v" => Some("video/mp4"),
                "mov" => Some("video/quicktime"),
                "webm" => Some("video/webm"),
                _ => None,
            }
        }
        _ => None,
    }
}

impl MarkerType {
    fn accepts(self, attachment: &Attachment) -> bool {
        let mime = attachment.mime_type.as_str();
        match self {
            Self::Raster => extension(mime).is_some(),
            // Dedup keeps the first private filename. A canonical video marker can
            // resolve generic metadata, but only the Worker can verify the container.
            Self::Video(expected) => mime == expected || mime == "application/octet-stream",
        }
    }
}

enum Selection {
    Marker(AssetHash, MarkerType),
    Inline {
        mime: AssetType,
        name: AssetName,
        bytes: Vec<u8>,
    },
}

pub(crate) fn register(methods: &mut IoHandler, core: Arc<Core>) {
    methods.add_typed(
        method::SESSION_SHARE_IMAGES_STORE,
        "expected {sessionId, images}",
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

async fn store(core: &Core, req: Request) -> Result<Stored, RpcError> {
    crate::callers::act_as(core, &axo_ipc::peer::current(), req.session_id)?;
    let handle = core
        .registry
        .get(req.session_id)
        .ok_or_else(|| refused("Session is not open"))?;
    let record = handle
        .with(|s| s.record())
        .await
        .map_err(|_| refused("Session is not open"))?;
    if record.agent != axo_agent::AgentKind::Pi {
        return Err(refused("Not a Pi Session"));
    }
    let path = record
        .pi_session_file
        .ok_or_else(|| refused("No recorded transcript"))?;
    let pi_id = record
        .pi_session_id
        .ok_or_else(|| refused("Transcript is not bound"))?;
    let root = core.pi_directories.home_of(&path).to_owned();
    let selections =
        tokio::task::spawn_blocking(move || from_transcript(&root, &path, &pi_id, &req.images))
            .await
            .map_err(|_| refused("Could not read recorded images"))?
            .map_err(refused)?;
    let source = core
        .assets
        .get()
        .ok_or_else(|| refused("Account is not connected"))?;

    // Validate every marker and the *combined* decoded size before writing any private
    // inline image. Marker text (including rounded sizes and local paths) is never metadata.
    let mut metadata = HashMap::new();
    let mut total = 0;
    for selected in &selections {
        let size = match selected {
            Selection::Inline { bytes, .. } => bytes.len() as u64,
            Selection::Marker(hash, kind) => {
                if !metadata.contains_key(hash) {
                    let attachment = axo_relay::assets::attachment_metadata(&source, *hash)
                        .await
                        .map_err(|_| refused("Attached media unavailable"))?;
                    metadata.insert(*hash, attachment);
                }
                let attachment = &metadata[hash];
                if attachment.size == 0 || !kind.accepts(attachment) {
                    return Err(refused("Attachment does not match the recorded media type"));
                }
                attachment.size
            }
        };
        total += size;
        if total > IMAGE_BYTES as u64 {
            return Err(refused("Image batch exceeds 32 MiB"));
        }
    }
    let mut images = Vec::with_capacity(selections.len());
    for selected in selections {
        images.push(match selected {
            Selection::Marker(hash, _) => metadata[&hash].clone(),
            Selection::Inline { mime, name, bytes } => {
                axo_relay::assets::upload(&source, &bytes, name, mime)
                    .await
                    .map_err(|_| refused("Could not store a private image"))?
            }
        });
    }
    Ok(Stored { images })
}

fn from_transcript(
    root: &Path,
    path: &Path,
    pi_id: &str,
    locators: &[Locator],
) -> Result<Vec<Selection>, &'static str> {
    let unavailable = |_| "Transcript unavailable";
    let root = root.canonicalize().map_err(unavailable)?;
    let parent = path
        .parent()
        .ok_or("No transcript parent")?
        .canonicalize()
        .map_err(unavailable)?;
    if !parent.starts_with(root) {
        return Err("Not an owned transcript");
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(parent.join(path.file_name().ok_or("No transcript file")?))
        .map_err(unavailable)?;
    let metadata = file.metadata().map_err(unavailable)?;
    if !metadata.is_file() {
        return Err("Not a transcript file");
    }
    let mut prefix = BufReader::new(file.take(metadata.len()));
    let images = select(&mut prefix, pi_id, locators)?;
    if prefix.get_ref().limit() != 0 {
        return Err("Transcript changed while reading");
    }
    Ok(images)
}

fn select(
    mut reader: impl BufRead,
    pi_id: &str,
    locators: &[Locator],
) -> Result<Vec<Selection>, &'static str> {
    if locators.is_empty() || locators.len() > LOCATORS {
        return Err("Select one to 32 recorded images");
    }
    let mut by_entry: HashMap<&str, Vec<(usize, &Locator)>> = HashMap::new();
    let mut unique = HashSet::new();
    for (position, loc) in locators.iter().enumerate() {
        if loc.entry_id.is_empty() || loc.entry_id.len() > 128 || !unique.insert(loc) {
            return Err("Invalid or duplicate image locator");
        }
        by_entry
            .entry(&loc.entry_id)
            .or_default()
            .push((position, loc));
    }

    // Complete lines only. Keep scanning after finding every requested entry: a later
    // duplicate ID would otherwise let two distinct records claim the same locator.
    let mut found: Vec<Option<Selection>> = (0..locators.len()).map(|_| None).collect();
    let mut line = Vec::new();
    let mut header = true;
    let mut remaining = IMAGE_BYTES;
    loop {
        line.clear();
        let n = reader
            .by_ref()
            .take(RECORD_BYTES + 1)
            .read_until(b'\n', &mut line)
            .map_err(|_| "Transcript read failed")?;
        if n as u64 > RECORD_BYTES {
            return Err("Transcript record too large");
        }
        if n == 0 {
            break;
        }
        if line.last() != Some(&b'\n') {
            return Err("Incomplete transcript record; retry after Pi finishes writing");
        }
        // Read only the ID of unrelated records; never deserialize their media or reasoning.
        #[derive(Deserialize)]
        struct Entry<'a> {
            id: Option<&'a str>,
            #[serde(rename = "type")]
            kind: &'a str,
        }
        let entry: Entry =
            serde_json::from_slice(&line).map_err(|_| "Malformed transcript entry")?;
        if header {
            if entry.kind != "session" || entry.id != Some(pi_id) {
                return Err("Wrong transcript header");
            }
            header = false;
            continue;
        }
        let Some(wanted) = entry.id.and_then(|id| by_entry.get(id)) else {
            continue;
        };
        if entry.kind != "message" {
            return Err("Selected entry is not a recorded message");
        }
        let value: Value = serde_json::from_slice(&line).map_err(|_| "Malformed selected entry")?;
        let message = &value["message"];
        if !matches!(
            message["role"].as_str(),
            Some("user" | "assistant" | "toolResult")
        ) {
            return Err("Unsupported image source");
        }
        let content = &message["content"];
        for &(position, loc) in wanted {
            if found[position].is_some() {
                return Err("Ambiguous transcript entry ID");
            }
            let block = content
                .get(loc.index)
                .or_else(|| (loc.index == 0 && content.is_string()).then_some(content))
                .ok_or("Image block not found")?;
            let selected = select_block(block, loc, &mut remaining, position)?;
            if matches!(selected, Selection::Marker(_, MarkerType::Video(_)))
                && message["role"] == "assistant"
            {
                return Err("Video attachments must be recorded user or tool files");
            }
            found[position] = Some(selected);
        }
    }
    found
        .into_iter()
        .map(|image| image.ok_or("Recorded image not found"))
        .collect()
}

fn select_block(
    block: &Value,
    loc: &Locator,
    remaining: &mut usize,
    position: usize,
) -> Result<Selection, &'static str> {
    if let Some(asset) = loc.asset {
        let text = block
            .as_str()
            .or_else(|| {
                (block["type"] == "text")
                    .then(|| block["text"].as_str())
                    .flatten()
            })
            .ok_or("Selected block is not recorded attachment text")?;
        let tail = format!(" axo-asset:{asset}]");
        let mut markers = text
            .lines()
            .filter_map(|line| marker_type(line.strip_suffix(&tail)?));
        let kind = markers.next().ok_or("Attachment marker not found")?;
        if markers.any(|other| other != kind) {
            return Err("Conflicting attachment markers");
        }
        return Ok(Selection::Marker(asset, kind));
    }
    if block["type"] != "image" {
        return Err("Selected block is not a recorded image");
    }
    let mime = block["mimeType"].as_str().ok_or("Missing image type")?;
    let ext = extension(mime).ok_or("Unsupported image type")?;
    let data = block["data"].as_str().ok_or("Missing image bytes")?;
    if data.len() > remaining.div_ceil(3) * 4 {
        return Err("Image batch exceeds 32 MiB");
    }
    let bytes = axo_protocol::base64::decode(data).map_err(|_| "Invalid image encoding")?;
    *remaining = remaining
        .checked_sub(bytes.len())
        .ok_or("Image batch exceeds 32 MiB")?;
    if !matches_header(mime, &bytes) {
        return Err("Image bytes do not match their type");
    }
    Ok(Selection::Inline {
        bytes,
        mime: AssetType::parse(mime).map_err(|_| "Unsupported image type")?,
        name: AssetName::parse(format!("image-{}.{}", position + 1, ext))
            .map_err(|_| "Invalid image name")?,
    })
}

// Read the recorded grammar, never the path. The metadata lookup still owns type and size.
fn display_size(size: &str) -> bool {
    let Some((number, unit)) = size.split_once(' ') else {
        return false;
    };
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    matches!(unit, "B" | "KB" | "MB")
        && number
            .split_once('.')
            .map_or_else(|| digits(number), |(n, d)| digits(n) && digits(d))
}

fn marker_type(line: &str) -> Option<MarkerType> {
    if let Some(image) = line.strip_prefix("[Attached image: ") {
        let (name, path) = image.split_once(" at ")?;
        return (!name.is_empty() && !path.is_empty()).then_some(MarkerType::Raster);
    }
    let file = line.strip_prefix("[Attached file: ")?;
    // Names and paths can themselves contain spaces and parentheses.
    // The marker prefix (255-byte name + MIME + display size) is bounded even for
    // adversarial transcript text; never repeatedly scan a long path for delimiters.
    for (i, _) in file.match_indices(") at ").take_while(|(i, _)| *i <= 320) {
        let Some((name, fields)) = file[..i].rsplit_once(" (") else {
            continue;
        };
        let Some((mime, size)) = fields.split_once(", ") else {
            continue;
        };
        if AssetName::parse(name.to_owned()).is_err()
            || !display_size(size)
            || file[i + 5..].is_empty()
        {
            continue;
        }
        if extension(mime).is_some() {
            return Some(MarkerType::Raster);
        }
        return video_mime(mime, name).map(MarkerType::Video);
    }
    None
}

fn extension(mime: &str) -> Option<&'static str> {
    Some(match mime {
        "image/png" => "png",
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        "image/heic" => "heic",
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const HEADER: &str = "{\"type\":\"session\",\"id\":\"pi-session\"}\n";

    fn loc(id: &str, index: usize, asset: Option<AssetHash>) -> Locator {
        Locator {
            entry_id: id.into(),
            index,
            asset,
        }
    }

    fn entry(id: &str, content: Value) -> String {
        json!({"type":"message","id":id,"message":{"role":"toolResult","content":content}})
            .to_string()
            + "\n"
    }

    #[test]
    fn reads_selected_images_and_markers_in_request_order_from_complete_records() {
        let hash = AssetHash::from_digest([17; 32]);
        let message = entry(
            "a",
            json!([
                {"type":"text","text":"not an image"},
                {"type":"image","data":"R0lGODlh","mimeType":"image/gif"}
            ]),
        );
        let marker = entry(
            "b",
            json!(format!(
                "[Attached file: photo.png (image/png, 5.1 MB) at /never/opened axo-asset:{hash}]"
            )),
        );
        let file = format!("{HEADER}{message}{marker}");
        let selections = select(
            file.as_bytes(),
            "pi-session",
            &[loc("b", 0, Some(hash)), loc("a", 1, None)],
        )
        .unwrap();
        assert!(matches!(selections[0], Selection::Marker(id, MarkerType::Raster) if id == hash));
        assert!(
            matches!(&selections[1], Selection::Inline{bytes, mime, ..} if bytes == b"GIF89a" && mime.as_str() == "image/gif")
        );
        assert!(select(file.as_bytes(), "pi-session", &[loc("a", 0, None)]).is_err());
        assert!(select(file.as_bytes(), "different-header", &[loc("a", 1, None)]).is_err());
        assert!(select(file.as_bytes(), "pi-session", &[loc("missing", 1, None)]).is_err());
        assert!(
            select(
                file.as_bytes(),
                "pi-session",
                &[loc("b", 0, Some(AssetHash::from_digest([99; 32])))]
            )
            .is_err()
        );
        assert!(
            select(
                file.as_bytes(),
                "pi-session",
                &[loc("a", 1, None), loc("a", 1, None)]
            )
            .is_err()
        );
        let ambiguous = format!("{HEADER}{message}{message}");
        assert!(select(ambiguous.as_bytes(), "pi-session", &[loc("a", 1, None)]).is_err());
    }

    #[test]
    fn videos_are_only_recorded_file_markers_with_matching_owned_metadata() {
        let hash = AssetHash::from_digest([17; 32]);
        for (name, mime, expected) in [
            ("clip.mp4", "application/octet-stream", "video/mp4"),
            ("clip.M4V", "application/octet-stream", "video/mp4"),
            (
                "screen (1).MOV",
                "application/octet-stream",
                "video/quicktime",
            ),
            ("capture.webm", "application/octet-stream", "video/webm"),
            ("clip", "video/mp4", "video/mp4"),
        ] {
            for role in ["user", "toolResult", "assistant"] {
                let line = format!(
                    "[Attached file: {name} ({mime}, 1 B) at /never/opened axo-asset:{hash}]"
                );
                let record = json!({"type":"message","id":"r","message":{"role":role,"content":[{"type":"text","text":line}]}});
                let transcript = format!("{HEADER}{record}\n");
                let result = select(
                    transcript.as_bytes(),
                    "pi-session",
                    &[loc("r", 0, Some(hash))],
                );
                if role == "assistant" {
                    assert!(result.is_err());
                    continue;
                }
                let Selection::Marker(id, kind) = result.unwrap()[0] else {
                    panic!("not a marker")
                };
                assert_eq!(id, hash);
                let metadata = |mime: &str, name: &str| {
                    serde_json::from_value::<Attachment>(
                        json!({"asset":hash, "mimeType":mime, "name":name, "size":1}),
                    )
                    .unwrap()
                };
                assert!(kind.accepts(&metadata(mime, name)));
                assert!(kind.accepts(&metadata(expected, "original")));
                assert!(kind.accepts(&metadata("application/octet-stream", "original.bin")));
                assert!(!kind.accepts(&metadata("image/png", "screen.png")));
            }
        }
        for text in [
            "[Attached file: bytes.bin (application/octet-stream, 1 B) at /tmp/video.mp4",
            "[Attached file: bytes.mp4 (text/plain, 1 B) at /tmp/video.mp4",
            "[Attached file: bytes.mov at /tmp/movie",
            "[Attached file: clip.webm (application/octet-stream, arbitrary) at /tmp/movie",
        ] {
            assert!(marker_type(text).is_none());
        }
    }

    #[test]
    fn a_partial_tail_refuses_even_an_image_found_before_it() {
        let message = entry(
            "a",
            json!([{"type":"image","data":"R0lGODlh","mimeType":"image/gif"}]),
        );
        for tail in ["{\"type\":", "{}", " ", "not JSON\n"] {
            let file = format!("{HEADER}{message}{tail}");
            assert!(select(file.as_bytes(), "pi-session", &[loc("a", 0, None)]).is_err());
        }
    }

    #[test]
    fn only_locators_are_accepted_and_images_must_match_the_type_and_size() {
        let session = "2bb63e1a-d10e-4c92-82d9-66be47d4e24e";
        for forbidden in [
            json!({"entryId":"a","index":1,"data":"R0lGODlh"}),
            json!({"path":"/file"}),
        ] {
            assert!(
                serde_json::from_value::<Request>(
                    json!({"sessionId":session,"images":[forbidden]})
                )
                .is_err()
            );
        }
        let gif = json!({"type":"image","data":"R0lGODlh","mimeType":"image/gif"});
        assert!(select_block(&gif, &loc("a", 0, None), &mut 5, 0).is_err());
        for (mime, data) in [
            ("image/svg+xml", "R0lGODlh"),
            ("image/jpeg", "R0lGODlh"),
            ("image/png", "invalid!"),
        ] {
            let block = json!({"type":"image","mimeType":mime,"data":data});
            assert!(select_block(&block, &loc("a", 0, None), &mut 100, 0).is_err());
        }
        let many = (0..33).map(|i| loc("a", i, None)).collect::<Vec<_>>();
        assert!(select(HEADER.as_bytes(), "pi-session", &many).is_err());
    }

    #[test]
    fn heic_requires_an_explicit_brand_inside_a_complete_ftyp_box() {
        for header in [
            &b"\0\0\0\x10ftypheic\0\0\0\0"[..],
            &b"\0\0\0\x18ftypmif1\0\0\0\0mif1heic"[..],
            &b"\0\0\0\x14ftypmsf1\0\0\0\0hevc"[..],
        ] {
            assert!(matches_header("image/heic", header));
        }
        for header in [
            &b"\0\0\0\x14ftypmif1\0\0\0\0avif"[..],
            &b"\0\0\0\x10ftypmif1\0\0\0\0heic"[..], // outside box
            &b"\0\0\0\x14ftypmif1heicavif"[..],     // minor version is not a brand
            &b"\0\0\0\x18ftypmif1\0\0\0\0heic"[..], // truncated
            &b"<svg onload='alert(1)'>heic</svg>"[..],
        ] {
            assert!(!matches_header("image/heic", header));
        }
    }

    #[test]
    fn reads_no_file_outside_the_catalogued_transcript_root_or_through_leaf_symlinks() {
        use std::fs;
        let tmp = std::env::temp_dir().join(axo_protocol::new_uuid_v4().unwrap());
        let root = tmp.join("owned");
        fs::create_dir_all(&root).unwrap();
        let outside = tmp.join("outside");
        let body = entry(
            "a",
            json!([{"type":"image","data":"R0lGODlh","mimeType":"image/gif"}]),
        );
        fs::write(&outside, format!("{HEADER}{body}")).unwrap();
        let alias = root.join("session");
        std::os::unix::fs::symlink(&outside, &alias).unwrap();
        for file in [&outside, &alias] {
            assert!(from_transcript(&root, file, "pi-session", &[loc("a", 0, None)]).is_err());
        }
        fs::remove_dir_all(tmp).unwrap();
    }
}

// Match the Worker's bounded signature check. Never interpret a subsequent box, payload,
// or minor version as a compatible brand.
fn heic_header(bytes: &[u8]) -> bool {
    if bytes.len() < 16 || &bytes[4..8] != b"ftyp" {
        return false;
    }
    let size = u32::from_be_bytes(bytes[..4].try_into().unwrap()) as usize;
    if !(16..=256).contains(&size) || size > bytes.len() || size % 4 != 0 {
        return false;
    }
    let heic = |brand: &[u8]| matches!(brand, b"heic" | b"heix" | b"hevc" | b"hevx");
    let major = &bytes[8..12];
    heic(major) || (matches!(major, b"mif1" | b"msf1") && bytes[16..size].chunks_exact(4).any(heic))
}

fn matches_header(mime: &str, bytes: &[u8]) -> bool {
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
        "image/heic" => heic_header(bytes),
        _ => false,
    }
}
