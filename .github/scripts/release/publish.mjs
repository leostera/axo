import { REPO, changelogFor, commitsSinceTag, latestDecision, reconcileBytes, releaseNotes, requireThat, object } from "./model.mjs";
import { hash, readRemote, run } from "./io.mjs";

export const providers = { read: readRemote, run, env: process.env };

const API = `https://api.github.com/repos/${REPO}`;

async function jsonFrom(io, url, missing = false) {
  const bytes = await io.read(url, missing);
  return bytes === null ? null : JSON.parse(new TextDecoder().decode(bytes));
}

function releaseNotesFor(manifest, root) {
  return releaseNotes(manifest, root ? changelogFor(root, manifest.version) : "",
    root ? commitsSinceTag(root, manifest.tag) : "");
}

/** Finds the tag's release, including a draft (drafts are invisible to /releases/tags). */
export async function githubState(manifest, io = providers) {
  const matches = [];
  for (let page = 1; page <= 10; page += 1) {
    const raw = await jsonFrom(io, `${API}/releases?per_page=100&page=${page}`);
    requireThat(Array.isArray(raw), "GitHub releases list missing");
    const rows = raw.map((r) => object(r, "GitHub release"));
    matches.push(...rows.filter((r) => r.tag_name === manifest.tag));
    if (rows.length < 100) break;
  }
  if (matches.length === 0) return null;
  requireThat(matches.length === 1, `several GitHub releases claim ${manifest.tag}; never delete automatically`);
  const doc = matches[0];
  requireThat(typeof doc.draft === "boolean" && typeof doc.prerelease === "boolean" &&
    typeof doc.id === "number" && Array.isArray(doc.assets), "GitHub release identity differs");
  const assets = doc.assets.map((a) => object(a, "release asset"));
  const seen = new Set();
  for (const asset of assets) {
    requireThat(typeof asset.name === "string" && !seen.has(asset.name), "duplicate asset name");
    seen.add(asset.name);
    const expected = manifest.archives[asset.name];
    requireThat(expected, "unexpected GitHub release asset; never delete automatically");
    requireThat(asset.state === "uploaded" && asset.size === expected.size &&
      asset.digest === `sha256:${expected.sha256}`, `GitHub asset conflicts: ${asset.name}`);
    if (doc.draft) continue;
    const url = `https://github.com/${REPO}/releases/download/${manifest.tag}/${asset.name}`;
    requireThat(asset.browser_download_url === url, `GitHub asset URL differs: ${asset.name}`);
    const bytes = await io.read(url);
    requireThat(bytes, `missing GitHub asset bytes: ${asset.name}`);
    reconcileBytes(expected, { kind: "present", bytes }, hash);
  }
  return { id: doc.id, draft: doc.draft, prerelease: doc.prerelease, assets };
}

export async function reconcile(manifest, root, io = providers) {
  const latestRelease = await jsonFrom(io, `${API}/releases/latest`, true);
  if (latestRelease !== null) {
    const latest = object(latestRelease, "latest GitHub release").tag_name;
    requireThat(typeof latest === "string" && latest.startsWith("v"), "invalid latest GitHub release tag");
    latestDecision(manifest.version, latest);
  }
  const github = await githubState(manifest, io);
  return { githubAssets: github?.assets.map((a) => a.name) ?? [] };
}

/**
 * Immutable releases lock assets at publication, so assets go onto a draft first
 * and the draft is published only once every asset matches the manifest.
 */
export async function publishGithub(manifest, root, io = providers, { prerelease = true } = {}) {
  const names = Object.keys(manifest.archives);
  const complete = (release) => release !== null && release.assets.length === names.length;
  let release = await githubState(manifest, io);
  if (release && !release.draft) {
    requireThat(complete(release), `${manifest.tag} is published without all assets; immutable releases cannot gain assets, so cut a new version`);
    return;
  }
  requireThat(io.env.GH_TOKEN?.trim(), "GitHub release token absent");
  const notes = releaseNotesFor(manifest, root);
  if (!release) {
    io.run([
      "gh", "release", "create", manifest.tag, ...names.map((n) => manifest.archives[n].path),
      "--repo", REPO, "--verify-tag", "--draft", "--title", manifest.tag,
      "--notes", notes, ...(prerelease ? ["--prerelease"] : []),
    ]);
  } else {
    const existing = new Set(release.assets.map((a) => a.name));
    // No --clobber: a name race must fail, not overwrite.
    for (const name of names) {
      if (!existing.has(name)) {
        io.run(["gh", "release", "upload", manifest.tag, manifest.archives[name].path, "--repo", REPO]);
      }
    }
  }
  release = await githubState(manifest, io);
  requireThat(release?.draft && complete(release), "draft GitHub release assets not complete");
  io.run(["gh", "release", "edit", manifest.tag, "--repo", REPO, "--draft=false"]);
  release = await githubState(manifest, io);
  requireThat(release && !release.draft && complete(release), "published GitHub release not verified");
}
