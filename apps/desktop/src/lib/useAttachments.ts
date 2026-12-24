/** Attachment state plus the paste, drop and pick handlers every composer needs. */

import type { ClipboardEvent, DragEvent } from "react";
import { useState } from "react";
import { useStore } from "../store";
import { type Attachment, pickFileAttachments, storeBlob } from "./attachments";

export function useAttachments(initial: Attachment[] = []) {
  const [attachments, setAttachments] = useState(initial);
  const [dragOver, setDragOver] = useState(false);

  const pick = async () => {
    const picked = await pickFileAttachments();
    if (picked.length) setAttachments((prev) => [...prev, ...picked]);
  };

  const addBlobs = async (files: File[]) => {
    for (const f of files) {
      try {
        const att = await storeBlob(f);
        setAttachments((prev) => [...prev, att]);
      } catch (e) {
        useStore.getState().setEngineError(e as never);
      }
    }
  };

  const take = (e: ClipboardEvent | DragEvent, list?: FileList) => {
    const files = Array.from(list ?? []).filter((f) => f.size > 0);
    if (!files.length) return;
    e.preventDefault();
    void addBlobs(files);
  };

  return {
    attachments,
    setAttachments,
    remove: (i: number) => setAttachments((prev) => prev.filter((_, j) => j !== i)),
    pick,
    dragOver,
    onPaste: (e: ClipboardEvent) => take(e, e.clipboardData?.files),
    dropZone: {
      onDragOver: (e: DragEvent) => {
        if (!e.dataTransfer?.types.includes("Files")) return;
        e.preventDefault();
        setDragOver(true);
      },
      onDragLeave: (e: DragEvent) => {
        // Crossing onto a child fires a leave too; only the way out counts.
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false);
      },
      onDrop: (e: DragEvent) => {
        setDragOver(false);
        take(e, e.dataTransfer?.files);
      },
    },
  };
}
