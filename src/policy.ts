import { join } from 'node:path';
import { agentDir, digest, integer, obj, readOptional, text, type Identity, type Scope } from './config.ts';
import { Store, conflict, uid, unpack } from './store.ts';
import type { SQLInputValue } from 'node:sqlite';

export const effects = ['delegate','auto_recommended','always_ask','defer'] as const;
export type Effect = typeof effects[number];
export type RuleStatus = 'active'|'candidate'|'disabled'|'expired'|'deleted';
export type RuleSource = 'explicit_user_instruction'|'user_confirmed'|'user_imported'|'agent_inferred'|'agent_operational';
export interface Evidence { messageId: string; userStatement: string; sessionId: string }
export interface Rule {
   id:string; scope:Scope; projectId:string|null; sessionId:string|null; category:string; content:string;
   effect:Effect; source:RuleSource; status:RuleStatus; version:number; priority:number; binding?:string;
   evidence?:Evidence; createdBy: {kind:'agent'|'user'; sessionId:string};
   createdAt:string; updatedAt:string; expiresAt:string|null; reason:string; mergedFrom?:string[];
   importOrigin?: {source?:string;status?:string};
}
export type UserEvidence = (messageId?: string) => Evidence | undefined;
interface Actor { user?: true; imported?: true; evidence?: UserEvidence }
export const DEFAULT_POLICY = `# Default user-question policy
Make ordinary reversible implementation, research, task scheduling, troubleshooting and testing decisions within the user's existing goals, constraints and budget. Obtain available facts first. Multiple reasonable implementation options are not a reason to ask.
Ask for genuinely missing business information, unresolved requirement conflicts, changes to stated goals or constraints, expanded scope or spending, unapproved irreversible or externally consequential operations, and anything the user reserved for personal approval. Automation does not authorize these actions. Do not infer durable permission from one answer. Continue work that does not depend on a pending decision.`;
const visible = `(scope='global' OR (project=? AND (scope='project' OR session=?)))`;
const scopeKey = (r:Rule) => r.scope === 'global' ? 'global' : r.scope === 'project' ? r.projectId! : `${r.projectId}:${r.sessionId}`;
const created = () => new Date().toISOString();
const sameBoundary = (a:Rule,b:Rule) => a.scope === b.scope && a.projectId === b.projectId && a.sessionId === b.sessionId && a.category === b.category && a.effect === b.effect && a.status === b.status && a.expiresAt === b.expiresAt && a.binding === b.binding && a.source === b.source;
const duplicate = (a:Rule,b:Rule) => sameBoundary(a,b) && a.content===b.content;
const agentOwned = (r:Rule,who:Identity) => (r.source==='agent_operational'||r.source==='agent_inferred') && r.createdBy.sessionId===who.sessionId;
const oneOf = <T extends string>(v:unknown, values: readonly T[], field:string):T => {
   if (!values.includes(v as T)) throw Error(`Invalid ${field}.`);
   return v as T;
};
export function basePaths(id:Identity) { return [join(agentDir(), 'ask-user-policy.md'), join(id.projectPath,'.pi','ask-user-policy.md')]; }
export function ruleSummary(r:Rule) {
   const { evidence, content, ...rest } = r;
   return { ...rest, content: content.slice(0, 180), ...(evidence ? { evidence: { messageId: evidence.messageId, sessionId: evidence.sessionId } } : {}) };
}
export interface Snapshot {
   revision: string; markdown: string[]; rules: Rule[];
   /** One exact allowlist per deliberately machine-readable Markdown layer; null fails closed. */
   baseAllow: string[][] | null;
}
function exactBaseLayers(layers:(string|undefined)[]):string[][]|null {
   const allow:string[][]=[];
   for (const raw of layers) {
      const value=raw?.trim();
      if(!value||value===DEFAULT_POLICY) continue;
      const [heading,...lines]=value.split(/\r?\n/u).map(l=>l.trim()).filter(Boolean);
      // Whole-file opt-in. Free text alongside recognized lines can still carry
      // restrictions, so it must not be ignored by the machine authorization check.
      if(heading!=='# Ask User X exact grants v1') return null;
      const entries=lines.map(l=>/^- Allow exact dynamic grant: ([a-f0-9]{64})$/u.exec(l)?.[1]);
      if(entries.some(x=>x===undefined)) return null;
      allow.push(entries as string[]);
   }
   return allow;
}
export class Policy {
   constructor(private readonly db:Store, readonly who:Identity) {}
   get(id:string):Rule {
      const row = this.db.get<{body:string}>(`SELECT body FROM rules WHERE id=? AND ${visible}`,id,this.who.projectId,this.who.sessionId);
      if (!row) throw Error('Rule not found in this scope.');
      const r = unpack<Rule>(row);
      return r;
   }
   history(id:string, offset=0) {
      this.get(id);
      return this.db.all<{version:number;action:string;at:number;body:string}>('SELECT version,action,at,body FROM rule_history WHERE id=? ORDER BY version DESC LIMIT 25 OFFSET ?',id,offset)
         .map(({body,...r}) => ({...r, rule: unpack<Rule>({body})}));
   }
   list(filters:Record<string,unknown> = {}) {
      this.expire();
      const fields = {scope:'scope',category:'category',source:'source',status:'state',effect:'effect'};
      const limit = filters.limit === undefined ? 25 : integer(filters.limit,1,100,'limit');
      const offset = filters.offset === undefined ? 0 : integer(filters.offset,0,1_000_000,'offset');
      const values: SQLInputValue[] = [this.who.projectId,this.who.sessionId];
      let where = visible;
      for (const key of Object.keys(fields) as (keyof typeof fields)[]) {
         if (filters[key] !== undefined) { where += ` AND ${fields[key]}=?`; values.push(text(filters[key],key,160)); }
      }
      return this.db.all<{body:string}>(`SELECT body FROM rules WHERE ${where} ORDER BY updated DESC,id LIMIT ? OFFSET ?`,...values,limit,offset).map(unpack<Rule>);
   }
   snapshot(expire = true):Snapshot {
      if(expire) this.expire();
      const [global, project] = basePaths(this.who).map(readOptional);
      const markdown = [global?.trim() ? global : DEFAULT_POLICY, ...(project?.trim() ? [project] : [])];
      const rules = this.db.all<{body:string}>(`SELECT body FROM rules WHERE ${visible} AND state='active' AND (expires IS NULL OR expires>?) ORDER BY id`,this.who.projectId,this.who.sessionId,Date.now()).map(unpack<Rule>);
      // Include all applicable restrictions and versions, including across categories. A
      // different session without session rules has the same revision for project dedup.
      const revision = digest([1,markdown,rules.map(({id,version}) => [id,version])]);
      return {revision,markdown,rules,baseAllow:exactBaseLayers([global,project])};
   }
   private expire() {
      const expired = () => this.db.all<{body:string}>(`SELECT body FROM rules WHERE ${visible} AND state IN ('active','candidate','disabled') AND expires<=?`,this.who.projectId,this.who.sessionId,Date.now());
      if (expired().length) this.db.tx(() => {
         for (const row of expired()) {
            const prior = unpack<Rule>(row);
            this.save({ ...prior, status:'expired', version:prior.version+1, updatedAt:created(), reason:'Validity period elapsed.' }, 'expire');
         }
      });
   }
   private verified(body:Record<string,unknown>, actor:Actor): Evidence | undefined {
      if (body.evidence === undefined) return actor.evidence?.();
      const supplied = obj(body.evidence);
      if (typeof supplied.messageId !== 'string') return;
      return actor.evidence?.(supplied.messageId);
   }
   private structured(evidence:Evidence|undefined, rule:Pick<Rule,'scope'|'effect'|'content'|'category'|'binding'|'expiresAt'>, target?:{id:string;version:number}) {
      const prefix = 'ASK_USER_POLICY ';
      if (!evidence?.userStatement.startsWith(prefix)) return false;
      try {
         const e = obj(JSON.parse(evidence.userStatement.slice(prefix.length)));
         return e.id===target?.id && e.version===target?.version && (e.scope ?? 'project') === rule.scope && e.effect === rule.effect && e.content === rule.content &&
            (e.category ?? '*') === rule.category && (e.binding ?? undefined) === rule.binding &&
            (e.expiresAt ?? null) === rule.expiresAt;
      } catch { return false; }
   }
   private consume(e:Evidence|undefined, rule:Rule) {
      if (!e) return;
      const used=this.db.get('SELECT rule FROM evidence_uses WHERE session=? AND message=?',e.sessionId,e.messageId);
      if(used) throw Error('This user instruction has already been persisted. A revoked grant cannot be restored by replay.');
      this.db.run('INSERT INTO evidence_uses VALUES (?,?,?)',e.sessionId,e.messageId,rule.id);
   }
   private save(rule:Rule, action:string) {
      const body = JSON.stringify(rule);
      const signature = digest([rule.scope,rule.projectId,rule.sessionId,rule.category,rule.effect,rule.content,rule.binding,rule.expiresAt,rule.source]);
      this.db.run(`INSERT INTO rules VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        scope=excluded.scope,project=excluded.project,session=excluded.session,state=excluded.state,category=excluded.category,effect=excluded.effect,source=excluded.source,expires=excluded.expires,version=excluded.version,signature=excluded.signature,body=excluded.body,updated=excluded.updated`,
        rule.id,rule.scope,rule.projectId,rule.sessionId,rule.status,rule.category,rule.effect,rule.source,rule.expiresAt ? Date.parse(rule.expiresAt) : null,rule.version,signature,body,Date.now());
      this.db.run('INSERT INTO rule_history VALUES (?,?,?,?,?)',rule.id,rule.version,action,Date.now(),body);
      this.db.run('INSERT INTO policy_revisions VALUES (?,1) ON CONFLICT(scope_key) DO UPDATE SET revision=revision+1',scopeKey(rule));
      this.db.audit(this.who,`policy.${action}`,rule.id,rule.version);
      return rule;
   }
   private fields(v:Record<string,unknown>) {
      const scope = oneOf(v.scope ?? 'project',['global','project','session'] as const,'scope');
      const category = v.category === undefined ? '*' : text(v.category,'category',120);
      const content = text(v.content,'rule content',4000);
      const effect = oneOf(v.effect,effects,'effect');
      const binding = v.binding == null ? undefined : text(v.binding,'decision binding',64);
      if (binding && !/^[\da-f]{64}$/.test(binding)) throw Error('Decision binding must be an exact SHA-256 binding shown by ask_user/pending_decision.');
      const priority = v.priority === undefined ? 100 : integer(v.priority,-10000,10000,'priority');
      const exp = v.expiresAt == null || v.expiresAt === '' ? null : Date.parse(text(v.expiresAt,'expiry',64));
      if (exp !== null && !Number.isFinite(exp)) throw Error('Invalid expiry date.');
      const expiresAt = exp === null ? null : new Date(exp).toISOString();
      return { scope, category,content,effect,binding,priority,expiresAt,projectId:scope==='global'?null:this.who.projectId,sessionId:scope==='session'?this.who.sessionId:null };
   }
   createInTx(input:Record<string,unknown>, actor:Actor = {}):Rule {
      const data = this.fields(input);
      const evidence = this.verified(input,actor);
      const verified = this.structured(evidence,data);
      if (!actor.user && data.scope === 'global' && !verified) throw Error('Only an explicitly verified global instruction or the user can create global rules.');
      // Operational notes can narrow behaviour but cannot grant permission.
      const operational = input.source === 'agent_operational' && (data.effect === 'defer' || data.effect === 'always_ask') && data.scope !== 'global';
      const source:RuleSource = actor.user ? (actor.imported ? 'user_imported' : 'user_confirmed') : verified ? 'explicit_user_instruction' : operational ? 'agent_operational' : 'agent_inferred';
      const status:RuleStatus = data.expiresAt && Date.parse(data.expiresAt) <= Date.now() ? 'expired' : (actor.user && !actor.imported) || verified || operational ? 'active' : 'candidate';
      const reason = input.reason === undefined ? (status === 'candidate' ? 'No verified structured user authorization; requires explicit user confirmation.' : 'Rule recorded.') : text(input.reason,'reason');
      const importOrigin = actor.imported ? {source:typeof input.originalSource==='string'?input.originalSource.slice(0,80):undefined,status:typeof input.originalStatus==='string'?input.originalStatus.slice(0,80):undefined} : undefined;
      const rule:Rule = { ...data,id:uid('rule'),status,source,evidence:verified||input.evidence!==undefined?evidence:undefined,importOrigin,version:1,reason,createdBy:{kind:actor.user?'user':'agent',sessionId:this.who.sessionId},createdAt:created(),updatedAt:created() };
      this.db.project(this.who);
      const prior = this.db.all<{body:string}>(`SELECT body FROM rules WHERE ${visible} AND state=? AND category=? AND effect=? AND source=?`,this.who.projectId,this.who.sessionId,status,data.category,data.effect,source).map(unpack<Rule>).find(r => duplicate(r,rule));
      if (prior) return prior;
      const saved=this.save(rule,'create');
      if (verified) this.consume(evidence,saved);
      return saved;
   }
   command(action:string, body:Record<string,unknown>, actor:Actor = {}): unknown {
      if (action === 'list') return this.list(body).map(r => body.summary === false ? r : ruleSummary(r));
      if (action === 'get') { this.expire(); return this.get(text(body.id,'rule ID',100)); }
      if (action === 'history') return this.history(text(body.id,'rule ID',100),body.offset === undefined ? 0 : integer(body.offset,0,1_000_000,'offset'));
      this.expire();
      try { return this.db.tx(() => this.mutate(action,body,actor)); }
      catch (e) { this.db.audit(this.who,'policy.rejected',typeof body.id==='string' ? body.id.slice(0,100) : null); throw e; }
   }
   private mutate(action:string,body:Record<string,unknown>,actor:Actor):unknown {
      if (action === 'create') {
         const rule = this.createInTx(obj(body.rule ?? body),actor);
         if(rule.status==='candidate'&&!actor.user) this.db.audit(this.who,'policy.authorization-unverified',rule.id,rule.version);
         return {rule,ruleId:rule.id,scope:rule.scope,status:rule.status,version:rule.version,needsConfirmation:rule.status==='candidate',
            ...(rule.status==='candidate'?{verification:'No matching verified user authorization; candidate rules are not applied.'}:{})};
      }
      if (action === 'import') {
         if (!actor.user || !Array.isArray(body.rules) || body.rules.length<1 || body.rules.length>100) throw Error('Import requires explicit user action and 1–100 rules.');
         return body.rules.map(v => this.createInTx(obj(v),{user:true,imported:true}));
      }
      if (action === 'confirm_batch') {
         if (!actor.user || !Array.isArray(body.rules) || body.rules.length < 1 || body.rules.length > 100) throw Error('Batch confirmation requires user action.');
         return body.rules.map(v => this.mutate('enable',obj(v),actor));
      }
      if (action === 'merge') {
         if (!Array.isArray(body.ruleIds) || body.ruleIds.length<2 || body.ruleIds.length>25 || new Set(body.ruleIds).size!==body.ruleIds.length) throw Error('Supply 2–25 unique rule IDs.');
         const versions = obj(body.versions);
         const [keep,...rest] = body.ruleIds.map(id => {
            const r=this.get(text(id,'rule ID',100));
            if (r.version !== versions[r.id]) throw conflict();
            return r;
         });
         const preserveConjunction=keep.effect==='always_ask'||keep.effect==='defer'||keep.status==='candidate';
         if (!rest.every(r => preserveConjunction ? sameBoundary(keep,r) : duplicate(keep,r)) || keep.status==='deleted' || keep.status==='expired') throw Error('Merge only equivalent rules with the same scope, effect, source, state, expiry and binding; active grants must retain identical text.');
         if (!actor.user && ![keep,...rest].every(r=>agentOwned(r,this.who))) throw Error('Only the user can merge other authors’ rules.');
         const reason = text(body.reason,'merge reason');
         const contents=[...new Set([keep,...rest].map(r=>r.content))];
         const content=contents.length===1 ? keep.content : text(contents.map((c,i)=>`Constraint ${i+1}: ${c}`).join('\n\n'),'merged content',4000);
         rest.forEach(r => this.save({...r,status:'disabled',updatedAt:created(),version:r.version+1,reason},'merge-disable'));
         return this.save({...keep,content,updatedAt:created(),version:keep.version+1,reason,mergedFrom:[...new Set([...(keep.mergedFrom??[]),...rest.map(r=>r.id)])]},'merge');
      }
      const prior = this.get(text(body.id,'rule ID',100));
      if (prior.version !== body.version) throw conflict();
      if (prior.status==='deleted') throw Error('Deleted rules cannot be modified; see history.');
      if (action === 'update') {
         const patch = obj(body.patch ?? body.rule);
         const data = this.fields({...prior,...patch});
         if (data.scope !== prior.scope) throw Error('Create a separate rule to change scope; the original is not overwritten.');
         const evidence = this.verified(patch,actor) ?? this.verified(body,actor);
         const semantic = ['content','category','effect','binding','expiresAt'].some(k => data[k as keyof typeof data] !== prior[k as keyof Rule]);
         const owned = agentOwned(prior,this.who);
         const verified = this.structured(evidence,data,prior);
         if (!actor.user && !verified && (!owned || (semantic && prior.status === 'active' && data.effect !== prior.effect))) throw Error('Change requires matching verified user instruction or user management.');
         if (!actor.user && !verified && prior.status==='active' && prior.source==='agent_operational' && semantic) throw Error('Create a replacement operational rule or ask the user to change this rule.');
         const status:RuleStatus = data.expiresAt && Date.parse(data.expiresAt)<=Date.now() ? 'expired' : (prior.status==='expired' ? 'disabled' : prior.status);
         const saved=this.save({...prior,...data,status,source:verified?'explicit_user_instruction':prior.source,evidence:verified?evidence:prior.evidence,reason:text(body.reason??patch.reason??'Rule updated.','reason'),updatedAt:created(),version:prior.version+1},'update');
         if(verified&&!actor.user) this.consume(evidence,saved);
         return saved;
      }
      const next = ({enable:'active',disable:'disabled',delete:'deleted'} as const)[action as 'enable'|'disable'|'delete'];
      if (!next) throw Error('Unsupported policy action.');
      if (next==='active' && prior.expiresAt && Date.parse(prior.expiresAt)<=Date.now()) throw Error('Rule is expired; explicitly revise the expiry before restoring.');
      const evidence = this.verified(body, actor);
      const userRevocation = evidence?.userStatement === `ASK_USER_REVOKE ${prior.id}` && ['delegate','auto_recommended'].includes(prior.effect);
      const agentRule = agentOwned(prior,this.who);
      if (!actor.user && !userRevocation && !agentRule) throw Error('User-authored rules require explicit user management or verified revocation of an authorization.');
      if (!actor.user && next==='active' && (prior.status==='candidate' || userRevocation || prior.source!=='agent_operational')) throw Error('Only the user can confirm this rule.');
      if (prior.status===next) return prior;
      const saved=this.save({...prior,status:next,source:prior.status==='candidate'&&next==='active'?'user_confirmed':prior.source,evidence:userRevocation?evidence:prior.evidence,reason:text(body.reason??action,'reason'),updatedAt:created(),version:prior.version+1},action);
      if(userRevocation&&!actor.user) this.consume(evidence,saved);
      return saved;
   }
}
export function automation(snapshot:Snapshot, binding:string, human:boolean, effect:'auto_recommended'|'delegate', alternateBinding?:string): Rule | undefined {
   if (human || !snapshot.baseAllow || snapshot.baseAllow.some(layer=>!layer.includes(binding)) || snapshot.rules.some(r => (r.effect==='always_ask'||r.effect==='defer') && (!r.binding || r.binding===binding || r.binding===alternateBinding))) return;
   return snapshot.rules.find(r => r.effect===effect && r.binding===binding && ['explicit_user_instruction','user_confirmed'].includes(r.source));
}
export function reviewText(s:Snapshot, category?:string) {
   const relevant = s.rules.filter(r => r.category==='*' || !category || r.category===category || r.effect==='always_ask' || r.effect==='defer');
   const entries: string[] = [];
   let omitted = 0, size = 0;
   for (const r of relevant) {
      const line = `- ${r.id}@${r.version} [${r.scope}/${r.effect}/${r.source}; ${r.category}] ${r.content}`;
      if (r.effect==='always_ask' || r.effect==='defer' || size+line.length<=16_000) { entries.push(line); size+=line.length; }
      else { omitted++; }
   }
   return [s.markdown.join('\n\n'),entries.length?`## Active dynamic rules\n${entries.join('\n')}`:'',omitted?`${omitted} additional nonrestrictive dynamic rules omitted; query ask_user_policy by category.`:''].filter(Boolean).join('\n\n');
}
