/**
 * Images that come back out of the conversation, saved where the composer can
 * attach them again.
 *
 * Same folder and naming as `attachments.store` in ../handlers.ts, which does
 * this for an image the user picks; keep the two in step if either changes.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NavigateTreeResult } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ResponsePayloads } from "@orchestrator/protocol";

type SavedImage = NonNullable<ResponsePayloads["session.rewind"]["attachments"]>[number];

export function saveImages(images: NonNullable<NavigateTreeResult["editorImages"]>): SavedImage[] {
  if (!images.length) return [];
  const dir = join(tmpdir(), "orchestrator-attachments");
  mkdirSync(dir, { recursive: true });
  const stamp = Date.now().toString(36);
  return images.map((image, index) => {
    const extension = image.mimeType.split("/")[1]?.replace(/[^\w]+/g, "_") || "png";
    const name = `image-${index + 1}.${extension === "jpeg" ? "jpg" : extension}`;
    const path = join(dir, `${stamp}-${crypto.randomUUID().slice(0, 8)}-${name}`);
    writeFileSync(path, Buffer.from(image.data, "base64"));
    return { kind: "image", path, name };
  });
}
