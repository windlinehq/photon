import { Photon, type EventStreamItem, type SendContent } from "@photon-ai/api/2026-07-01";
import { createHash } from "node:crypto";
import type { SendMessagePart } from "@windline/sdk";

export interface Address {
  space: string;
  receiver: string;
  sender: string;
  platform: string;
  direct: boolean;
  message: string;
}

export interface Incoming extends Address {
  timestamp: string;
  handle: string;
  content: unknown;
}

export function incoming(item: EventStreamItem, projectId: string): Incoming | undefined {
  if (item.kind !== "delivery") return;
  const { event } = item;
  if (event.unknown || event.type !== "message.received" || event.data.projectId !== projectId) return;
  const m = event.data.object;
  if (m.status !== "received" || m.deletedAt || m.projectId !== projectId ||
      m.sentBy.kind !== "human" || m.receivedBy?.kind !== "agent" || !m.space.id || !m.receivedBy.id ||
      !m.sentBy.id || !m.id) return;
  return {
    space: m.space.id, receiver: m.receivedBy.id, sender: m.sentBy.id, platform: m.platform,
    direct: m.space.kind === "direct", message: m.id, timestamp: m.timestamps.receivedAt,
    handle: typeof m.sentBy.handle === "string" ? m.sentBy.handle : m.sentBy.id,
    content: m.content,
  };
}

export function key(...parts: string[]) {
  return "wl-" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function textChunks(text: string, platform: string) {
  const size = platform === "sms" ? 1400 : platform === "email" ? 50000 : 3500;
  const chars = Array.from(text);
  const result: string[] = [];
  for (let offset = 0; offset < chars.length; offset += size)
    result.push(chars.slice(offset, offset + size).join(""));
  return result;
}

export class Transport {
  private api: Photon;
  constructor(readonly projectId: string, key: string, private signal: AbortSignal, baseUrl?: string) {
    this.api = new Photon({ baseUrl, headers: { Authorization: "Bearer " + key }, timeoutMs: 20000, telemetry: false });
  }

  subscribe(startSeq: number) {
    return this.api.events.subscribe({ projectId: this.projectId, startSeq, signal: this.signal });
  }

  async recent() {
    const page = await this.api.projects.listMessages({
      path: { projectId: this.projectId }, query: { direction: "received", pageSize: 20 },
    }, { signal: this.signal });
    return page.items.flatMap(m => "space" in m && "id" in m.space && "id" in m.sentBy ? [{
      platform: m.platform, spaceId: m.space.id, kind: m.space.kind, senderId: m.sentBy.id, receiverId: m.receivedBy && "id" in m.receivedBy ? m.receivedBy.id : undefined,
    }] : []);
  }

  async parts(content: unknown) {
    const parts: SendMessagePart[] = [];
    const group = content as { type?: string; parts?: unknown[] } | undefined;
    let remaining = 20 * 1024 * 1024;
    let count = 0;
    for (const raw of group?.type === "group" && Array.isArray(group.parts) ? group.parts : [content]) {
      const p = raw as { type?: string; text?: unknown; attachmentId?: unknown } | undefined;
      if (p?.type === "text" && typeof p.text === "string" && p.text.trim()) parts.push({ type: "text", text: p.text });
      if ((p?.type === "attachment" || p?.type === "voice" || p?.type === "sticker") && typeof p.attachmentId === "string") {
        const path = { projectId: this.projectId, attachmentId: p.attachmentId };
        const opts = { signal: this.signal };
        if (++count > 10) {
          parts.push({ type: "text", text: "[Additional attachments omitted]" });
          break;
        }
        const info = await this.api.projects.getAttachment({ path }, opts);
        if (!Number.isSafeInteger(info.sizeBytes) || info.sizeBytes < 0 || info.sizeBytes > remaining) {
          parts.push({ type: "text", text: "[Oversized attachment omitted]" });
          continue;
        }
        const blob = await this.api.projects.downloadAttachment({ path }, opts);
        if (blob.size > remaining) throw new Error("Attachment exceeds limit.");
        remaining -= blob.size;
        let bytes = Buffer.from(await blob.arrayBuffer());
        let mimeType = info.contentType;
        let name = info.filename?.replace(/[\\/\x00-\x1f]/g, "_");
        if (/^image\/hei[cf](?:;|$)/i.test(mimeType)) {
          const { default: convert } = await import("heic-convert");
          try {
            bytes = Buffer.from(await convert({ buffer: bytes, format: "JPEG" }));
          } catch {
            parts.push({ type: "text", text: "[Could not convert HEIC image to JPEG]" });
            continue;
          }
          const extra = Math.max(0, bytes.length - blob.size);
          if (extra > remaining) {
            parts.push({ type: "text", text: "[Oversized attachment omitted]" });
            continue;
          }
          remaining -= extra;
          mimeType = "image/jpeg";
          if (name) name = name.replace(/\.hei[cf]$/i, "") + ".jpg";
        }
        parts.push({ type: "file", data: bytes.toString("base64"), mimeType, name });
      }
    }
    return parts;
  }

  async upload(file: { name?: string; mimeType: string; data: string }, idempotencyKey: string) {
    const result = await this.api.projects.uploadAttachment({
      path: { projectId: this.projectId }, headers: { idempotencyKey },
      body: new File([Buffer.from(file.data, "base64")], file.name ?? "attachment", { type: file.mimeType }),
    }, { signal: this.signal });
    return result.id;
  }

  async send(to: Address, content: SendContent, idempotencyKey: string, signal?: AbortSignal) {
    const parent = content.type === "reaction" || to.platform === "email" || to.platform === "telegram";
    const response = await this.api.projects.sendMessage({
      path: { projectId: this.projectId }, headers: { idempotencyKey },
      body: { spaceId: to.space, senderId: to.receiver, content,
        ...(parent && to.message ? { parentMessageId: to.message } : {}) },
    }, { signal: signal ? AbortSignal.any([signal, this.signal]) : this.signal });
    if (response.status === "failed") throw new Error("Photon rejected send.");
  }
}
