import type { SQLInputValue } from 'node:sqlite';
import { integer, obj, text, type Identity } from './config.ts';
import { binding, blocking, decision, logicalKey, signature, unassessed, validAnswer, type Answer, type Blocking, type Decision } from './decision.ts';
import { automation, Policy, type Snapshot } from './policy.ts';
import { conflict, Store, uid, unpack } from './store.ts';

export type State = 'pending'|'resolved'|'delivered'|'applied'|'dismissed';
export type Source = 'user'|'auto'|'timeout_auto'|'agent'|'user_delegated';
export interface Resolution { source:Source; answer:Answer|null; reason?:string; at:string; ruleId?:string; ruleVersion?:number }
export interface Pending extends Decision {
   id:string; projectId:string; projectPath:string; version:number; status:State; policyRevision:string;
   blocking:Blocking; deferredReason:string; evidence?:string; ruleIds?:string[];
   origin:{sessionId:string;toolCallId:string;goalId?:string;agentId?:string}; targetSessionId?:string; transferReason?:string; resolution?:Resolution;
   createdAt:string; updatedAt:string; decisionBinding:string; delegationBinding:string;
}
export interface Delivery { id:string; version:number; offered:number|null; decision:Pending }
export const deliveryTarget = (row:Pending) => row.targetSessionId ?? row.origin.sessionId;
const states:State[] = ['pending','resolved','delivered','applied','dismissed'];
const now = () => new Date().toISOString();
// Without a stable decisionKey, identical wording is not evidence that two
// different logical sessions are working on the same decision.
const storageKey = (d:Decision,sessionId:string) => d.decisionKey ? `shared:${logicalKey(d)}` : `local:${sessionId}:${logicalKey(d)}`;
const str = (v:unknown,label:string,max=2000) => v==null ? undefined : text(v,label,max);

