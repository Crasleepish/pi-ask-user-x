import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import registerAsk from './index.ts';
import { makeAsk, deferredInstructions } from './src/ask.ts';
import { registerAskUserCommands, type CommandServices } from './src/commands.ts';
import { loadSettings, projectIdentity, saveSettings, message, type ConfigPatch, type Identity } from './src/config.ts';
import { deliveryTarget, PendingDecisions } from './src/pending.ts';
import { Policy, basePaths, type UserEvidence } from './src/policy.ts';
import { Reviews, reviewInstructions } from './src/review.ts';
import type { Decision } from './src/decision.ts';
import { Store } from './src/store.ts';
import { registerTools } from './src/tools.ts';
import { registerGoalAdapter } from './src/goal.ts';

const notificationType = 'ask-user-x-decisions';
const asRecord = (x:unknown) => x && typeof x==='object' ? x as Record<string, unknown> : undefined;
const messageText = (content:unknown):string|undefined => typeof content==='string'?content:Array.isArray(content)&&content.every(p=>p?.type==='text')?content.map(p=>p.text).join('\n'):undefined;
const maxTransient = 512;

export default function(pi:ExtensionAPI) {
   const reviews=new Reviews();
   let store:Store|undefined, current:Identity|undefined;
   let sessionOverride:ConfigPatch={};
   let humanInput:{session:string;text:string;priorUserId?:string}|undefined;
   let monitor:FSWatcher|undefined, refresh:ReturnType<typeof setTimeout>|undefined;
   let scopeKey:string|undefined;
   const unshownDeferred=new Set<string>();
   let seenDeferred=new Set<string>();
   const deliveredThisRun=new Set<string>();
   let offered:ReturnType<PendingDecisions['deliveries']>=[];
   let notified = new Set<string>();
   const key = (d:{id:string;version:number}) => `${d.id}@${d.version}`;
   const db=()=>store??=new Store();
   function who(ctx:ExtensionContext) {
      const sessionId=ctx.sessionManager.getSessionId(), k=`${ctx.cwd}:${sessionId}`;
      if(!current||scopeKey!==k){ current=projectIdentity(ctx.cwd,sessionId); scopeKey=k; }
      return current;
   }
   const config=(ctx:ExtensionContext)=>loadSettings(who(ctx),sessionOverride);
   const pending=(ctx:ExtensionContext)=>new PendingDecisions(db(),who(ctx));
   const policy=(ctx:ExtensionContext)=>new Policy(db(),who(ctx));
   const bindingDecision=(ctx:ExtensionContext, id:string) => {
      const d:Decision|undefined=reviews.binding(who(ctx),id)??pending(ctx).binding(id);
      if(!d) return;
      const {question,context,options,recommendation,questions,requiresHumanDecision,decisionKey,decisionCategory}=d;
      return {question,context,options,recommendation,questions,requiresHumanDecision,decisionKey,decisionCategory};
   };
   const emit=(name:string,payload:Record<string,unknown>)=>{try { pi.events.emit(`ask-user-x:${name}`,payload); } catch { /* observation must not change a committed operation */ }};
   const count=(ctx:ExtensionContext)=>db().get<{n:number}>("SELECT COUNT(*) AS n FROM pending WHERE project=? AND state='pending'",who(ctx).projectId)?.n??0;
   const status=(ctx:ExtensionContext)=>{
      try {const {settings}=config(ctx); ctx.ui.setStatus('ask-user-x',settings.showStatus?`Ask: ${settings.mode} · ${settings.timeoutMs/1000}s · Pending: ${count(ctx)}`:undefined); }
      catch { ctx.ui.setStatus('ask-user-x','Ask: storage unavailable'); }
   };
   const notify=(ctx:ExtensionContext)=>{
      if(!ctx.hasUI) return;
      try {
         const waiting=pending(ctx).deliveries().filter(d=>!notified.has(key(d)));
         if(waiting.length) {
            waiting.forEach(d=>markBounded(notified,key(d)));
            ctx.ui.notify(`${waiting.length} saved Ask User decision(s) target this session. They will be offered on the next model request. Use /ask-user deliver to resume explicitly.`,'info');
         }
      } catch { /* explicit command reports storage errors */ }
   };
   const evidence=(ctx:ExtensionContext):UserEvidence=>(id)=>{
      const h=humanInput;
      if(!h||h.session!==who(ctx).sessionId||h.text.length>16_000) return;
      const branch=ctx.sessionManager.getBranch();
      const latest=branch.findLast(e=>e.type==='message' && e.message.role==='user');
      if(latest?.type!=='message'||latest.message.role!=='user'||(id!==undefined&&latest.id!==id)||latest.id===h.priorUserId||messageText(latest.message.content)!==h.text) return;
      return {messageId:latest.id,userStatement:h.text,sessionId:h.session};
   };
   const markBounded=(set:Set<string>,entry:string)=>{ set.add(entry); if(set.size>maxTransient) set.delete(set.values().next().value!); };
   const stopMonitoring=()=>{
      monitor?.close(); monitor=undefined;
      if(refresh!==undefined) clearTimeout(refresh);
      refresh=undefined;
   };
   const monitorDeliveries=(ctx:ExtensionContext)=>{
      stopMonitoring();
      if(!ctx.hasUI||!store) return;
      try {
         const file=basename(store.path);
         monitor=watch(dirname(store.path),{persistent:false},(_event,name)=>{
            if(name && name!==file && name!==`${file}-wal`) return;
            if(refresh!==undefined) return;
            refresh=setTimeout(()=>{
               refresh=undefined;
               if(!store||!ctx.isIdle()) return;
               status(ctx); notify(ctx);
            },150);
            refresh.unref();
         });
         monitor.on('error',stopMonitoring);
      } catch { /* next request/resume delivery remains usable without a filesystem watcher */ }
   };
   const goal=registerGoalAdapter(pi,db,who);
   registerAsk(pi,{execute:makeAsk({identity:who,store:db,config,reviews,changed:status,deferredNotice:id=>markBounded(unshownDeferred,id),emit})});
   registerTools(pi,{policy,pending,evidence,changed:status,emit});
   const commands:CommandServices={
      status(ctx){const {settings,error}=config(ctx); return {settings,error,pending:count(ctx),project:who(ctx).projectPath,sessionOverride};},
      set(ctx,scope,patch){
         if(scope==='session') sessionOverride={...sessionOverride,...patch};
         else saveSettings(who(ctx),scope,patch);
         db().audit(who(ctx),'configuration.changed',null,undefined,scope); reviews.clear(); status(ctx);
      },
      reload(ctx){ const {error}=config(ctx); if(error) throw Error(error); reviews.clear(); status(ctx); },
      base(ctx){const id=who(ctx);return {files:basePaths(id),markdown:policy(ctx).snapshot().markdown};},
      pending(ctx,all,filters){
         const active=who(ctx);
         return pending(ctx).list(filters,all).map(r=>({...r,category:r.decisionCategory,targetSessionId:deliveryTarget(r),
            canTransfer:r.projectId===active.projectId&&deliveryTarget(r)!==active.sessionId&&['resolved','delivered'].includes(r.status)}));
      },
      history(ctx,offset){return pending(ctx).history(offset);},
      rules(ctx,filters){return policy(ctx).list(filters).map(r=>({...r,...(r.binding ? {bindingDecision:bindingDecision(ctx,r.binding)} : {})}));},
      binding:bindingDecision,
      ruleHistory(ctx,id){return policy(ctx).history(id);},
      saveRule(ctx,action,body){
         if(action==='merge'&&Array.isArray(body.rules)) {
            const entries=body.rules as {id:string;version:number}[];
            body={...body,ruleIds:entries.map(r=>r.id),versions:Object.fromEntries(entries.map(r=>[r.id,r.version]))};
         }
         const result=policy(ctx).command(action==='confirm'?'confirm_batch':action==='reject'?'delete':action,body,{user:true});
         emit('policy-changed',{action,id:body.id}); return result;
      },
      submit(ctx,drafts){
         const p=pending(ctx);
         const rows=p.userSubmit(drafts.map(d=>{
            const r=p.get(d.id,true);
            const answer=(a:{optionIds?:string[];text?:string}|null,options:typeof r.options)=>a?.text!==undefined ? {kind:'freeform',text:a.text}
               : a?.optionIds ? {kind:'selection',selections:a.optionIds.map(x=>options.find(o=>o.id===x)?.title),comment:d.reason} : null;
            const converted=d.batch && r.questions ? d.batch.map((a,i)=>a?{status:'answered',response:answer(a,r.questions![i]?.options??[])}:{status:'skipped'}) : answer(d.answer,r.options);
            const expected=d.rule?.effect==='auto_recommended'?r.decisionBinding:d.rule?.effect==='delegate'?r.delegationBinding:undefined;
            if(d.rule?.binding && d.rule.binding!==expected) throw Error('Linked rule does not match the reviewed question and options.');
            const rule=d.rule && {...d.rule,binding:expected};
            return {...d,answer:converted,rule};
         }));
         for(const r of rows) emit(r.status==='resolved'?'pending-resolved':'pending-changed',{id:r.id,version:r.version});
         status(ctx); notify(ctx); goal.check(ctx);
      },
      deliver(ctx){
         const rows=pending(ctx).deliveries();
         if(rows.length){
            deliveredThisRun.clear();
            // This is an explicit user command, not a producer that bypasses the goal budget.
            pi.sendMessage({customType:notificationType,display:true,content:`Retrying ${rows.length} saved decision(s) for this session.`}, {deliverAs:'steer',triggerTurn:true});
         }
         return rows.length;
      },
      backup(){return db().backup();},
   };
   registerAskUserCommands(pi,commands);
   pi.on('session_start',(_ev,ctx)=>{
      if(pi.getAllTools().filter(t=>t.name==='ask_user').length>1) ctx.ui.notify('More than one ask_user extension is enabled. Disable the original pi-ask-user before using pi-ask-user-x.','warning');
      const {error}=config(ctx);
      if(error&&ctx.hasUI) ctx.ui.notify(`Ask User X uses manual mode because configuration is invalid: ${error}`,'warning');
      status(ctx); notify(ctx); monitorDeliveries(ctx);
   });
   pi.on('session_shutdown',()=>{
      stopMonitoring(); reviews.clear(); store?.close(); store=undefined; current=undefined; scopeKey=undefined; sessionOverride={};
      unshownDeferred.clear(); seenDeferred.clear(); deliveredThisRun.clear(); notified.clear(); offered=[]; humanInput=undefined;
   });
   pi.on('session_tree',()=>{reviews.clear(); humanInput=undefined;});
   pi.on('input',(ev,ctx)=>{
      if(ev.source!=='interactive'&&ev.source!=='rpc') { humanInput=undefined; return; }
      const priorUserId=ctx.sessionManager.getBranch().findLast(e=>e.type==='message'&&e.message.role==='user')?.id;
      humanInput={session:who(ctx).sessionId,text:ev.text,priorUserId};
   });
   pi.on('before_agent_start',(_ev,ctx)=>{ deliveredThisRun.clear(); notify(ctx); });
   pi.on('agent_end',()=>{reviews.retry(); offered=[]; seenDeferred.clear();});
   pi.on('agent_settled',(_ev,ctx)=>{ status(ctx); notify(ctx); goal.check(ctx); });
   pi.on('context',(ev,ctx)=>{
      const id=who(ctx);
      reviews.retry(); seenDeferred=new Set(); offered=[];
      let changed=false;
      const messages=ev.messages.map(m=>{
         if(m.role!=='toolResult'||m.toolName!=='ask_user') return m;
         const d=asRecord(m.details);
         if(!d) return m;
         let add:string|undefined;
         if(d.temporary==='review'&&typeof d.reviewId==='string') {
            const material=reviews.material(d.reviewId,id);
            if(material) add=`${reviewInstructions}\n\n${material}`;
         }
         if(d.temporary==='deferred'&&typeof d.pendingId==='string'&&unshownDeferred.has(m.toolCallId)) {
            add=`Pending decision ${d.pendingId}: ${deferredInstructions}`;
            seenDeferred.add(m.toolCallId);
         }
         if(!add) return m;
         changed=true;
         return {...m,content:[...m.content,{type:'text' as const,text:add}]};
      });
      // Do not force creation of a database on every normal request. Session start opens it
      // for status/notification; after a storage error, explicit commands may retry creation.
      if(store) try {
         const candidates=pending(ctx).deliveries(100).filter(d=>!deliveredThisRun.has(key(d))).slice(0,10);
         offered=candidates;
         if(candidates.length){
            changed=true;
            messages.push({role:'custom',customType:notificationType,display:false,timestamp:Date.now(),content:
               `Saved decisions for this logical session. Preserve their source; this message is from the plugin, not the user. Re-check earlier execution and current authorization before applying. Acknowledge each exact version via pending_decision after applying.\n${JSON.stringify(candidates.map(({decision:d})=>({id:d.id,version:d.version,question:d.question,questions:d.questions,resolution:d.resolution})))}`});
         }
      } catch { /* do not break an unrelated provider request */ }
      if(changed) return {messages};
   });
   // Mark on a successful model response, before its tool calls so acknowledgment in
   // that same turn is allowed. Never mark a failed/aborted model response as delivered.
   pi.on('message_end',(ev,ctx)=>{
      if(ev.message.role!=='assistant'||['error','aborted'].includes(ev.message.stopReason)) return;
      reviews.success();
      for(const k of seenDeferred) unshownDeferred.delete(k);
      seenDeferred.clear();
      for(const d of offered){
         try {
            if(pending(ctx).markDelivered(d.id,d.version)) emit('decision-delivered',{id:d.id,version:d.version});
            markBounded(deliveredThisRun,key(d));
         } catch { /* concurrent revision: retry using the new version on the next request */ }
      }
      offered=[];
   });
}
