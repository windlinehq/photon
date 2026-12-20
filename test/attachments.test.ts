import { expect, test } from "bun:test";
import { Transport } from "../src/photon";

test("incoming HEIC becomes a JPEG and a broken HEIF does not block the group", async () => {
  const photo = Bun.file(import.meta.dir + "/blue.heic");
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const broken = path.includes("/broken");
      if (path.endsWith("/content")) return new Response(broken ? "bad" : photo);
      return Response.json({ id: broken ? "broken" : "photo", projectId: "project",
        sizeBytes: broken ? 3 : photo.size, contentType: broken ? "image/heif" : "image/heic",
        filename: "a/b.HEIC", createdAt: "now", updatedAt: "now" });
    },
  });
  try {
    const client = new Transport("project", "test", new AbortController().signal, server.url.origin);
    const [notice, file] = await client.parts({ type: "group", parts: [
      { type: "attachment", attachmentId: "broken" }, { type: "attachment", attachmentId: "photo" },
    ] });
    expect(notice.type).toBe("text");
    expect(file).toMatchObject({ type: "file", mimeType: "image/jpeg", name: "a_b.jpg" });
    if (file.type !== "file") throw new Error("Expected file.");
    const image = new Bun.Image(Buffer.from(file.data, "base64"));
    expect(await image.metadata()).toMatchObject({ format: "jpeg", width: 32, height: 16 });
  } finally { await server.stop(true); }
});
