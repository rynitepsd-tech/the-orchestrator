/**
 * Attachment plumbing shared by every composer (in-session and home-screen
 * launch): kind detection, and persisting pasted/dropped blobs through the
 * engine so the worker can read them from disk.
 */

import { open as openFileDialog } from "@tauri-apps/plugin-dialog";
import { engine } from "../engine-client";
import { basename } from "./prefs";

export interface Attachment {
  kind: "image" | "file";
  name: string;
  path: string;
}

/** A pasted or dropped file on its way to disk. */
export interface Upload {
  kind: "image" | "file";
  name: string;
  stored: Promise<Attachment>;
}

const IMAGE_EXT_RX = /\.(png|jpe?g|gif|webp)$/i;

export function attachmentKind(name: string): "image" | "file" {
  return IMAGE_EXT_RX.test(name) ? "image" : "file";
}

/** Native multi-file picker; empty when the user cancels. */
export async function pickFileAttachments(): Promise<Attachment[]> {
  const picked = await openFileDialog({ multiple: true, title: "Attach files" }).catch(() => null);
  if (!picked) return [];
  const paths = Array.isArray(picked) ? picked : [picked];
  return paths.map((p) => {
    const name = basename(p);
    return { kind: attachmentKind(name), name, path: p };
  });
}

/** Persist a pasted/dropped blob through the engine. */
export function storeBlob(file: File): Upload {
  const name = file.name || (file.type.startsWith("image/") ? "pasted-image.png" : "attachment");
  const kind = file.type.startsWith("image/") ? "image" : attachmentKind(name);
  return { kind, name, stored: store(file, name).then((path) => ({ kind, name, path })) };
}

async function store(file: File, name: string): Promise<string> {
  const buf = await file.arrayBuffer();
  let bin = "";
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return (await engine.request("attachments.store", { name, base64: btoa(bin) })).path;
}
