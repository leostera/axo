//! Upload an already-open Session file. Both passes use the same file descriptor;
//! the server checks the content hash again before making any upload ready.
use super::*;
use axo_protocol::asset::{SINGLE_PUT_BYTES, UPLOAD_PART_BYTES};
use serde::{Deserialize, de::DeserializeOwned};
use tokio::io::AsyncSeekExt;

pub async fn upload_file(
    source: &AssetSource,
    file: fs::File,
    name: AssetName,
    mime_type: AssetType,
) -> io::Result<Attachment> {
    upload_with_limits(
        source,
        file,
        name,
        mime_type,
        SINGLE_PUT_BYTES,
        UPLOAD_PART_BYTES as u64,
    )
    .await
}

pub(super) async fn upload_with_limits(
    source: &AssetSource,
    mut file: fs::File,
    name: AssetName,
    mime_type: AssetType,
    single_put: u64,
    part_bytes: u64,
) -> io::Result<Attachment> {
    let metadata = file.metadata().await?;
    let size = metadata.len();
    if !metadata.is_file() || size > MAX_ASSET_BYTES {
        return Err(io::Error::other("expected a regular file of at most 5 GiB"));
    }
    file.rewind().await?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; UPLOAD_CHUNK_BYTES];
    let mut remaining = size;
    while remaining > 0 {
        let len = remaining.min(buffer.len() as u64) as usize;
        file.read_exact(&mut buffer[..len]).await?;
        hasher.update(&buffer[..len]);
        remaining -= len as u64;
    }
    let asset = AssetHash::from_digest(hasher.finalize().into());
    file.rewind().await?;
    let url = source
        .endpoint
        .asset_url(source.account.account_id(), &source.host_id, &asset.hex());
    let auth = authorization(source).await?;
    let headers = format!(
        "{auth}Content-Type: {}\r\nX-Axo-Asset-Name: {}\r\n",
        mime_type.as_str(),
        percent_encode(name.as_str())
    );
    if size <= single_put {
        let status = put_file(&mut file, &url, &headers, size).await?;
        if !matches!(status, 200 | 201) {
            return Err(status_error(status));
        }
    } else {
        // An expired reservation cannot resume. Start once more against the same
        // hash (including the already-ready case); never loop on an unavailable relay.
        if let Err(error) = multipart(&mut file, &url, &auth, &headers, size, part_bytes).await {
            if error.kind() != io::ErrorKind::NotFound {
                return Err(error);
            }
            multipart(&mut file, &url, &auth, &headers, size, part_bytes).await?;
        }
    }
    Ok(Attachment {
        asset,
        name,
        mime_type,
        size,
    })
}

async fn put_file(file: &mut fs::File, url: &Url, headers: &str, size: u64) -> io::Result<u16> {
    let headers = format!("{headers}Content-Length: {size}\r\n");
    let mut stream = request_head(url, "PUT", &headers, READ_TIMEOUT).await?;
    let mut remaining = size;
    let mut buffer = vec![0; UPLOAD_CHUNK_BYTES];
    while remaining > 0 {
        let len = remaining.min(buffer.len() as u64) as usize;
        file.read_exact(&mut buffer[..len]).await?;
        within(stream.write_all(&buffer[..len])).await?;
        remaining -= len as u64;
    }
    within(stream.flush()).await?;
    Ok(read_head(&mut BufReader::new(stream), READ_TIMEOUT)
        .await?
        .status)
}

fn child(base: &Url, segments: &[&str]) -> Url {
    let mut url = base.clone();
    url.path_segments_mut()
        .expect("asset URLs support path segments")
        .extend(segments);
    url
}

