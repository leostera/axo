import {
  DEFAULT_PROJECT_DEFAULTS,
  PROJECT_CONFLICT,
  projectDefaultsSchema,
  projectModelSchema,
  type Project,
  type ProjectDefaults,
  type ProjectDefaultsPatch,
  type ProjectModel,
  type ProjectRef,
  type ProjectRequest,
  type ProjectSnapshot,
} from "@axo/protocol";

export type ProjectOutcome = { result: ProjectSnapshot } | { error: { code: number; message: string } };
export type ProjectDefaultsOutcome = { result: ProjectDefaults } | { error: { code: number; message: string } };
type Metadata = Omit<Project, "sessions" | "coordinator" | "symbol" | "coordinatorModel" | "sessionModel">;
type Change = Exclude<ProjectRequest, { op: "list" }>;
type ProjectDefaultsRow = {
  maximize_parallelism: number;
  instructions: string;
  coordinator_model: string | null;
  session_model: string | null;
};

function parseStoredModel(raw: string | null): ProjectModel | null {
  if (!raw) return null;
  try {
    const parsed = projectModelSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function cloneDefaults(value: ProjectDefaults): ProjectDefaults {
  return {
    maximizeParallelism: value.maximizeParallelism,
    instructions: value.instructions,
    coordinatorModel: value.coordinatorModel
      ? {
          agent: value.coordinatorModel.agent,
          ...(value.coordinatorModel.model ? { model: { ...value.coordinatorModel.model } } : {}),
          ...(value.coordinatorModel.thinkingLevel ? { thinkingLevel: value.coordinatorModel.thinkingLevel } : {}),
        }
      : null,
    sessionModel: value.sessionModel
      ? {
          agent: value.sessionModel.agent,
          ...(value.sessionModel.model ? { model: { ...value.sessionModel.model } } : {}),
          ...(value.sessionModel.thinkingLevel ? { thinkingLevel: value.sessionModel.thinkingLevel } : {}),
        }
      : null,
  };
}

// Keep the complete directory well under the 16 MiB fragmented reply limit, including
// UTF-8 and JSON escaping. Session rows contain only two UUIDs, never transcripts.
const MAX_PROJECTS = 512;
const MAX_METADATA_BYTES = 4 * 1024 * 1024;
const MAX_MEMBERS = 32_768;

function rejected(message: string, code = -32602): ProjectOutcome {
  return { error: { code, message } };
}

/** One directory per account. The composite key makes a move one atomic reassignment. */
export class ProjectStore {
  private readonly sql: SqlStorage;
  private cachedDefaults: ProjectDefaults | null = null;

  constructor(private readonly storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS project_state (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), revision INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, name_key TEXT UNIQUE NOT NULL, metadata TEXT NOT NULL)");
    // Older workers return metadata verbatim. Keep it readable by strict clients after a rollback.
    this.sql.exec(`CREATE TABLE IF NOT EXISTS project_symbols (
      project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, symbol TEXT NOT NULL)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS project_models (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, role TEXT NOT NULL, config TEXT NOT NULL,
      PRIMARY KEY(project_id, role))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS project_defaults (
      singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
      maximize_parallelism INTEGER NOT NULL DEFAULT 0,
      instructions TEXT NOT NULL DEFAULT '',
      coordinator_model TEXT,
      session_model TEXT)`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS project_sessions (
      host_id TEXT NOT NULL, session_id TEXT NOT NULL, project_id TEXT NOT NULL REFERENCES projects(id),
      PRIMARY KEY(host_id, session_id))`);
    this.sql.exec(`CREATE TABLE IF NOT EXISTS project_coordinators (
      project_id TEXT PRIMARY KEY REFERENCES projects(id), host_id TEXT NOT NULL, session_id TEXT NOT NULL,
      FOREIGN KEY(host_id, session_id) REFERENCES project_sessions(host_id, session_id) ON DELETE CASCADE)`);
  }

  defaults(): ProjectDefaults {
    if (this.cachedDefaults) return cloneDefaults(this.cachedDefaults);
    const row = this.sql.exec<ProjectDefaultsRow>(
      "SELECT maximize_parallelism, instructions, coordinator_model, session_model FROM project_defaults WHERE singleton = 1",
    ).toArray()[0];
    const resolved: ProjectDefaults = row
      ? {
          maximizeParallelism: row.maximize_parallelism === 1,
          instructions: row.instructions,
          coordinatorModel: parseStoredModel(row.coordinator_model),
          sessionModel: parseStoredModel(row.session_model),
        }
      : { ...DEFAULT_PROJECT_DEFAULTS };
    this.cachedDefaults = resolved;
    return cloneDefaults(resolved);
  }

  updateDefaults(patch: ProjectDefaultsPatch): ProjectDefaults {
    return this.storage.transactionSync(() => {
      const current = this.defaults();
      const next = projectDefaultsSchema.parse({
        maximizeParallelism: patch.maximizeParallelism ?? current.maximizeParallelism,
        instructions: patch.instructions ?? current.instructions,
        coordinatorModel: patch.coordinatorModel === undefined ? current.coordinatorModel : patch.coordinatorModel,
        sessionModel: patch.sessionModel === undefined ? current.sessionModel : patch.sessionModel,
      });
      this.sql.exec(
        `INSERT INTO project_defaults (singleton, maximize_parallelism, instructions, coordinator_model, session_model)
         VALUES (1, ?, ?, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET
           maximize_parallelism = excluded.maximize_parallelism,
           instructions = excluded.instructions,
           coordinator_model = excluded.coordinator_model,
           session_model = excluded.session_model`,
        next.maximizeParallelism ? 1 : 0,
        next.instructions,
        next.coordinatorModel ? JSON.stringify(next.coordinatorModel) : null,
        next.sessionModel ? JSON.stringify(next.sessionModel) : null,
      );
      this.cachedDefaults = next;
      return cloneDefaults(next);
    });
  }

  coordinator(id: string) {
    return this.sql.exec<{ host_id: string; session_id: string }>(
      "SELECT host_id, session_id FROM project_coordinators WHERE project_id=?", id).toArray()[0];
  }

  coordinatorProject(ref: ProjectRef): { projectId: string; projectName: string } | null {
    const row = this.sql.exec<{ project_id: string; metadata: string }>(
      `SELECT c.project_id, p.metadata
       FROM project_coordinators c
       JOIN projects p ON p.id = c.project_id
       WHERE c.host_id=? AND c.session_id=?
       LIMIT 1`,
      ref.hostId,
      ref.sessionId,
    ).toArray()[0];
    if (!row) return null;
    const metadata = JSON.parse(row.metadata) as Metadata;
    return { projectId: row.project_id, projectName: metadata.name };
  }

  hasSession(ref: ProjectRef): boolean {
    return this.sql.exec("SELECT 1 FROM project_sessions WHERE host_id=? AND session_id=?",
      ref.hostId, ref.sessionId).toArray().length > 0;
  }

  /** One membership lookup per batch or fork family, including versions on other hosts. */
  membersWithin(projectId: string, refs: ProjectRef[]): Set<string> {
    const members = new Set<string>();
    for (let start = 0; start < refs.length; start += 512) {
      const keys = refs.slice(start, start + 512).map(({ hostId, sessionId }) => [hostId, sessionId]);
      const rows = this.sql.exec<{ host_id: string; session_id: string }>(`
        SELECT host_id, session_id FROM json_each(?) JOIN project_sessions
        ON host_id=json_extract(value,'$[0]') AND session_id=json_extract(value,'$[1]') WHERE project_id=?`,
        JSON.stringify(keys), projectId);
      for (const row of rows) members.add(row.host_id + "/" + row.session_id);
    }
    return members;
  }

  revision(): number {
    return this.sql.exec<{ revision: number }>("SELECT revision FROM project_state").toArray()[0]?.revision ?? 0;
  }

  private advance(): number {
    return this.sql.exec<{ revision: number }>(`INSERT INTO project_state VALUES(1, 1)
      ON CONFLICT(singleton) DO UPDATE SET revision=revision+1 RETURNING revision`).one().revision;
  }

  list(): ProjectSnapshot {
    const projects = new Map<string, Project>();
    for (const { metadata, symbol } of this.sql.exec<{ metadata: string; symbol: string | null }>(`
      SELECT metadata, symbol FROM projects LEFT JOIN project_symbols ON projects.id=project_id ORDER BY projects.rowid DESC`)) {
      const record = JSON.parse(metadata) as Metadata;
      projects.set(record.id, { ...record, ...(symbol === null ? {} : { symbol }), sessions: [] });
    }
    for (const row of this.sql.exec<{ project_id: string; role: "coordinatorModel" | "sessionModel"; config: string }>(
      "SELECT project_id, role, config FROM project_models")) {
      projects.get(row.project_id)![row.role] = JSON.parse(row.config);
    }
    for (const ref of this.sql.exec<{ host_id: string; session_id: string; project_id: string }>(
      "SELECT host_id, session_id, project_id FROM project_sessions ORDER BY rowid")) {
      projects.get(ref.project_id)!.sessions.push({ hostId: ref.host_id, sessionId: ref.session_id });
    }
    for (const row of this.sql.exec<{ project_id: string; host_id: string; session_id: string }>("SELECT * FROM project_coordinators")) {
      projects.get(row.project_id)!.coordinator = { hostId: row.host_id, sessionId: row.session_id };
    }
    return { revision: this.revision(), projects: [...projects.values()] };
  }

  /** Called after checking ownership on the relevant hosts. Recheck the revision here,
   * as an assignment, a rename or a new branch could have landed during those reads. */
  change(change: Change): ProjectOutcome {
    return this.storage.transactionSync(() => {
      if (change.revision !== this.revision())
        return rejected("Projects changed. Refresh and try again.", PROJECT_CONFLICT);
      const { id } = change;
      const prior = id && this.sql.exec<{ metadata: string }>("SELECT metadata FROM projects WHERE id=?", id).toArray()[0];
      const current = prior ? JSON.parse(prior.metadata) as Metadata : undefined;
      if ("sessions" in change && id && !this.fits(change.sessions))
        return rejected("This account has reached the project session limit.");

      let metadata: Metadata | undefined;
      let symbol: string | null | undefined;
      switch (change.op) {
        case "create": {
          if (current) return rejected("This project already exists.");
          if (this.sql.exec("SELECT id FROM projects LIMIT 1 OFFSET ?", MAX_PROJECTS - 1).toArray().length)
            return rejected("This account has reached the project limit.");
          const { id, name, icon, instructions, pinned } = change;
          metadata = { id, name, icon, instructions, pinned, archived: false };
          symbol = change.symbol;
          break;
        }
        case "update": {
          if (!current) return rejected("Project not found.");
          const { op, revision, symbol: replacement, coordinatorModel, sessionModel, ...patch } = change;
          metadata = { ...current, ...patch };
          // Older clients can change the icon or send the same fallback with a rename.
          symbol = replacement === undefined && metadata.icon !== current.icon ? null : replacement;
          break;
        }
        case "coordinate":
        case "promote": {
          if (!current || current.archived) return rejected("Project unavailable.");
          if (change.op === "coordinate" && this.coordinator(current.id))
            return rejected("This project already has a coordinator.", PROJECT_CONFLICT);
          const [ref] = change.sessions;
          const owner = this.sql.exec<{ project_id: string }>(
            "SELECT project_id FROM project_sessions WHERE host_id=? AND session_id=?", ref.hostId, ref.sessionId).toArray()[0];
          if (change.op === "promote" && owner?.project_id !== current.id)
            return rejected("Only a member of this project can become its coordinator.");
          if (owner && owner.project_id !== current.id) return rejected("The session belongs to another project.");
          break;
        }
        case "move":
          if (id && !current) return rejected("Project not found.");
          if (current?.archived) return rejected("Restore this project before adding sessions.");
          break;
      }
      if (metadata) {
        const message = this.save(metadata);
        if (message) return rejected(message);
        if (change.op === "create" || change.op === "update") {
          for (const role of ["coordinatorModel", "sessionModel"] as const) {
            const choice = change[role];
            if (choice === null) this.sql.exec("DELETE FROM project_models WHERE project_id=? AND role=?", metadata.id, role);
            else if (choice) this.sql.exec("INSERT OR REPLACE INTO project_models VALUES(?, ?, ?)", metadata.id, role, JSON.stringify(choice));
          }
        }
        if (symbol === null) this.sql.exec("DELETE FROM project_symbols WHERE project_id=?", metadata.id);
        else if (symbol !== undefined) this.sql.exec("INSERT OR REPLACE INTO project_symbols VALUES(?, ?)", metadata.id, symbol);
      }
      // Promotion changes only the role. Keep both sessions and their original membership order.
      if ("sessions" in change && change.op !== "promote" && change.sessions.length) this.move(id, change.sessions);
      if (change.op === "coordinate" || change.op === "promote") {
        const [ref] = change.sessions;
        this.sql.exec(`INSERT INTO project_coordinators VALUES(?, ?, ?)
          ON CONFLICT(project_id) DO UPDATE SET host_id=excluded.host_id, session_id=excluded.session_id`,
          id, ref.hostId, ref.sessionId);
      }
      this.advance();
      return { result: this.list() };
    });
  }

  private save(next: Metadata): string | undefined {
    const key = next.name.normalize("NFC").toLowerCase();
    if (this.sql.exec("SELECT 1 FROM projects WHERE name_key=? AND id<>?", key, next.id).toArray().length)
      return "A project with this name already exists.";
    const metadata = JSON.stringify(next);
    const bytes = this.sql.exec<{ n: number }>(
      "SELECT coalesce(sum(length(CAST(metadata AS BLOB))),0) AS n FROM projects WHERE id<>?", next.id).one().n;
    if (bytes + new TextEncoder().encode(metadata).length > MAX_METADATA_BYTES)
      return "Project storage is full. Shorten some project instructions and try again.";
    this.sql.exec(`INSERT INTO projects VALUES(?, ?, ?) ON CONFLICT(id) DO UPDATE SET
      name_key=excluded.name_key, metadata=excluded.metadata`, next.id, key, metadata);
  }

  private move(id: string | null, sessions: ProjectRef[]): void {
    const refs = JSON.stringify(sessions);
    if (id) this.sql.exec(`INSERT OR REPLACE INTO project_sessions
      SELECT json_extract(value,'$.hostId'), json_extract(value,'$.sessionId'), ? FROM json_each(?)
      WHERE NOT EXISTS (SELECT 1 FROM project_sessions WHERE host_id=json_extract(value,'$.hostId')
        AND session_id=json_extract(value,'$.sessionId') AND project_id=?)`, id, refs, id);
    else this.sql.exec(`DELETE FROM project_sessions WHERE (host_id, session_id) IN
      (SELECT json_extract(value,'$.hostId'), json_extract(value,'$.sessionId') FROM json_each(?))`, refs);
  }

  private fits(sessions: ProjectRef[]): boolean {
    const remaining = MAX_MEMBERS - this.size();
    if (remaining >= sessions.length) return true;
    // At capacity, existing assignments can still move between projects.
    const additions = this.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM json_each(?) AS refs
      WHERE NOT EXISTS (SELECT 1 FROM project_sessions
      WHERE host_id=json_extract(refs.value,'$.hostId') AND session_id=json_extract(refs.value,'$.sessionId'))`,
      JSON.stringify(sessions)).one().n;
    return additions <= remaining;
  }

  private size(): number {
    return this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM project_sessions").one().n;
  }

  /** Inside the branch commit transaction. Replacements transfer the active tip's
   * assignment. Forks keep both sessions. Never overwrite an explicit assignment. */
  branch(source: ProjectRef, child: ProjectRef, fork: boolean): number | undefined {
    const row = this.sql.exec<{ project_id: string; metadata: string }>(`SELECT project_id, metadata
      FROM project_sessions JOIN projects ON projects.id=project_id WHERE host_id=? AND session_id=?`,
      source.hostId, source.sessionId).toArray()[0];
    if (!row || (fork && ((JSON.parse(row.metadata) as Metadata).archived || this.size() >= MAX_MEMBERS))) return;
    const lead = !fork && this.coordinator(row.project_id);
    if (!fork) this.sql.exec("DELETE FROM project_sessions WHERE host_id=? AND session_id=?", source.hostId, source.sessionId);
    const added = this.sql.exec("INSERT OR IGNORE INTO project_sessions VALUES(?, ?, ?)", child.hostId, child.sessionId, row.project_id);
    if (lead && lead.host_id === source.hostId && lead.session_id === source.sessionId && added.rowsWritten)
      this.sql.exec("INSERT INTO project_coordinators VALUES(?, ?, ?)", row.project_id, child.hostId, child.sessionId);
    if (!fork || added.rowsWritten) return this.advance();
  }

  revokeHost(hostId: string): number | undefined {
    if (this.sql.exec("DELETE FROM project_sessions WHERE host_id=?", hostId).rowsWritten) return this.advance();
  }
}
