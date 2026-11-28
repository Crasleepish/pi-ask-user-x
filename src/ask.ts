import type { AgentToolResult, ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AskHook, AskParams, AskToolDetails, AskBatchDetails, PromptControls } from '../index.ts';
import { message, type Identity, type Settings } from './config.ts';
import { binding, decision, presentParams, recommendationMarks, recommendationResult, validAnswer, type Answer, type Decision } from './decision.ts';
import { PendingDecisions, type Pending, type Resolution, type Source } from './pending.ts';
import { Policy, type Snapshot } from './policy.ts';
import { deferredInstructions, type Reviews } from './review.ts';
import type { Store } from './store.ts';

const textBlock=(text:string)=>({type:'text' as const,text});
interface Outcome {
   status:'review_required'|'answered'|'deferred'|'cancelled'|'error'; answer:Answer|null;
   reason?:string; source?:Source; reviewId?:string; pendingId?:string; version?:number;
   reused?:boolean; decisionBinding?:string; delegationBinding?:string; error?:string;
   temporary?:'review'|'deferred';
}
export type AskResult = AgentToolResult<(AskToolDetails|AskBatchDetails)&Outcome>;
interface AskServices {
   identity(ctx:ExtensionContext):Identity;
   store():Store;
   config(ctx:ExtensionContext):{settings:Settings;error?:string};
   reviews:Reviews;
   changed(ctx:ExtensionContext):void;
   deferredNotice?(toolCallId:string):void;
   emit(event:string,data:Record<string,unknown>):void;
}
const blank:Decision={question:'',options:[],allowMultiple:false,allowFreeform:true,requiresHumanDecision:false};
function reply(d:Decision,out:Outcome):AskResult {
   const {temporary,error,...publicOutcome}=out;
   const info=JSON.stringify(publicOutcome);
   const message = error ? `${info}\n${error}` : info;
   const base = {cancelled:out.status==='cancelled',...out};
   const details = d.questions ? { ...base,kind:'batch' as const,heading:d.question,questions:d.questions,answers:Array.isArray(out.answer)?out.answer:[] }
      : { ...base,question:d.question,context:d.context,options:d.options,response:out.answer&&!Array.isArray(out.answer)?out.answer:null };
   return {content:[textBlock(message)],details};
}
const decorated = (d:Decision) => ({ decisionBinding:binding(d,'auto_recommended'), delegationBinding:binding(d,'delegate') });
export function uiReachable(ctx:ExtensionContext) {
   // The RPC protocol has no application-level response capability negotiation.
   return ctx.hasUI && !!ctx.ui && (ctx.mode==='tui' || (ctx.mode==='rpc' && process.env.PI_ASK_USER_X_RPC_UI==='1'));
}
function countdownControls(settings:Settings,signal:AbortSignal|undefined,mode:'tui'|'rpc'|'other') {
   const abort=new AbortController();
   const forward=()=>abort.abort('run_cancelled');
   signal?.addEventListener('abort',forward,{once:true});
   if(signal?.aborted) forward();
   const timed=mode==='rpc' || settings.mode==='timeout_auto';
   const deadline=timed ? Date.now()+settings.timeoutMs : undefined;
   let stopped=false;
   let timer:ReturnType<typeof setTimeout>|undefined=timed?setTimeout(()=>abort.abort('timeout'),settings.timeoutMs):undefined;
   const stop=()=>{ stopped=true; if(timer!==undefined) clearTimeout(timer); timer=undefined; };
   const controls:PromptControls={
      ...(timed&&mode==='tui' ? {
         ...(settings.showCountdown? {countdown:()=>stopped?'Waiting for your answer':`${Math.max(0,Math.ceil((deadline!-Date.now())/1000))}s remaining`}:{}),
         onStopCountdown:stop,
         ...(settings.pauseTimeoutOnTextInput?{onTextEntry:stop}:{}),
      }:{}),
   };
   return {abort,controls,cleanup(){ stop(); signal?.removeEventListener('abort',forward); }};
}
export function makeAsk(s:AskServices):(...args:Parameters<AskHook>)=>Promise<AskResult> {
   return async (toolCallId,params,signal,_onUpdate,ctx,present) => {
      let d=blank;
      try {
         if(signal?.aborted) return reply(d,{status:'cancelled',reason:'run_cancelled',answer:null});
         d=decision(params);
         const who=s.identity(ctx), db=s.store(), policy=new Policy(db,who), pending=new PendingDecisions(db,who);
         s.reviews.remember(who,d);
         const initial=s.config(ctx), snap=policy.snapshot();
         if(initial.error) db.audit(who,'configuration.invalid');
         const defer=(cause:string,source:Source, ss:Snapshot, prior?:Pending) => {
            const row=prior??pending.create(d,ss,cause,toolCallId);
            db.audit(who,'ask.deferred',row.id,row.version,cause);
            s.changed(ctx);
            s.deferredNotice?.(toolCallId);
            s.emit('deferred',{id:row.id,version:row.version,reason:cause});
            return reply(d,{status:'deferred',answer:null,source,pendingId:row.id,version:row.version,reason:cause,temporary:'deferred',...decorated(row)});
         };
         const answered=(r:Resolution, extra:Partial<Outcome>={})=>reply(d,{status:'answered',answer:r.answer,source:r.source,...extra});
         const prior=pending.find(d,snap);
         if(prior?.status==='pending') { db.audit(who,'pending.deduplicated',prior.id,prior.version); return defer('existing_pending','agent',snap,prior); }
         if(prior?.resolution?.source==='user' && prior.resolution.answer && !initial.error) {
            db.audit(who,'decision.reused',prior.id,prior.version,'user');
            return answered(prior.resolution,{reused:true,pendingId:prior.id,version:prior.version});
         }
         const direct=!initial.error ? pending.priorDirect(d,snap) : undefined;
         if(direct?.source==='user' && direct.answer) { db.audit(who,'decision.reused',null,undefined,'user'); return answered(direct,{reused:true}); }
         const review=s.reviews.check(who,d,snap,initial.settings,params.reviewId);
         if(review.kind==='limit') return defer(review.reason,'agent',snap);
         if(review.kind==='review') {
            db.audit(who,'ask.review',review.id,undefined,review.reason);
            s.emit('review-required',{id:review.id,reason:review.reason});
            return reply(d,{status:'review_required',reviewId:review.id,answer:null,reason:review.reason,temporary:'review',...decorated(d)});
         }
         const mode=initial.settings.mode;
         const auto=(source:'auto'|'timeout_auto') => {
            if(signal?.aborted){ db.audit(who,'ask.run-cancelled'); return reply(d,{status:'cancelled',answer:null,reason:'run_cancelled'}); }
            const currentConfig=s.config(ctx), latest=policy.snapshot();
            if(currentConfig.error || initial.error) return defer('configuration_invalid',source,latest);
            if(currentConfig.settings.mode!==mode) return defer('mode_changed',source,latest);
            if(latest.revision!==snap.revision) return defer('policy_changed_during_question',source,latest);
            const r=recommendationResult(d,latest);
            if('reason' in r) return defer(r.reason,source,latest);
            const r2=pending.find(d,latest);
            if(r2?.status==='pending') return defer('existing_pending',source,latest,r2);
            const resolution:Resolution={source,answer:r.answer,ruleId:r.rule.id,ruleVersion:r.rule.version,at:new Date().toISOString()};
            const saved=pending.recordDirect(d,latest,resolution,()=>{
               const atCommit=s.config(ctx);
               return !signal?.aborted&&!atCommit.error&&atCommit.settings.mode===mode&&policy.snapshot(false).revision===latest.revision;
            });
            if(!saved) {
               if(signal?.aborted) return reply(d,{status:'cancelled',answer:null,reason:'run_cancelled'});
               return defer('policy_or_mode_changed_during_question',source,policy.snapshot());
            }
            s.emit('auto-answered',{source,ruleId:r.rule.id,ruleVersion:r.rule.version});
            if(saved.resolved) s.changed(ctx);
            return answered(resolution,saved.resolved?{pendingId:saved.resolved.id,version:saved.resolved.version}:{});
         };
         if(snap.rules.some(r=>r.effect==='defer' && (r.binding ? r.binding===binding(d,'auto_recommended') || r.binding===binding(d,'delegate') : r.category==='*' || r.category===d.decisionCategory))) return defer('defer_rule','agent',snap);
         if(mode==='auto') return auto('auto');
         if(!uiReachable(ctx)) return mode==='timeout_auto' ? auto('timeout_auto') : defer(initial.error?'configuration_invalid':'no_reachable_ui','agent',snap);
         db.audit(who,'ask.presented');
         const timer=countdownControls(initial.settings,signal,ctx.mode==='rpc'?'rpc':ctx.mode==='tui'?'tui':'other');
         let shown:AgentToolResult<AskToolDetails|AskBatchDetails>;
         try {
            shown=await present(presentParams(d,params),timer.abort.signal,{
               ...timer.controls,recommendedOptionIds:recommendationMarks(d),batchRecommendedOptionIds:d.questions?.map(recommendationMarks),
            });
         } finally { timer.cleanup(); }
         if(signal?.aborted||timer.abort.signal.reason==='run_cancelled') {
            db.audit(who,'ask.run-cancelled');
            return reply(d,{status:'cancelled',answer:null,reason:'run_cancelled'});
         }
         if(timer.abort.signal.reason==='timeout') {
            db.audit(who,'ask.timed-out');
            return mode==='timeout_auto'?auto('timeout_auto'):defer('rpc_delivery_timeout','agent',policy.snapshot());
         }
         const details=shown.details;
         const raw=details && ('answers' in details?details.answers:details.response);
         if(!details||details.cancelled||!raw) {
            db.audit(who,'ask.user-cancelled');
            return reply(d,{status:'cancelled',answer:null,reason:'user_cancelled'});
         }
         const resolution:Resolution={source:'user',answer:validAnswer(d,raw),at:new Date().toISOString()};
         const saved=pending.recordDirect(d,snap,resolution);
         if(saved?.resolved) s.changed(ctx);
         return answered(resolution,saved?.resolved?{pendingId:saved.resolved.id,version:saved.resolved.version}:{});
      } catch(e) {
         try { s.store().audit(s.identity(ctx),'ask.error'); } catch { /* keep original failure */ }
         return reply(d,{status:'error',answer:null,reason:'question_not_completed',error:`Ask User X: ${message(e)}. No deferred decision was returned; inspect the record before retrying.`});
      }
   };
}
export { deferredInstructions };