export class PendingDecisions {
   constructor(private readonly db:Store, readonly who:Identity) {}
   get(id:string, all=false) {
      const row = all ? this.db.get<{body:string}>('SELECT body FROM pending WHERE id=?',id) : this.db.get<{body:string}>('SELECT body FROM pending WHERE id=? AND project=?',id,this.who.projectId);
      if(!row) throw Error('Decision not found in this project.');
      return unpack<Pending>(row);
   }
   list(filters:Record<string,unknown>={},all=false) {
      const where:string[]=[], vars:SQLInputValue[]=[];
      const filter=(sql:string,value:SQLInputValue)=>{where.push(sql);vars.push(value);};
      if(!all) filter('project=?',this.who.projectId);
      if(filters.status==='unapplied') where.push("state IN ('resolved','delivered')");
      else if(filters.status !== undefined && filters.status !== 'all') {
         if(!states.includes(filters.status as State)) throw Error('Invalid decision status.');
         filter('state=?',filters.status as string);
      }
      if(filters.sessionId!==undefined) filter('session=?',text(filters.sessionId,'session ID',150));
      if(filters.goalId!==undefined) filter("json_extract(body,'$.origin.goalId')=?",text(filters.goalId,'goal ID',150));
      if(filters.blocking!==undefined) filter("json_extract(body,'$.blocking.scope')=?",text(filters.blocking,'blocking scope',20));
      if(filters.search!==undefined && filters.search!=='') {
         filter("instr(lower(json_extract(body,'$.question') || ' ' || id || ' ' || json_extract(body,'$.projectPath')),lower(?))>0",text(filters.search,'search',300));
      }
      const limit = filters.limit===undefined ? 25 : integer(filters.limit,1,100,'limit');
      const offset = filters.offset===undefined ? 0 : integer(filters.offset,0,1_000_000,'offset');
      return this.db.all<{body:string}>(`SELECT body FROM pending ${where.length?`WHERE ${where.join(' AND ')}`:''} ORDER BY updated DESC,id LIMIT ? OFFSET ?`,...vars,limit,offset).map(unpack<Pending>);
   }
   history(offset:number) {
      return this.db.all<{id:string;version:number;action:string;source:string|null;at:number;body:string}>('SELECT id,version,action,source,at,body FROM decision_history WHERE project=? ORDER BY seq DESC LIMIT 25 OFFSET ?',this.who.projectId,offset)
         .map(({body,...r})=>({...r,decision:JSON.parse(body)}));
   }
   find(d:Decision,s:Snapshot) {
      const row=this.db.get<{body:string}>(`SELECT body FROM pending WHERE project=? AND logical_key=? AND signature=? AND policy=? AND state!='dismissed'
        ORDER BY (state='pending') DESC, updated DESC, id LIMIT 1`,this.who.projectId,storageKey(d,this.who.sessionId),signature(d),s.revision);
      return row&&unpack<Pending>(row);
   }
   private priorOpen(d:Decision) {
      const row=this.db.get<{body:string}>(`SELECT body FROM pending WHERE project=? AND session=? AND logical_key=? AND signature=? AND state='pending' ORDER BY updated DESC LIMIT 1`,this.who.projectId,this.who.sessionId,storageKey(d,this.who.sessionId),signature(d));
      return row ? unpack<Pending>(row) : undefined;
   }
   binding(id:string) {
      const row=this.db.get<{body:string}>(`SELECT body FROM pending WHERE project=? AND (json_extract(body,'$.decisionBinding')=? OR json_extract(body,'$.delegationBinding')=?) ORDER BY updated DESC LIMIT 1`,this.who.projectId,id,id);
      return row ? unpack<Pending>(row) : undefined;
   }
   priorDirect(d:Decision,s:Snapshot):Resolution|undefined {
      // Reuse only an exact decision with the same policy, and only within the originating logical session.
      const row=this.db.get<{body:string}>(`SELECT body FROM decision_history WHERE project=? AND id=? AND action='direct' ORDER BY seq DESC LIMIT 1`,this.who.projectId,this.directId(d,s));
      return row ? unpack<{resolution:Resolution}>(row).resolution : undefined;
   }
   private directId(d:Decision,s:Snapshot) { return `direct:${this.who.sessionId}:${s.revision}:${signature(d)}`; }
   recordDirect(d:Decision,s:Snapshot,resolution:Resolution,verify?:()=>boolean) {
      return this.db.tx(()=>{
         if(verify && !verify()) return undefined;
         this.db.project(this.who);
         this.db.run('INSERT INTO decision_history(id,project,version,action,source,at,body) VALUES (?,?,?,?,?,?,?)',this.directId(d,s),this.who.projectId,1,'direct',resolution.source,Date.now(),JSON.stringify({question:d.question,resolution}));
         this.db.audit(this.who,'ask.answered',null,undefined,resolution.source);
         const open=this.priorOpen(d);
         const resolved=open ? this.resolveInTx(open,resolution,s.revision) : undefined;
         return {resolved};
      });
   }
   private store(row:Pending,action:string,source?:Source) {
      this.db.run(`INSERT INTO pending VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
      signature=excluded.signature,logical_key=excluded.logical_key,policy=excluded.policy,state=excluded.state,version=excluded.version,body=excluded.body,updated=excluded.updated`,row.id,row.projectId,row.origin.sessionId,storageKey(row,row.origin.sessionId),signature(row),row.policyRevision,row.status,row.version,JSON.stringify(row),Date.now());
      this.db.run('INSERT INTO decision_history(id,project,version,action,source,at,body) VALUES (?,?,?,?,?,?,?)',row.id,row.projectId,row.version,action,source??null,Date.now(),JSON.stringify(row));
      this.db.audit({...this.who,projectId:row.projectId},`pending.${action}`,row.id,row.version);
      return row;
   }
   create(d:Decision,s:Snapshot,reason:string,toolCallId:string,additional:Record<string,unknown>={}) {
      return this.db.tx(()=>{
         const prior=this.find(d,s);
         if(prior?.status==='pending') { this.db.audit(this.who,'pending.deduplicated',prior.id,prior.version); return prior; }
         this.db.project(this.who);
         const stamp=now();
         const stale=this.priorOpen(d);
         if(stale) return this.store({...stale,...d,version:stale.version+1,policyRevision:s.revision,updatedAt:stamp,deferredReason:reason,
            decisionBinding:binding(d,'auto_recommended'),delegationBinding:binding(d,'delegate'),blocking:additional.blocking===undefined?stale.blocking:blocking(additional.blocking),evidence:str(additional.evidence,'evidence',16000)??stale.evidence},'reviewed');
         const row:Pending = {...d,id:uid('decision'),status:'pending',version:1,policyRevision:s.revision,decisionBinding:binding(d,'auto_recommended'),delegationBinding:binding(d,'delegate'),
            projectPath:this.who.projectPath,projectId:this.who.projectId,blocking:additional.blocking===undefined?unassessed:blocking(additional.blocking),
            origin:{sessionId:this.who.sessionId,toolCallId,goalId:str(additional.goalId,'goal ID',150)},
            deferredReason:reason,createdAt:stamp,updatedAt:stamp,evidence:str(additional.evidence,'evidence',16000)};
         return this.store(row,'created');
      });
   }
   private current(id:string,version:unknown,all=false) {
      const row=this.get(id,all);
      if(row.version!==version) throw conflict();
      return row;
   }
   update(id:string,version:unknown,patch:Record<string,unknown>,s:Snapshot) {
      return this.db.tx(()=>{
         const r=this.current(id,version);
         if(r.status!=='pending') throw Error('Only unresolved decisions can be updated; ask the user to revise an already decided item.');
         const d=decision({...r,...patch,decisionKey:r.decisionKey,requiresHumanDecision:r.requiresHumanDecision||patch.requiresHumanDecision===true});
         const evidence=patch.evidence===undefined?r.evidence:str(patch.evidence,'evidence',16000);
         const ruleIds=patch.ruleIds===undefined?r.ruleIds: Array.isArray(patch.ruleIds) && patch.ruleIds.length<=25 ? patch.ruleIds.map(x=>text(x,'rule ID',100)) : (()=>{throw Error('Invalid rule reference list.');})();
         // A related worker may add evidence/task impact, but cannot change the origin's actual question.
         if(r.origin.sessionId!==this.who.sessionId && (signature(d)!==signature(r)||binding(d,'auto_recommended')!==r.decisionBinding)) throw Error('Only the originating session can revise the question or recommendation.');
         const row:Pending={...r,...d,version:r.version+1,updatedAt:now(),decisionBinding:binding(d,'auto_recommended'),delegationBinding:binding(d,'delegate'),
            policyRevision:s.revision,evidence,ruleIds,blocking:patch.blocking===undefined?r.blocking:blocking(patch.blocking)};
         return this.store(row,'updated');
      });
   }
   private resolveInTx(r:Pending,resolution:Resolution,policy:string) {
      const row=this.store({...r,resolution,policyRevision:policy,status:'resolved',version:r.version+1,updatedAt:now()},'resolved',resolution.source);
      this.db.run('INSERT INTO deliveries(id,version,project,session) VALUES (?,?,?,?)',row.id,row.version,row.projectId,deliveryTarget(row));
      return row;
   }
   agentResolve(id:string,version:unknown,raw:Record<string,unknown>,snapshot:()=>Snapshot) {
      return this.db.tx(()=>{
         const s=snapshot();
         const r=this.current(id,version);
         if(r.status!=='pending'||r.origin.sessionId!==this.who.sessionId) throw Error('Cannot autonomously resolve a nonpending decision or another session’s decision.');
         const exactRule=automation(s,r.delegationBinding,r.requiresHumanDecision,'delegate',r.decisionBinding);
         if(!exactRule||raw.ruleId!==exactRule.id||raw.ruleVersion!==exactRule.version) throw Error('Autonomous resolution requires a current verified delegate rule bound to this exact decision.');
         const answer=validAnswer(r,raw.answer);
         return this.resolveInTx(r,{source:'agent',answer,reason:text(raw.reason,'resolution reason'),at:now(),ruleId:exactRule.id,ruleVersion:exactRule.version},s.revision);
      });
   }
   dismiss(id:string,version:unknown,reason:string) {
      return this.db.tx(()=>{
         const r=this.current(id,version);
         if(r.origin.sessionId!==this.who.sessionId||r.status!=='pending') throw Error('Only the origin can dismiss its unresolved decision.');
         if(r.blocking.scope!=='none'||r.requiresHumanDecision) throw Error('A potentially blocking or human-required item must be closed by the user. Update impact only when supported by evidence.');
         return this.store({...r,status:'dismissed',deferredReason:reason,version:r.version+1,updatedAt:now()},'dismissed','agent');
      });
   }
   userSubmit(drafts:Record<string,unknown>[]) {
      if(!drafts.length||drafts.length>100) throw Error('Submit 1–100 explicitly confirmed decisions.');
      return this.db.tx(()=>drafts.map(d=>{
         const r=this.current(text(d.id,'decision ID',100),d.version,true);
         if(d.projectId!==r.projectId) throw Error('Decision project changed.');
         if(d.source==='dismissed'||d.action==='dismiss') {
            if(r.status!=='pending') throw Error('Only unresolved decisions can be dismissed.');
            return this.store({...r,status:'dismissed',deferredReason:text(d.reason,'dismissal reason'),version:r.version+1,updatedAt:now()},'dismissed','user');
         }
         if(d.action==='transfer') {
            if(r.projectId!==this.who.projectId || !r.resolution || !['resolved','delivered'].includes(r.status)) throw Error('Only an unapplied decision from the current project can be transferred.');
            if(deliveryTarget(r)===this.who.sessionId) throw Error('This session is already the delivery target.');
            const reason=text(d.reason,'transfer reason');
            const row=this.store({...r,targetSessionId:this.who.sessionId,transferReason:reason,status:'resolved',version:r.version+1,updatedAt:now()},'transferred','user');
            this.db.run('INSERT INTO deliveries(id,version,project,session,summary) VALUES (?,?,?,?,?)',row.id,row.version,row.projectId,deliveryTarget(row),reason);
            return row;
         }
         if(d.action==='reopen') {
            if(r.status==='pending') throw Error('Decision is already open.');
            return this.store({...r,status:'pending',resolution:undefined,version:r.version+1,updatedAt:now(),deferredReason:text(d.reason,'reopen reason')},'reopened','user');
         }
         if(r.status==='dismissed') throw Error('Reopen a dismissed decision before submitting an answer.');
         const target:Identity={projectId:r.projectId,projectPath:r.projectPath,sessionId:r.origin.sessionId};
         const policy = new Policy(this.db,target);
         if(d.rule !== undefined) {
            const proposed = obj(d.rule);
            policy.createInTx(proposed,{user:true});
         }
         // Resolved historical answers must not inherit revisions without fresh review.
         // A user explicitly decided this exact pending version under the revision recorded on it.
         const source:Source=d.source==='user_delegated'?'user_delegated':'user';
         return this.resolveInTx(r,{source,answer:source==='user'?validAnswer(r,d.answer):null,at:now(),reason:str(d.reason,'reason')},r.policyRevision);
      }));
   }
   deliveries(limit=25):Delivery[] {
      return this.db.all<{id:string;version:number;offered:number|null;body:string}>(`SELECT d.id,d.version,d.offered,p.body FROM deliveries d
         JOIN pending p ON p.id=d.id AND p.version=d.version WHERE d.project=? AND d.session=? AND d.ack IS NULL
         AND p.state IN ('resolved','delivered') ORDER BY d.offered IS NOT NULL, d.offered, p.updated LIMIT ?`,this.who.projectId,this.who.sessionId,limit)
         .map(({body,...d})=>({...d,decision:unpack<Pending>({body})}));
   }
   markDelivered(id:string,version:number) {
      return this.db.tx(()=>{
         const row=this.current(id,version);
         if(deliveryTarget(row)!==this.who.sessionId||!['resolved','delivered'].includes(row.status)) return false;
         const result=this.db.run('UPDATE deliveries SET offered=COALESCE(offered,?) WHERE id=? AND version=? AND session=? AND ack IS NULL',Date.now(),id,version,this.who.sessionId);
         if(!result.changes) return false;
         if(row.status==='resolved') this.store({...row,status:'delivered',updatedAt:now()},'delivered');
         return row.status==='resolved';
      });
   }
   acknowledge(id:string,version:number,summary:string) {
      return this.db.tx(()=>{
         const row=this.current(id,version);
         if(deliveryTarget(row)!==this.who.sessionId) throw Error('Only the targeted logical session may acknowledge this decision.');
         if(row.status==='applied') return row;
         if(row.status!=='delivered') throw Error('Decision has not yet been delivered. Retrieve it first.');
         const result=this.db.run('UPDATE deliveries SET ack=?,summary=? WHERE id=? AND version=? AND session=? AND offered IS NOT NULL AND ack IS NULL',Date.now(),summary,id,version,this.who.sessionId);
         if(!result.changes) throw Error('No matching delivery.');
         return this.store({...row,status:'applied',updatedAt:now()},'applied');
      });
   }
}
export function pendingSummary(r:Pending) {
   return {id:r.id,projectId:r.projectId,status:r.status,version:r.version,question:r.question.slice(0,300),decisionKey:r.decisionKey,
      decisionCategory:r.decisionCategory,blocking:r.blocking.scope,origin:r.origin,targetSessionId:deliveryTarget(r),updatedAt:r.updatedAt,resolutionSource:r.resolution?.source};
}
