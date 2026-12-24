import type { SessionSource } from "@orchestrator/protocol";
import { type JSX, useEffect, useRef, useState } from "react";
import { projectDisplayName } from "../lib/prefs";
import { useStore } from "../store";
import { AlertIcon, CheckIcon, CloseIcon, CopyIcon } from "./icons";
import { Markdown } from "./Markdown";
import { Modal } from "./ui/Modal";
import { ProjectTile } from "./ui/marks";

/** Reading a source never switches OMP branches or starts a model run. */
export function SourceViewer({
  source,
  onClose,
  onOpenConversation,
}: {
  source: SessionSource;
  onClose: () => void;
  onOpenConversation: () => Promise<void>;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const aliases = useStore((s) => s.prefs.projectAliases);
  useEffect(() => () => clearTimeout(timer.current), []);

  const { hit } = source;
  const project = projectDisplayName(hit.projectPath, aliases);

  return (
    <Modal label={`Saved message from ${hit.title}`} className="srcview" onClose={onClose}>
      <header className="srcview-head">
        <div className="srcview-text">
          <h2>{hit.title}</h2>
          <p className="srcview-meta">
            <ProjectTile path={hit.projectPath} name={project} size={16} />
            <span>{project}</span>
            <span>{hit.role === "user" ? "Your message" : "Assistant message"}</span>
            {hit.at && (
              <span>
                {new Date(hit.at).toLocaleString(undefined, {
                  dateStyle: "medium",
                  timeStyle: "short",
                })}
              </span>
            )}
          </p>
        </div>
        <button type="button" className="icon-btn" title="Close" onClick={onClose}>
          <CloseIcon size={16} />
        </button>
      </header>
      <div className="srcview-body selectable">
        <Markdown text={source.text} projectPath={hit.projectPath} />
      </div>
      {error && (
        <div className="banner" role="alert">
          <AlertIcon size={15} />
          <div className="banner-body">{error}</div>
        </div>
      )}
      <footer className="srcview-foot">
        <span className="hint" title={`Entry ${hit.entryId}`}>
          From a saved conversation, not a new answer
        </span>
        <button
          type="button"
          className="btn"
          onClick={() => {
            void navigator.clipboard.writeText(source.text).then(
              () => {
                setCopied(true);
                setError(undefined);
                clearTimeout(timer.current);
                timer.current = setTimeout(() => setCopied(false), 1500);
              },
              (e) => setError(String(e)),
            );
          }}
        >
          {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
          <span role="status">{copied ? "Copied" : "Copy"}</span>
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            setError(undefined);
            void onOpenConversation()
              .catch((e) => setError(String(e)))
              .finally(() => setBusy(false));
          }}
        >
          {busy ? "Opening…" : "Open conversation"}
        </button>
      </footer>
    </Modal>
  );
}
