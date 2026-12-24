/**
 * Quit confirmation when sessions are still running. No ambiguous buttons:
 * one cancels, one names exactly what it does.
 */
import type { JSX } from "react";
import { Modal } from "./ui/Modal";

export function QuitDialog({
  running,
  onCancel,
  onQuit,
}: {
  running: number;
  onCancel: () => void;
  onQuit: () => void;
}): JSX.Element {
  return (
    <Modal label="Quit confirmation" role="alertdialog" className="quit-dialog" onClose={onCancel}>
      <h2>
        {running} session{running === 1 ? " is" : "s are"} still running
      </h2>
      <p>
        Quitting stops their work, and any dev server a session left running. Every transcript is
        saved, and you can resume each session later.
      </p>
      <div className="row modal-actions">
        <span className="spacer" />
        <button type="button" className="btn" onClick={onCancel} autoFocus>
          Cancel
        </button>
        <button type="button" className="btn btn-danger" onClick={onQuit}>
          Quit and stop sessions
        </button>
      </div>
    </Modal>
  );
}
