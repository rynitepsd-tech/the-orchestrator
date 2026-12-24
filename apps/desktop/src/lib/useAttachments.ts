/** Attachment state plus the paste, drop and pick handlers every composer needs. */

import type { ClipboardEvent, DragEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { useStore } from "../store";
import { type Attachment, pickFileAttachments, storeBlob, type Upload } from "./attachments";

/**
 * `onLate` gets what is ready only after its composer has left the screen.
 * `closed` is a composer whose message is leaving: a file would miss it.
 */
export function useAttachments(
  initial: Attachment[],
  onLate: (late: Attachment[]) => void,
  closed = false,
) {
  const [attachments, setAttachments] = useState(initial);
  const [dragOver, setDragOver] = useState(false);
  /** Files still being stored. One that a message has taken along is no longer in here. */
  const uploads = useRef(new Set<Upload>());
  const [uploading, setUploading] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const add = (ready: Attachment[]) => {
    if (!ready.length) return;
    if (mounted.current) setAttachments((prev) => [...prev, ...ready]);
    else onLate(ready);
  };

  const upload = (file: File) => {
    const up = storeBlob(file);
    uploads.current.add(up);
    setUploading(true);
    const ours = () => {
      const still = uploads.current.delete(up);
      setUploading(uploads.current.size > 0);
      return still;
    };
    up.stored.then(
      (ready) => {
        if (ours()) add([ready]);
      },
      (e) => {
        if (ours()) useStore.getState().setEngineError(e);
      },
    );
  };

  const take = (e: ClipboardEvent | DragEvent, list?: FileList) => {
    const files = Array.from(list ?? []).filter((f) => f.size > 0);
    if (!files.length) return;
    e.preventDefault();
    if (!closed) for (const f of files) upload(f);
  };

  return {
    attachments,
    setAttachments,
    remove: (i: number) => setAttachments((prev) => prev.filter((_, j) => j !== i)),
    pick: async () => add(await pickFileAttachments()),
    uploading,
    /** Hand over the files that are not stored yet, for a message that waits for them. */
    takeUploads: (): Upload[] => {
      const taken = [...uploads.current];
      uploads.current.clear();
      setUploading(false);
      return taken;
    },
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