fn status_error(status: u16) -> io::Error {
    io::Error::new(
        if status == 404 {
            io::ErrorKind::NotFound
        } else {
            io::ErrorKind::Other
        },
        format!("the upload answered HTTP {status}"),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadPlan {
    upload_id: String,
    part_bytes: u64,
    parts: u64,
}

struct Multipart<'a> {
    url: Url,
    auth: &'a str,
    size: u64,
    part_bytes: u64,
}

async fn multipart(
    file: &mut fs::File,
    asset_url: &Url,
    auth: &str,
    headers: &str,
    size: u64,
    part_bytes: u64,
) -> io::Result<()> {
    let url = child(asset_url, &["uploads"]);
    let body = serde_json::json!({"size": size}).to_string();
    let headers = format!("{headers}Content-Length: {}\r\n", body.len());
    let stream = request(&url, "POST", &headers, body.as_bytes(), READ_TIMEOUT).await?;
    let mut reader = BufReader::new(stream);
    let head = read_head(&mut reader, READ_TIMEOUT).await?;
    match head.status {
        200 => return Ok(()), // already ready
        201 => (),
        status => return Err(status_error(status)),
    }
    let plan: UploadPlan = small_json(reader, head).await?;
    if plan.part_bytes != part_bytes
        || plan.parts != size.div_ceil(part_bytes)
        || plan.upload_id.is_empty()
        || plan.upload_id == "."
        || plan.upload_id == ".."
    {
        return Err(io::Error::other("invalid multipart upload plan"));
    }
    let upload = Multipart {
        url: child(&url, &[&plan.upload_id]),
        auth,
        size,
        part_bytes,
    };
    let result = upload.finish(file, plan.parts).await;
    if result.is_err() {
        // Best effort; an unreachable reservation also expires on the server.
        let _ = upload.control(&upload.url, "DELETE", READ_TIMEOUT).await;
    }
    result
}

impl Multipart<'_> {
    async fn finish(&self, file: &mut fs::File, parts: u64) -> io::Result<()> {
        for n in 1..=parts {
            self.send_part(file, n).await?;
        }
        let complete = child(&self.url, &["complete"]);
        // The Worker hashes the entire stored object before replying. If the reply
        // was lost after commit, repeating complete returns the same ready asset.
        for attempt in 1..=3 {
            match self
                .control(&complete, "POST", Duration::from_secs(15 * 60))
                .await
            {
                Ok(200 | 201) => return Ok(()),
                Ok(status) if !transient(status) || attempt == 3 => {
                    return Err(status_error(status));
                }
                Err(e) if attempt == 3 => return Err(e),
                _ => (),
            }
        }
        unreachable!()
    }

    async fn control(&self, url: &Url, method: &str, wait: Duration) -> io::Result<u16> {
        let headers = format!("{}Content-Length: 0\r\n", self.auth);
        let stream = request(url, method, &headers, &[], READ_TIMEOUT).await?;
        Ok(read_head(&mut BufReader::new(stream), wait).await?.status)
    }

    async fn send_part(&self, file: &mut fs::File, n: u64) -> io::Result<()> {
        let url = child(&self.url, &["parts", &n.to_string()]);
        let offset = (n - 1) * self.part_bytes;
        let size = self.part_bytes.min(self.size - offset);
        for attempt in 1..=3 {
            file.seek(std::io::SeekFrom::Start(offset)).await?;
            match put_file(file, &url, self.auth, size).await {
                Ok(200..=299) => return Ok(()),
                Ok(status) if !transient(status) => return Err(status_error(status)),
                result => {
                    // The response, rather than the part, may have been lost. A
                    // failed status lookup is safe too: replacing a part is idempotent.
                    match self.received(n).await {
                        Ok(true) => return Ok(()),
                        Err(e) if e.kind() == io::ErrorKind::NotFound => return Err(e),
                        _ => (),
                    }
                    if attempt == 3 {
                        return Err(result
                            .err()
                            .unwrap_or_else(|| io::Error::other("part retries exhausted")));
                    }
                }
            }
        }
        unreachable!()
    }

    async fn received(&self, n: u64) -> io::Result<bool> {
        #[derive(Deserialize)]
        struct Status {
            received: Vec<u64>,
        }
        let stream = request(&self.url, "GET", self.auth, &[], READ_TIMEOUT).await?;
        let mut reader = BufReader::new(stream);
        let head = read_head(&mut reader, READ_TIMEOUT).await?;
        if head.status != 200 {
            return Err(status_error(head.status));
        }
        Ok(small_json::<Status>(reader, head)
            .await?
            .received
            .contains(&n))
    }
}

fn transient(status: u16) -> bool {
    matches!(status, 408 | 429 | 500..=599)
}

async fn small_json<T: DeserializeOwned>(
    mut reader: BufReader<Box<dyn ReadWrite>>,
    head: Head,
) -> io::Result<T> {
    let mut bytes = Vec::new();
    let mut body = Body {
        hasher: Sha256::new(),
        written: 0,
        expected: 16 * 1024,
        stall: READ_TIMEOUT,
        out: &mut bytes,
    };
    let transfer = tokio::time::timeout(READ_TIMEOUT, async {
        if head.chunked {
            read_chunked(&mut reader, &mut body).await
        } else if let Some(size) = head.length {
            copy_exact(&mut reader, size, &mut body).await
        } else {
            copy_to_end(&mut reader, &mut body).await
        }
    })
    .await
    .map_err(|_| io::Error::other("upload response timed out"))?;
    transfer.map_err(|_| io::Error::other("invalid upload response body"))?;
    Ok(serde_json::from_slice(&bytes)?)
}
