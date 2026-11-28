import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Identity } from './config.ts';
import { deliveryTarget, PendingDecisions } from './pending.ts';
import type { Store } from './store.ts';

const namedIds = /^ask-user-x: (decision_[0-9a-f-]{36}(?:,decision_[0-9a-f-]{36}){0,24})$/;
export const goalWaitGuide = 'With pi-goal-x strict execution mode, when all remaining work is blocked by these items, record full blocking scopes and call update_goal with continuation.kind=wait, a future deadline, no polling, and exact reason `ask-user-x: decision_ID[,decision_ID]`. List every blocking ID (comma-separated, no extra text). Use manual resume if the host cannot link a wake.';
interface Wait { goalId:string; waitToken:string; ids:string[]; sessionId:string; projectId:string }
const record=(v:unknown) => v&&typeof v==='object' ? v as Record<string,unknown> : undefined;
/** Documented public producer protocol in pi-goal-x advanced-usage.md. Never touches its state or budget. */
export function registerGoalAdapter(pi:ExtensionAPI,db:()=>Store,identity:(ctx:ExtensionContext)=>Identity) {
   let watcher:ReturnType<typeof setInterval>|undefined;
   let wait:Wait|undefined;
   const stop=()=>{if(watcher!==undefined) clearInterval(watcher); watcher=undefined; wait=undefined;};
   const check=(ctx:ExtensionContext)=>{
      const w=wait;
      if(!w) return;
      try {
         const id=identity(ctx);
         if(id.sessionId!==w.sessionId||id.projectId!==w.projectId) return;
         const p=new PendingDecisions(db(),id);
         const rows=w.ids.map(id=>p.get(id));
         if(rows.some(row=>deliveryTarget(row)!==id.sessionId)) {stop();return;}
         if(rows.some(row=>row.status==='pending')) return;
         stop();
         pi.events.emit('pi-goal:wake',{goalId:w.goalId,waitToken:w.waitToken});
      } catch { /* Decision is durable and can still be retrieved manually. */ }
   };
   pi.on('session_shutdown',stop);
   pi.on('session_tree',stop);
   pi.on('tool_result',(ev,ctx)=>{
      if(ev.toolName!=='update_goal'||ev.isError) return;
      const details=record(ev.details), input=record(ev.input), continuation=record(input?.continuation), goal=record(details?.goal);
      if(continuation?.kind!=='wait') { if(details?.goal) stop(); return; }
      if(typeof goal?.id!=='string'||typeof details?.waitToken!=='string'||typeof continuation.reason!=='string'||typeof continuation.deadline!=='string') return;
      stop();
      const ids=namedIds.exec(continuation.reason)?.[1].split(',');
      if(!ids || new Set(ids).size!==ids.length || continuation.polling!==undefined) return;
      const deadline=Date.parse(continuation.deadline);
      if(!Number.isFinite(deadline)||deadline<=Date.now()) return;
      try {
         const who=identity(ctx), p=new PendingDecisions(db(),who);
         if(!ids.every(id=>{const row=p.get(id);return row.origin.sessionId===who.sessionId && row.blocking.scope==='full' && (!row.origin.goalId || row.origin.goalId===goal.id);})) return;
         wait={goalId:goal.id,waitToken:details.waitToken,ids,sessionId:who.sessionId,projectId:who.projectId};
         check(ctx);
         if(wait) {
            // Idle cross-process polling reads only SQLite and only during an explicitly
            // registered wait. It never requests model work itself.
            watcher=setInterval(()=>{if(Date.now()>=deadline) stop(); else check(ctx);},2000);
            watcher.unref();
         }
      } catch { /* unsupported or invalid dependency list: no signal */ }
   });
   return {check};
}
