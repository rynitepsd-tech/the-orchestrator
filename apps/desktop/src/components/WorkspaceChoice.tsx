import type { JSX } from "react";
import { useEffect, useState } from "react";
import { engine, errorMessage } from "../engine-client";
import { FolderIcon, WorktreeIcon } from "./icons";
import { Select } from "./ui/Select";

interface WorkspaceSelection {
  mode: "shared" | "isolated";
  setChoice: (mode: "shared" | "isolated") => void;
  git: boolean | null;
  error?: string;
  ready: boolean;
}

export function useWorkspaceChoice(projectPath: string, disabled = false): WorkspaceSelection {
  const [choice, setChoice] = useState<"shared" | "isolated" | null>(null);
  const [capability, setCapability] = useState<{
    path: string;
    git: boolean;
    error?: string;
  } | null>(null);
  const git = capability?.path === projectPath ? capability.git : null;
  const error = capability?.path === projectPath ? capability.error : undefined;
  const mode = choice ?? (git ? "isolated" : "shared");
  useEffect(() => {
    let cancelled = false;
    setCapability(null);
    setChoice(null);
    if (!projectPath.trim() || disabled) return;
    const timer = setTimeout(() => {
      void engine
        .request("project.open", { path: projectPath.trim() })
        .then(({ project }) => {
          if (!cancelled) setCapability({ path: projectPath, git: Boolean(project.git) });
        })
        .catch((failure: unknown) => {
          if (!cancelled)
            setCapability({
              path: projectPath,
              git: false,
              error: errorMessage(failure),
            });
        });
    }, 200);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [projectPath, disabled]);
  return { mode, setChoice, git, error, ready: git !== null && !error };
}

/** Where the session's edits land: its own git worktree, or the folder itself. */
export function WorkspaceChoice({
  workspace,
  disabled,
  variant = "ghost",
}: {
  workspace: WorkspaceSelection;
  disabled?: boolean;
  variant?: "field" | "ghost";
}): JSX.Element {
  const { git, mode, error } = workspace;
  return (
    <Select
      label="Workspace"
      title="Where this session's changes are made"
      variant={variant}
      menuClassName="workspace-menu"
      value={mode}
      disabled={git === null || disabled}
      onChange={workspace.setChoice}
      options={[
        {
          value: "isolated",
          label: "Isolated worktree",
          icon: <WorktreeIcon />,
          disabled: !git,
          description:
            git === false && !error
              ? "Needs a git repository with at least one commit."
              : "A separate checkout of the last commit, kept after you close the session. Uncommitted changes, untracked files and installed dependencies are not copied.",
        },
        {
          value: "shared",
          label: "Project folder",
          icon: <FolderIcon />,
          description:
            "Works in the folder as it is, uncommitted changes included. Sessions here share files, so their edits can overlap.",
        },
      ]}
    >
      {git === null ? <span className="select-value">Checking project…</span> : undefined}
    </Select>
  );
}
