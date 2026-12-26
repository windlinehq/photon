import { Database } from "bun:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Address } from "./photon";

export interface Binding {
  address: Address;
  session: string;
  user: string;
  target: string;
  trusted?: boolean;
}

export interface Delivery extends Binding {
  run: string;
  attempts: number;
}

export class Store {
  private db: Database;
  static openExisting(dir: string, project: string, mode: "read" | "write"): Store | undefined {
    if (existsSync(join(dir, "photon.sqlite"))) return new Store(dir, project, mode);
  }

  constructor(dir: string, private project: string, mode: "create" | "read" | "write" = "create") {
    const path = join(dir, "photon.sqlite");
    this.db = new Database(path, { create: mode === "create", readonly: mode === "read" });
    this.db.exec("PRAGMA busy_timeout=5000");
    if (mode !== "create") return;
    chmodSync(path, 0o600);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cursors (project TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS handled (id TEXT PRIMARY KEY, session TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS handled_session ON handled(session);
      CREATE TABLE IF NOT EXISTS bindings (
        project TEXT, space TEXT, receiver TEXT, session TEXT, binding TEXT NOT NULL,
        PRIMARY KEY (project,space,receiver)
      );
      CREATE INDEX IF NOT EXISTS subscriptions ON bindings(project,session);
      CREATE TABLE IF NOT EXISTS deliveries (
        project TEXT, run TEXT, space TEXT, receiver TEXT, session TEXT, binding TEXT NOT NULL,
        attempts INTEGER DEFAULT 0, due INTEGER DEFAULT 0,
        PRIMARY KEY (project,run,space,receiver)
      );
      CREATE INDEX IF NOT EXISTS pending ON deliveries(project,due);
    `);
  }

  cursor() {
    return this.db.query<{seq: number}, [string]>("SELECT seq FROM cursors WHERE project=?").get(this.project)?.seq ?? 0;
  }

  advance(seq: number) {
    this.db.query("INSERT INTO cursors VALUES (?,?) ON CONFLICT(project) DO UPDATE SET seq=max(seq,excluded.seq)")
      .run(this.project, seq);
  }

  get(to: Address): Binding | undefined {
    const row = this.db.query("SELECT binding FROM bindings WHERE project=? AND space=? AND receiver=?")
      .get(this.project, to.space, to.receiver) as {binding: string} | null;
    return row ? JSON.parse(row.binding) : undefined;
  }

  list(session?: string): Binding[] {
    const rows = this.db.query("SELECT binding FROM bindings WHERE project=? AND (? IS NULL OR session=?)")
      .all(this.project, session ?? null, session ?? null) as {binding: string}[];
    return rows.map(row => JSON.parse(row.binding));
  }

  save(b: Binding) {
    this.db.query("INSERT OR REPLACE INTO bindings VALUES (?,?,?,?,?)")
      .run(this.project, b.address.space, b.address.receiver, b.session, JSON.stringify(b));
  }

  forget(session: string) {
    this.db.transaction(() => {
      this.db.query("DELETE FROM handled WHERE session=?").run(session);
      this.db.query("DELETE FROM bindings WHERE session=?").run(session);
      this.db.query("DELETE FROM deliveries WHERE session=?").run(session);
    })();
  }

  handled(id: string) {
    return !!this.db.query("SELECT 1 FROM handled WHERE id=?").get(id);
  }

  accept(id: string, b: Binding, run?: string) {
    this.db.transaction(() => {
      this.db.query("INSERT INTO handled VALUES (?,?)").run(id, b.session);
      if (run) this.enqueue(run, b);
    }).immediate();
  }

  enqueue(run: string, b: Binding) {
    this.db.query("INSERT OR IGNORE INTO deliveries(project,run,space,receiver,session,binding) VALUES (?,?,?,?,?,?)")
      .run(this.project, run, b.address.space, b.address.receiver, b.session, JSON.stringify(b));
  }

  pending(run?: string): Delivery[] {
    const rows = run ? this.db.query("SELECT run,binding,attempts FROM deliveries WHERE project=? AND run=?")
      .all(this.project, run) : this.db.query("SELECT run,binding,attempts FROM deliveries WHERE project=? AND due<=? ORDER BY due,rowid LIMIT 32")
      .all(this.project, Date.now());
    return (rows as {run: string; binding: string; attempts: number}[]).map(r => ({
      ...JSON.parse(r.binding), run: r.run, attempts: r.attempts,
    }));
  }

  defer(d: Delivery, failed: boolean) {
    const delay = failed ? Math.min(300000, 2000 * 2 ** d.attempts) : 2000;
    this.db.query("UPDATE deliveries SET attempts=attempts+?,due=? WHERE project=? AND run=? AND space=? AND receiver=?")
      .run(Number(failed), Date.now() + delay, this.project, d.run, d.address.space, d.address.receiver);
  }

  finish(d: Delivery) {
    this.db.query("DELETE FROM deliveries WHERE project=? AND run=? AND space=? AND receiver=?")
      .run(this.project, d.run, d.address.space, d.address.receiver);
  }

  close() { this.db.close(); }
}
