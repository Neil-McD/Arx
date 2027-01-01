// Bytes for files on posts and replies in PolyNet for Mac. The caller has read
// the credentials and turns an error into the Member API's own error shape.
import { internal } from "./_generated/api";
import type { Credentials } from "./connectedAppMemberAccess";
import { isApprovalId } from "./connectedAppMemberRequest";
import { openAttachmentDownload, streamAttachmentUpload } from "./httpCommunityAttachments";

type Refusal = { error: string; retryAfterMs?: number };

class Refused extends Error {
  constructor(readonly refusal: Refusal) { super(refusal.error); }
}
function accept<T extends object>(result: T | Refusal): T {
  if ("error" in result && result.error) throw new Refused(result as Refusal);
  return result as T;
}

const streamErrors: Record<string, string> = {
  community_attachment_empty: "invalid_request",
  community_attachment_too_large: "payload_too_large",
  community_attachment_content_invalid: "unsupported_media_type",
};

// A name that isn't valid percent-encoding is a malformed request, not a file.
function fileName(req: Request) {
  try {
    const name = decodeURIComponent(req.headers.get("x-polynet-file-name") ?? "").trim();
    return !name || name.length > 255 || /[\x00-\x1f\x7f/\\]/.test(name) ? null : name;
  } catch { return null; }
}

async function upload(ctx: any, req: Request, credentials: Credentials): Promise<Response> {
  const header = (name: string) => req.headers.get(name) ?? undefined;
  const key = header("idempotency-key")?.toLowerCase(), postingId = header("x-polynet-posting-id");
  const channelId = header("x-polynet-channel-id"), rootId = header("x-polynet-root-id");
  const name = fileName(req);
  if (!isApprovalId(key)) throw new Refused({ error: "invalid_idempotency_key" });
  if (!isApprovalId(postingId) || !channelId || rootId === "" || !name) throw new Refused({ error: "invalid_request" });
  const length = Number(header("content-length") ?? NaN);
  let status = 201;
  const attachment = await streamAttachmentUpload(ctx, req, {
    prepare: async mime => {
      const prepared = accept(await ctx.runMutation(internal.connectedAppMemberAttachments.prepareInternal, {
        ...credentials, key, postingId, channelId, name, mime, ...(rootId ? { rootId } : {}),
        ...(Number.isSafeInteger(length) ? { size: length } : {}),
      }));
      if (!("attachment" in prepared)) return prepared as any;
      status = 200;
      return { answer: prepared.attachment };
    },
    finish: async file => accept<{ attachment: unknown }>(
      await ctx.runMutation(internal.connectedAppMemberAttachments.finishInternal, { ...credentials, postingId, ...file })).attachment,
  });
  return new Response(JSON.stringify({ attachment }), { status, headers: { "content-type": "application/json" } });
}

export async function memberAttachmentRequest(ctx: any, req: Request, credentials: Credentials, attachmentId?: string): Promise<Response | Refusal> {
  try {
    if (attachmentId === undefined) return await upload(ctx, req, credentials);
    return await openAttachmentDownload(async () => accept<{ source: { url: string; name: string } }>(
      await ctx.runQuery(internal.connectedAppMemberAttachments.resolveDownloadInternal, { ...credentials, attachmentId })).source,
    req.signal) ?? { error: "resource_not_found" };
  } catch (error) {
    if (error instanceof Refused) return error.refusal;
    const code = error instanceof Error ? streamErrors[error.message] : undefined;
    if (code) return { error: code };
    throw error;
  }
}
