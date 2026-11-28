import { chmodSync, mkdirSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { agentDir } from './config.ts';

const migrations = [ `
CREATE TABLE projects (id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE);
CREATE TABLE rules (
 id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('global','project','session')),
 project TEXT REFERENCES projects(id), session TEXT, state TEXT NOT NULL,
 category TEXT NOT NULL, effect TEXT NOT NULL, source TEXT NOT NULL, expires INTEGER,
 version INTEGER NOT NULL, signature TEXT NOT NULL, body TEXT NOT NULL, updated INTEGER NOT NULL,
 CHECK ((scope='global' AND project IS NULL AND session IS NULL) OR (scope='project' AND project IS NOT NULL AND session IS NULL) OR (scope='session' AND project IS NOT NULL AND session IS NOT NULL))
);
CREATE INDEX rule_visibility ON rules(project,session,state,category);
CREATE INDEX rule_signature ON rules(signature);
CREATE TABLE rule_history (id TEXT NOT NULL REFERENCES rules(id), version INTEGER NOT NULL, action TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(id,version));
CREATE TABLE policy_revisions (scope_key TEXT PRIMARY KEY, revision INTEGER NOT NULL);
CREATE TABLE pending (
 id TEXT PRIMARY KEY, project TEXT NOT NULL REFERENCES projects(id), session TEXT NOT NULL,
 logical_key TEXT NOT NULL, signature TEXT NOT NULL, policy TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('pending','resolved','delivered','applied','dismissed')),
 version INTEGER NOT NULL, body TEXT NOT NULL, updated INTEGER NOT NULL
);
CREATE UNIQUE INDEX pending_identity ON pending(project,logical_key,signature,policy) WHERE state='pending';
CREATE INDEX pending_by_project ON pending(project,state,updated);
CREATE INDEX pending_lookup ON pending(project,logical_key,signature,policy,updated);
CREATE TABLE decision_history (seq INTEGER PRIMARY KEY, id TEXT NOT NULL, project TEXT NOT NULL REFERENCES projects(id), version INTEGER NOT NULL, action TEXT NOT NULL, source TEXT, at INTEGER NOT NULL, body TEXT NOT NULL);
CREATE INDEX history_project ON decision_history(project,seq);
CREATE TABLE deliveries (
 id TEXT NOT NULL REFERENCES pending(id), version INTEGER NOT NULL, project TEXT NOT NULL REFERENCES projects(id), session TEXT NOT NULL,
 offered INTEGER, ack INTEGER, summary TEXT, PRIMARY KEY(id,version)
);
CREATE INDEX delivery_target ON deliveries(project,session,ack,offered);
CREATE TABLE audit (seq INTEGER PRIMARY KEY, project TEXT, session TEXT, at INTEGER NOT NULL, event TEXT NOT NULL, ref TEXT, version INTEGER, reason TEXT);
`, `
CREATE TABLE evidence_uses (session TEXT NOT NULL, message TEXT NOT NULL, rule TEXT NOT NULL REFERENCES rules(id), PRIMARY KEY(session,message));
CREATE INDEX history_direct ON decision_history(project,id,seq);
` ];
export const uid = (prefix: string) => `${prefix}_${randomUUID()}`;
export const databasePath = () => join(agentDir(), 'ask-user-x', 'decisions.sqlite3');
export class Store {
   private db: DatabaseSync;
   constructor(readonly path = databasePath()) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const fd = openSync(path, 'a', 0o600);
      closeSync(fd); chmodSync(path, 0o600);
      this.db = new DatabaseSync(path);
      try {
         this.db.exec('PRAGMA busy_timeout=4000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
         this.tx(() => {
            this.db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)');
            const applied = this.all<{version:number}>('SELECT version FROM schema_migrations ORDER BY version');
            if (applied.some((v, i) => v.version !== i + 1) || applied.length > migrations.length) throw Error('Unsupported database migration version.');
            for (let i = applied.length; i < migrations.length; i++) {
               this.db.exec(migrations[i]);
               this.run('INSERT INTO schema_migrations VALUES (?,?)', i + 1, Date.now());
               this.audit(null, 'database.migrated', null, i + 1);
            }
         });
      } catch (e) { this.db.close(); throw e; }
   }
   close() { this.db.close(); }
   tx<T>(fn: () => T): T {
      this.db.exec('BEGIN IMMEDIATE');
      try { const value = fn(); this.db.exec('COMMIT'); return value; }
      catch (e) { this.db.exec('ROLLBACK'); throw e; }
   }
   all<T>(sql: string, ...args: SQLInputValue[]): T[] { return this.db.prepare(sql).all(...args) as T[]; }
   get<T>(sql: string, ...args: SQLInputValue[]): T | undefined { return this.db.prepare(sql).get(...args) as T | undefined; }
   run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args); }
   audit(who: {projectId:string;sessionId:string} | null, event: string, ref?: string | null, version?: number, reason?: string) {
      this.run('INSERT INTO audit(project,session,at,event,ref,version,reason) VALUES (?,?,?,?,?,?,?)', who?.projectId ?? null, who?.sessionId ?? null, Date.now(), event, ref ?? null, version ?? null, reason ?? null);
   }
   project(id: {projectId:string;projectPath:string}) {
      this.run('INSERT INTO projects(id,path) VALUES (?,?) ON CONFLICT(id) DO NOTHING', id.projectId, id.projectPath);
   }
   backup() {
      const folder = join(dirname(this.path),'backups');
      mkdirSync(folder, { recursive:true, mode:0o700 });
      const dest = join(folder, `${new Date().toISOString().replace(/[:.]/g,'-')}-${randomUUID()}.sqlite3`);
      closeSync(openSync(dest,'wx',0o600));
      try { this.run('VACUUM INTO ?', dest); }
      catch (e) { unlinkSync(dest); throw e; }
      return dest;
   }
}
export function unpack<T>(row: {body: string}): T { return JSON.parse(row.body) as T; }
export function conflict() { return Error('Version conflict: reload the current record and retry.'); }
