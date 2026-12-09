// A checkout's working-tree files grouped the way `git status` shows them: conflicted, staged, unstaged, untracked.
// Pure (types only), for every reader of a WorkingStatus: the MCP git tools, `vibeboard git status`, the Git panel.
import type { WorkingFile } from "./types.ts";

export interface FileGroups {
  conflicted: WorkingFile[];
  /** Files with a staged change (a file staged and edited again is in unstaged too). */
  staged: WorkingFile[];
  unstaged: WorkingFile[];
  untracked: WorkingFile[];
}

/** The files by group, each group in the order given. */
export function groupFiles(files: readonly WorkingFile[]): FileGroups {
  const groups: FileGroups = { conflicted: [], staged: [], unstaged: [], untracked: [] };
  for (const file of files) {
    if (file.conflicted) groups.conflicted.push(file);
    else if (file.untracked) groups.untracked.push(file);
    else {
      if (file.staged) groups.staged.push(file);
      if (file.unstaged) groups.unstaged.push(file);
    }
  }
  return groups;
}
