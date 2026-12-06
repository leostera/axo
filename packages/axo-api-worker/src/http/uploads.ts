import { ASSET_LIMITS, assetNameSchema, assetTypeOf } from "@axo/protocol";
import { json } from "../auth/account-access";
import type { AxoAssetsDO } from "../assets/assets-do";
import type { ReserveInput } from "../assets/reservation";
import type { UploadAction } from "../assets/multipart";
import { boundedBody } from "./body";

type Caller = {accountId: string; by: string};
type Uploads = Pick<AxoAssetsDO, "beginUpload" | "uploadAction">;

export function uploadInput(request: Request, who: Caller, hash: string, size: number): ReserveInput | Response {
  let rawName: string;
  try { rawName = decodeURIComponent(request.headers.get("X-Axo-Asset-Name") ?? ""); }
  catch { return json({error: "Invalid file name", code: "invalid"}, 400); }
  const name = assetNameSchema.safeParse(rawName);
  if (!name.success) return json({error: "Invalid file name", code: "invalid"}, 400);
  return {hash, size, name: name.data, type: assetTypeOf(request.headers.get("Content-Type")), createdBy: who.by};
}

export async function serveUploads(request: Request, index: Uploads, who: Caller, hash: string) {
  const tail = new URL(request.url).pathname.split(`/assets/${hash}/uploads`)[1];
  if (tail === "") {
    if (request.method !== "POST") return json({error: "Method not allowed"}, 405, {Allow: "POST"});
    const text = await boundedBody(request);
    let size: unknown;
    try { size = JSON.parse(text ?? "")?.size; } catch { /* Invalid JSON has no size. */ }
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 1) return json({error: "Invalid size", code: "invalid"}, 400);
    if (size > ASSET_LIMITS.assetBytes) return json({error: "An asset is at most 5 GiB", code: "tooLarge"}, 413);
    const input = uploadInput(request, who, hash, size);
    return input instanceof Response ? input : index.beginUpload(who.accountId, input);
  }
  const match = /^\/([a-f0-9-]{36})(?:\/(complete)|\/parts\/([1-9][0-9]{0,2}))?$/.exec(tail ?? "");
  if (!match?.[1]) return json({error: "No such upload"}, 404);
  const [, id, complete, part] = match;
  const action: UploadAction = part ? {kind: "part", number: Number(part)} : complete ? {kind: "complete"} :
    {kind: request.method === "DELETE" ? "abort" : "status"};
  const allowed = part ? ["PUT"] : complete ? ["POST"] : ["DELETE", "GET"];
  if (!allowed.includes(request.method)) return json({error: "Method not allowed"}, 405, {Allow: allowed.join(", ")});
  return index.uploadAction(who.accountId, hash, id, action, part ? request.body : null, request.headers.get("Content-Length"));
}
