import { randomUUID, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

export const modes = ['manual', 'timeout_auto', 'auto'] as const;
export type Mode = typeof modes[number];
export type Scope = 'global' | 'project' | 'session';
export interface Identity { projectId: string; projectPath: string; sessionId: string }
export interface Settings {
   mode: Mode; timeoutMs: number; reviewValiditySeconds: number; maxReviewRetries: number;
   showStatus: boolean; showCountdown: boolean; pauseTimeoutOnTextInput: boolean;
}
export type ConfigPatch = Partial<Settings>;
export const defaults: Settings = {
   mode: 'timeout_auto', timeoutMs: 120_000, reviewValiditySeconds: 300, maxReviewRetries: 2,
   showStatus: true, showCountdown: true, pauseTimeoutOnTextInput: true,
};
export const agentDir = () => resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'));
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export function projectIdentity(cwd: string, sessionId: string): Identity {
   const here = realpathSync(cwd);
   let git: string | undefined;
   try { git = realpathSync(execFileSync('git', ['-C', here, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore','pipe','ignore'], timeout: 1500 }).trim()); } catch { /* non-Git project */ }
   // Explicit nearest .pi settings/policy root, bounded by the current Git worktree.
   let cur = here, piRoot: string | undefined;
   while (true) {
      if (existsSync(join(cur, '.pi', 'ask-user-settings.json')) || existsSync(join(cur, '.pi', 'ask-user-policy.md'))) break;
      if (!piRoot && existsSync(join(cur,'.pi','settings.json'))) piRoot=cur;
      if (cur === git || cur === dirname(cur) || cur === homedir()) { cur = git ?? piRoot ?? here; break; }
      cur = dirname(cur);
   }
   return { projectPath: cur, projectId: `project_${digest(cur)}`, sessionId };
}
export const settingsPath = (root: string, scope: Exclude<Scope, 'session'>) => scope === 'global'
   ? join(agentDir(), 'ask-user-settings.json') : join(root, '.pi', 'ask-user-settings.json');
export function readOptional(path: string): string | undefined {
   try { return readFileSync(path, 'utf8'); }
   catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
}
export function obj(value: unknown): Record<string, unknown> {
   if (value === null || typeof value !== 'object' || Array.isArray(value)) throw Error('Expected an object.');
   return value as Record<string, unknown>;
}
export function text(value: unknown, label: string, max = 2000): string {
   if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x08\x0B-\x1F\x7F-\x9F]/u.test(value)) throw Error(`Invalid ${label} (nonempty text, up to ${max} characters).`);
   return value.trim();
}
export function integer(value: unknown, min: number, max: number, label: string): number {
   if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw Error(`Invalid ${label} (${min}–${max}, integer).`);
   return value;
}
function validate(value: unknown): ConfigPatch {
   const o = obj(value);
   const nested = (key: string) => o[key] === undefined ? {} : obj(o[key]);
   const review = nested('policyReview'), ui = nested('ui'), auto = nested('autoSelection');
   const result: ConfigPatch = {};
   if (o.mode !== undefined) {
      if (!modes.includes(o.mode as Mode)) throw Error('Invalid mode.');
      result.mode = o.mode as Mode;
   }
   const timeout = o.timeoutMs;
   const validity = o.reviewValiditySeconds === undefined ? review.reviewValiditySeconds : o.reviewValiditySeconds;
   const retries = o.maxReviewRetries === undefined ? review.maxReviewRetries : o.maxReviewRetries;
   if (timeout !== undefined) result.timeoutMs = integer(timeout, 100, 86_400_000, 'timeoutMs');
   if (validity !== undefined) result.reviewValiditySeconds = integer(validity, 1, 3600, 'reviewValiditySeconds');
   if (retries !== undefined) result.maxReviewRetries = integer(retries, 0, 10, 'maxReviewRetries');
   for (const [key, source] of [['showStatus', ui], ['showCountdown', ui], ['pauseTimeoutOnTextInput', auto]] as const) {
      const v = o[key] === undefined ? source[key] : o[key];
      if (v !== undefined) {
         if (typeof v !== 'boolean') throw Error(`Invalid ${key} (boolean).`);
         result[key] = v;
      }
   }
   return result;
}
export function loadSettings(id: Identity, session?: ConfigPatch): { settings: Settings; error?: string } {
   try {
      const settings = { ...defaults };
      for (const scope of ['global','project'] as const) {
         const path = settingsPath(id.projectPath, scope);
         try {
            const raw = readOptional(path);
            if (raw !== undefined) Object.assign(settings, validate(JSON.parse(raw)));
         } catch (e) { throw Error(`${path}: ${message(e)}`); }
      }
      return { settings: { ...settings, ...validate(session ?? {}) } };
   } catch (e) { return { settings: { ...defaults, mode: 'manual' }, error: message(e) }; }
}
export function saveSettings(id: Identity, scope: Exclude<Scope, 'session'>, patch: ConfigPatch): void {
   const path = settingsPath(id.projectPath, scope);
   mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
   // Serialize read/update/rename across Pi processes; never overwrite a concurrent edit silently.
   const lock = `${path}.lock`;
   const fd = openSync(lock, 'wx', 0o600);
   const tmp = `${path}.${randomUUID()}.tmp`;
   try {
      const raw = readOptional(path);
      const original = raw === undefined ? {} : obj(JSON.parse(raw));
      validate(original);
      const target = { ...original, ...validate(patch) };
      writeFileSync(tmp, JSON.stringify(target, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      renameSync(tmp, path);
      const dirFd = openSync(dirname(path), 'r');
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
   } finally {
      if (existsSync(tmp)) unlinkSync(tmp);
      closeSync(fd);
      unlinkSync(lock);
   }
}
export function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
