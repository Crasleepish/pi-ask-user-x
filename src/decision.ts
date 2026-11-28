import { digest, obj, text } from './config.ts';
import type { AskParams, AskResponse, BatchAnswer } from '../index.ts';
import { automation, type Rule, type Snapshot } from './policy.ts';

export interface Option { id:string; title:string; description?:string }
export interface Recommendation { optionIds:string[]; reason:string }
export interface Question {
   question:string; context?:string; options:Option[]; allowMultiple:boolean; allowFreeform:boolean; recommendation?:Recommendation;
}
export interface Decision extends Question {
   questions?:Question[]; allowComment?:boolean; decisionCategory?:string; decisionKey?:string;
   requiresHumanDecision:boolean; necessityReason?:string;
}
export interface Blocking { scope:'unknown'|'none'|'partial'|'full'; affectedTasks:string[]; independentTasks:string[] }
export const unassessed:Blocking = {scope:'unknown',affectedTasks:[],independentTasks:[]};
export type Answer = AskResponse | BatchAnswer[];
const normalize = (s:string|undefined) => s?.trim().replace(/\s+/gu,' ') ?? '';
const optional = (v:unknown, name:string, n:number) => v == null || v === '' ? undefined : text(v,name,n);
function options(v:unknown):Option[] {
   if (v === undefined) return [];
   if (!Array.isArray(v) || v.length > 100) throw Error('Expected at most 100 options.');
   const parsed = v.flatMap(raw => {
      const o = ['string','number','boolean'].includes(typeof raw) ? { title:String(raw) } : (raw !== null && typeof raw==='object' ? obj(raw) : {});
      const title = ['title','label','text','value','name','option'].map(k=>o[k]).find(v=>typeof v==='string'&&v.trim());
      if (!title) return [];
      const name = text(title,'option title',300);
      return [{ id:optional(o.id,'option ID',100) ?? `option_${digest(normalize(name)).slice(0,24)}`, title:name, description:optional(o.description,'option description',3000) }];
   });
   if (v.length && !parsed.length) throw Error('All options were malformed; use a string or an option with a title.');
   if (new Set(parsed.map(o=>o.id)).size!==parsed.length || new Set(parsed.map(o=>o.title)).size!==parsed.length) throw Error('Option IDs and visible titles must be distinct.');
   return parsed;
}
const bool = (v:unknown, name:string, fallback:boolean) => {
   if (v === undefined) return fallback;
   if (typeof v !== 'boolean') throw Error(`Invalid ${name} (boolean).`);
   return v;
};
function recommendation(v:unknown):Recommendation|undefined {
   if (v == null) return;
   try {
      const value = obj(v);
      if (!Array.isArray(value.optionIds) || value.optionIds.length>100) throw Error('Invalid recommendation.');
      return { optionIds:value.optionIds.map(v=>text(v,'recommended option ID',100)),reason:text(value.reason,'recommendation reason',2000) };
   } catch { return { optionIds:[],reason:'' }; }
}
function question(v:Record<string,unknown>):Question {
   const opts = options(v.options);
   return { question:text(v.question,'question',3000),context:optional(v.context,'context',16000),options:opts,
      allowMultiple:bool(v.allowMultiple,'allowMultiple',false), allowFreeform:opts.length===0 || bool(v.allowFreeform,'allowFreeform',true),
      recommendation:recommendation(v.recommendation) };
}
export function decision(value:unknown):Decision {
   const v = obj(value);
   const common = { decisionCategory:optional(v.decisionCategory,'decisionCategory',120),decisionKey:optional(v.decisionKey,'decisionKey',160),
      requiresHumanDecision:bool(v.requiresHumanDecision,'requiresHumanDecision',false),necessityReason:optional(v.necessityReason,'necessityReason',4000),
      allowComment:v.allowComment === undefined ? undefined : bool(v.allowComment,'allowComment',false) };
   if (v.questions == null) return {...question(v),...common};
   if (!Array.isArray(v.questions)||v.questions.length<2||v.questions.length>4) throw Error('Supply 2–4 independent questions in a batch.');
   const questions = v.questions.map(v=>question(obj(v)));
   if (new Set(questions.map(q=>normalize(q.question).toLowerCase())).size!==questions.length) throw Error('Each batch question must be distinct.');
   return { question:optional(v.question,'batch heading',3000) ?? 'Questions',options:[],allowMultiple:false,allowFreeform:false,questions,...common };
}
// Keep interior whitespace in reviewed/evidentiary text: snippets and lists can
// have different meanings with the same whitespace-collapsed representation.
const qKey = (q:Question) => [q.question,q.context??'',q.allowMultiple,q.allowFreeform,q.options.map(o=>[o.id,o.title,o.description??''])];
export const signature = (d:Decision) => digest([d.decisionKey,d.decisionCategory,d.requiresHumanDecision,d.questions ? [d.question, d.questions.map(qKey)] : qKey(d)]);
export const logicalKey = (d:Decision) => d.decisionKey ?? digest([normalize(d.question), d.questions?.map(q=>normalize(q.question)),d.decisionCategory]);
/** Exact grant: bind the problem, its options and the option IDs that may be accepted. */
export const binding = (d:Decision, effect:'auto_recommended'|'delegate') => digest([signature(d),effect,effect==='auto_recommended' ? (d.questions??[d]).map(q=>[...q.recommendation?.optionIds??[]].sort()) : null]);
export function presentParams(d:Decision, raw:AskParams):AskParams {
   return { ...raw, question:d.question, context:d.context,options:d.options, questions:d.questions,
      allowMultiple:d.allowMultiple,allowFreeform:d.allowFreeform,allowComment:d.allowComment, timeout:undefined };
}
export function trustedAnswer(q:Question, raw:unknown):AskResponse {
   const o = obj(raw);
   if(o.kind==='freeform' && q.allowFreeform) return {kind:'freeform',text:text(o.text,'answer',16000)};
   if(o.kind==='selection' && Array.isArray(o.selections) && o.selections.length && (q.allowMultiple || o.selections.length===1) && new Set(o.selections).size===o.selections.length && o.selections.every(v=>q.options.some(x=>x.title===v))) {
      const comment = optional(o.comment,'comment',8000);
      return {kind:'selection',selections:o.selections,...(comment ? {comment} : {})};
   }
   throw Error('Decision does not match the current choices.');
}
export function validAnswer(d:Decision,raw:unknown):Answer {
   if (!d.questions) return trustedAnswer(d,raw);
   if (!Array.isArray(raw)||raw.length!==d.questions.length) throw Error('Batch answer must match all current questions.');
   return raw.map((v,i)=>{
      const e=obj(v);
      if (e.status==='skipped') return {status:'skipped'};
      if (e.status!=='answered') throw Error('Batch entry must be answered or skipped.');
      return {status:'answered',response:trustedAnswer(d.questions![i],e.response)};
   });
}
function recommendedAnswer(q:Question):AskResponse|{reason:string} {
   const r=q.recommendation;
   if(!r) return {reason:'no_recommendation'};
   const opts=r.optionIds.map(id=>q.options.find(o=>o.id===id));
   if(!r.reason || !opts.length || (!q.allowMultiple&&opts.length!==1)||opts.some(o=>!o)||new Set(r.optionIds).size!==opts.length) return {reason:'invalid_recommendation'};
   return {kind:'selection',selections:opts.map(o=>o!.title)};
}
export function recommendationMarks(q:Question) {
   return 'reason' in recommendedAnswer(q) ? undefined : new Set(q.recommendation?.optionIds);
}
export function recommendationResult(d:Decision,s:Snapshot):{answer:Answer; rule:Rule}|{reason:string} {
   if (d.requiresHumanDecision || s.rules.some(r=>r.effect==='always_ask'&&(!r.binding||r.binding===binding(d,'auto_recommended')||r.binding===binding(d,'delegate')))) return {reason:'human_decision_required'};
   const answers = (d.questions??[d]).map(recommendedAnswer);
   const failure=answers.find(a=>'reason' in a);
   if(failure&&'reason' in failure) return failure;
   const rule=automation(s,binding(d,'auto_recommended'),d.requiresHumanDecision,'auto_recommended',binding(d,'delegate'));
   if(!rule) return {reason:'recommendation_not_authorized'};
   return {answer:d.questions ? answers.map(a=>({status:'answered',response:a as AskResponse})) : answers[0] as AskResponse,rule};
}
export function blocking(v:unknown):Blocking {
   if (v === undefined) return unassessed;
   const b = obj(v);
   const scope = b.scope ?? 'unknown';
   if(!['unknown','none','partial','full'].includes(scope as string)) throw Error('Invalid blocking scope.');
   const list = (v:unknown,label:string) => {
      if(v===undefined) return [];
      if(!Array.isArray(v)||v.length>50) throw Error(`Expected list of up to 50 ${label}.`);
      return v.map(v=>text(v,label,500));
   };
   const result = {scope:scope as Blocking['scope'],affectedTasks:list(b.affectedTasks,'affected task'),independentTasks:list(b.independentTasks,'independent task')};
   if(result.scope==='full'&&result.independentTasks.length) throw Error('A fully blocked decision cannot list independent tasks.');
   return result;
}
