import { useEffect, useState } from "react";
import { PROJECT_USAGE_BATCH, type Project, type ProjectUsageRow } from "@axo/protocol";
import type { ChatWorkbench } from "./workbench.ts";

type UsageState = {
  project: Project;
  rows: ProjectUsageRow[];
  loading: boolean;
  error: string | null;
  updatedAt: number | null;
};

function initial(project: Project): UsageState {
  return { project, rows: [], loading: project.sessions.length > 0, error: null, updatedAt: null };
}

/** Only mounted for the Usage tab. Cold sessions resume at the back of the queue
 * so a long history never prevents the rest of the project from appearing. */
export function useProjectUsage(workbench: ChatWorkbench, project: Project) {
  const [state, setState] = useState(() => initial(project));
  const [generation, setGeneration] = useState(0);
  const revision = workbench.projectSnapshot?.revision;
  const connected = workbench.link === "connected";
  useEffect(() => {
    let cancelled = false;
    const rows = new Map<string, ProjectUsageRow>();
    const queue = project.sessions.map(ref => ({ ref, page: 1 }));
    function publish(loading: boolean, error: string | null = null) {
      if (!cancelled) setState({ project, rows: [...rows.values()], loading, error, updatedAt: rows.size ? Date.now() : null });
    }
    async function read() {
      if (!queue.length) return publish(false);
      if (!connected || revision === undefined) return publish(false, "Connect to Axo to load usage.");
      publish(true);
      while (!cancelled && queue.length) {
        // Share the account socket with interactive requests, even on warm reads.
        const started = Date.now();
        const batch = queue.splice(0, PROJECT_USAGE_BATCH);
        const result = await workbench.projectUsage({ id: project.id, revision, sessions: batch.map(item => item.ref) });
        if (cancelled) return;
        result.rows.forEach((row, index) => {
          const key = row.hostId + "/" + row.sessionId;
          const previous = rows.get(key)?.usage;
          const item = batch[index]!;
          rows.set(key, row);
          if (row.usage && row.usage.through < row.usage.head &&
              row.usage.through > (previous?.through ?? -1) && item.page < 32) {
            queue.push({ ref: item.ref, page: item.page + 1 });
          }
        });
        publish(queue.length > 0);
        if (queue.length) await new Promise(resolve => setTimeout(resolve, Math.max(0, started + 45 - Date.now())));
      }
    }
    void Promise.resolve().then(read).catch(() => publish(false, "Couldn’t load all usage. Try refreshing."));
    return () => { cancelled = true; };
  }, [workbench, connected, project, revision, generation]);
  return { ...(state.project === project ? state : initial(project)), refresh: () => setGeneration(n => n + 1) };
}
