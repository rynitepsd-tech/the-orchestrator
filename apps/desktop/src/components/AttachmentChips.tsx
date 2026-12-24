import type { JSX } from "react";
import { CloseIcon, FileIcon, ImageIcon } from "./icons";

export function AttachmentChips({
  attachments,
  onRemove,
}: {
  attachments: Array<{ kind: "image" | "file"; name: string; path?: string }>;
  onRemove?: (index: number) => void;
}): JSX.Element {
  return (
    <div className="attachment-row">
      {attachments.map((a, i) => (
        <span key={`${a.path}-${i}`} className="attachment" title={a.path}>
          {a.kind === "image" ? <ImageIcon size={14} /> : <FileIcon size={14} />}
          <span className="truncate">{a.name}</span>
          {onRemove && (
            <button
              type="button"
              className="attachment-remove"
              aria-label={`Remove ${a.name}`}
              onClick={() => onRemove(i)}
            >
              <CloseIcon size={12} />
            </button>
          )}
        </span>
      ))}
    </div>
  );
}
