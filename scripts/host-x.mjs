import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

const root=mkdtempSync(join(tmpdir(),'ask-user-x-host-'));
const cli=process.env.ASK_USER_TEST_PI || resolve('node_modules/.bin/pi');
const processes=new Set();
const question={question:'Which harmless fixture?',options:[{id:'keep',title:'Keep'},{id:'drop',title:'Drop'}],allowFreeform:false};
let requests=[],scenario,serverError;
function complete(res,delta,finish) {
   const chunk=(delta,finish_reason)=>({id:'chatcmpl-test',object:'chat.completion.chunk',created:1,model:'fixture',choices:[{index:0,delta,finish_reason}]});
   res.writeHead(200,{'Content-Type':'text/event-stream'});
   for(const frame of [chunk({role:'assistant',...delta},null),chunk({},finish)]) res.write(`data: ${JSON.stringify(frame)}\n\n`);
   res.end('data: [DONE]\n\n');
}
const sendText=(res,text)=>complete(res,{content:text},'stop');
const sendTool=(res,name,args,id)=>complete(res,{tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]},'tool_calls');
const server=createServer(async(req,res)=>{
   try {
      let raw='';for await(const c of req) raw+=c;
      const body=JSON.parse(raw); requests.push(body);
      await scenario(body,res,requests.length);
   } catch(e) { serverError=e;if(!res.headersSent)res.writeHead(400,{'Content-Type':'application/json'});res.end(JSON.stringify({error:{message:String(e)}})); }
});
await new Promise(r=>server.listen(0,'127.0.0.1',r));
const url=`http://127.0.0.1:${server.address().port}/v1`;
let profileNo=0;
function profile({mode='manual',timeoutMs=2500,policy=true}={}){
   const home=join(root,`profile-${++profileNo}`), cwd=join(home,'project'), agent=join(home,'agent');
   mkdirSync(cwd,{recursive:true});mkdirSync(agent,{recursive:true});
   const write=(name,value)=>writeFileSync(join(agent,name),JSON.stringify(value));
   write('models.json',{providers:{fixture:{baseUrl:url,api:'openai-completions',apiKey:'fixture-only',models:[{id:'fixture',contextWindow:100000,maxTokens:4000}]}}});
   write('settings.json',{defaultProjectTrust:'never',cacheWarming:'off',quietStartup:true,compaction:{keepRecentTokens:60}});
   write('ask-user-settings.json',{mode,timeoutMs});
   if(policy) writeFileSync(join(agent,'ask-user-policy.md'),'# Policy\nHost-marker: only fixture changes.');
   return {home,cwd,agent};
}
function options(p,rpc=false){return {cwd:p.cwd,env:{...process.env,HOME:p.home,PI_CODING_AGENT_DIR:p.agent,PI_SKIP_VERSION_CHECK:'1',PI_TELEMETRY:'0',PI_ASK_USER_X_RPC_UI:rpc?'1':'0',TERM:'xterm-256color'}};}
const args=['--no-extensions','--no-skills','--no-prompt-templates','-e',resolve(process.env.ASK_USER_TEST_EXTENSION ?? 'extension.ts'),'--provider','fixture','--model','fixture'];
const track=p=>{processes.add(p);p.once('exit',()=>processes.delete(p));return p;};
async function runTui(p,mode) {
   const tui=track(spawn('python3',[resolve('scripts/pty-x.py'),cli,JSON.stringify(args),mode],options(p)));
   const terminal=await new Promise((resolve,reject)=>{
      let output='';tui.stdout.on('data',c=>output+=c);tui.stderr.on('data',c=>output+=c);tui.on('error',reject);
      tui.once('exit',code=>code===0?resolve(output):reject(Error(`TUI ${mode} check failed (${code}): ${output}`)));
   });
   if(serverError) throw serverError;
   console.log(terminal.trim());
}
function rpc(p,reachable=false,extensionArgs=[]){
   const cp=track(spawn(cli,[...args,...extensionArgs,'--mode','rpc'],options(p,reachable)));
   const messages=[];let stderr='';
   cp.stderr.setEncoding('utf8').on('data',x=>stderr+=x);
   const rl=createInterface({input:cp.stdout});
   rl.on('line',line=>{try { messages.push(JSON.parse(line)); } catch { stderr+=line+'\n'; }});
   const send=value=>cp.stdin.write(JSON.stringify(value)+'\n');
   const until=async(predicate)=>{
      for(let i=0;i<250;i++){
         if(serverError) throw serverError;
         const e=messages.find(predicate);if(e)return e;
         if(cp.exitCode!==null) break;
         await new Promise(r=>setTimeout(r,40));
      }
      throw Error(`RPC event not found: ${predicate}. Stderr: ${stderr}. Events: ${JSON.stringify(messages.slice(-8))}`);
   };
   const stop=()=>new Promise(r=>{cp.once('exit',r);cp.stdin.end();cp.kill('SIGTERM');});
   return {send,until,stop,messages};
}
function transcript(body,tag){return JSON.stringify(body.messages).includes(tag);}
function lastTool(body){return body.messages.findLast(m=>m.role==='tool');}
function payload(body){const t=lastTool(body)?.content;return JSON.parse((typeof t==='string'?t:t.map(p=>p.text).join('\n')).split('\n')[0]);}
function scriptAsk({ask=question,marker=true,expected='answered',source,extra,suffix=''}={}){
   const reviewCall=`call_review${suffix}`, actualCall=`call_question${suffix}`;
   return (body,res,n)=>{
      if(n===1){
         assert.ok(!transcript(body,'Host-marker'));assert.ok(!transcript(body,'Default user-question policy'));
         assert.ok(['ask_user','pending_decision','ask_user_policy'].every(t=>body.tools.some(x=>x.function.name===t)),JSON.stringify(body.tools?.map(x=>x.function.name)));
         return sendTool(res,'ask_user',ask,reviewCall);
      }
      if(n===2){
         assert.equal(transcript(body,'Host-marker'),marker,JSON.stringify(body.messages));
         assert.equal(lastTool(body).tool_call_id,reviewCall);
         const r=payload(body);assert.equal(r.status,'review_required');
         return sendTool(res,'ask_user',{...ask,reviewId:r.reviewId,necessityReason:'Fixture requires a decision.'},actualCall);
      }
      assert.ok(!transcript(body,'Host-marker'));assert.ok(!transcript(body,'Default user-question policy'));
      assert.equal(lastTool(body).tool_call_id,actualCall);
      const r=payload(body);assert.equal(r.status,expected);if(source)assert.equal(r.source,source);
      extra?.(body,r);
      return sendText(res,'FIXTURE COMPLETE');
   };
}
const reset=s=>{requests=[];serverError=undefined;scenario=s;};
const dbFor=p=>new DatabaseSync(join(p.agent,'ask-user-x','decisions.sqlite3'));
async function submitChoice(p,pendingId) {
   const manager=rpc(p,true), responded=new Set();
   manager.send({id:'manage',type:'prompt',message:'/ask-user pending'});
   const next=async(method,value)=>{
      const e=await manager.until(x=>x.type==='extension_ui_request'&&x.method===method&&!responded.has(x.id));
      responded.add(e.id);
      const response=typeof value==='function'?value(e):value;
      manager.send({type:'extension_ui_response',id:e.id,...(response===undefined?{cancelled:true}:typeof response==='boolean'?{confirmed:response}:{value:response})});
   };
   await next('select',e=>e.options.find(x=>x.includes(pendingId)));
   await next('select','Choose options');
   await next('select',e=>e.options.find(x=>x.startsWith('Keep')));
   await next('input','This decision only.');
   await next('select','Only this decision');
   await next('select','Review and submit now');
   await next('editor',e=>e.prefill);
   await next('confirm',true);
   await manager.until(x=>x.method==='notify'&&x.message.includes('queued for delivery'));
   await next('select',undefined);
   await manager.stop();
}
try {
   const p=profile();
   reset(scriptAsk({source:'user',extra:(_b,r)=>assert.deepEqual(r.answer,{kind:'selection',selections:['Keep']})}));
   const r=rpc(p,true);
   r.send({id:'prompt',type:'prompt',message:'Run the reviewed manual fixture.'});
   const dialog=await r.until(x=>x.type==='extension_ui_request'&&x.method==='select');
   assert.equal(requests.length,2,'review did not wait for UI');
   r.send({type:'extension_ui_response',id:dialog.id,value:'Keep'});
   await r.until(x=>x.type==='agent_end');
   assert.equal(requests.length,3);assert.equal(r.messages.filter(x=>x.method==='select').length,1);
   reset((body,res)=>{
      assert.ok(!transcript(body,'Host-marker'),'compaction must not get raw review policy');
      assert.ok(transcript(body,'reviewId'),'compaction got the retained decision history');
      return sendText(res,'Fixture was reviewed and the user selected Keep.');
   });
   r.send({id:'compact',type:'compact'});
   const compact=await r.until(x=>x.type==='response'&&x.id==='compact');
   assert.equal(compact.success,true,JSON.stringify(compact));
   assert.ok(requests.length>=1);
   await r.stop();
   const files=readdirSync(join(p.agent,'sessions'),{recursive:true}).filter(x=>x.endsWith('.jsonl'));
   assert.ok(files.length);
   assert.ok(files.every(f=>!readFileSync(join(p.agent,'sessions',f),'utf8').includes('Host-marker')),'private full policy must never enter session or compaction input');
   console.log('Pi RPC: review-only first call, actual manual dialog, provider cleanup, session history pairing, actual compaction.');

   const p2=profile({mode:'timeout_auto',timeoutMs:120,policy:false});
   let pendingId;
   reset(scriptAsk({marker:false,expected:'deferred',source:'timeout_auto',extra:(b,r)=>{
      assert.equal(r.reason,'no_recommendation');assert.ok(r.pendingId);pendingId=r.pendingId;assert.ok(transcript(b,'Continue all independent work'));
   }}));
   const r2=rpc(p2,false); r2.send({id:'prompt',type:'prompt',message:'Run without RPC UI.'});
   await r2.until(x=>x.type==='agent_end');
   assert.ok(!r2.messages.some(x=>x.method==='select'||x.method==='input'));
   const db=dbFor(p2);const pending=db.prepare('SELECT body FROM pending WHERE id=?').get(pendingId);assert.ok(pending);db.close();
   console.log('Pi RPC without UI capability: prompt-free deferral persisted in SQLite.');
   await submitChoice(p2,pendingId);
   const between=dbFor(p2);
   assert.equal(between.prepare('SELECT state FROM pending WHERE id=?').get(pendingId)?.state,'resolved');
   between.close();
   await r2.until(x=>x.method==='notify'&&x.message.includes('saved Ask User decision(s) target this session'));
   reset((body,res,n)=>{
      if(n===1){
         assert.ok(transcript(body,'Saved decisions for this logical session'));
         assert.ok(transcript(body,'This decision only.'));
         return sendTool(res,'pending_decision',{action:'acknowledge',id:pendingId,version:2,summary:'Applied the fixture choice.'},'call_ack');
      }
      assert.ok(!transcript(body,'Saved decisions for this logical session'));
      assert.equal(payload(body).status,'applied',JSON.stringify(payload(body)));
      return sendText(res,'ACK COMPLETE');
   });
   const checkpoint=r2.messages.length;
   r2.send({id:'resume',type:'prompt',message:'Resume the pending fixture decision.'});
   await r2.until(x=>x.type==='agent_end'&&r2.messages.indexOf(x)>=checkpoint);
   assert.equal(requests.length,2);
   const after=dbFor(p2);
   assert.equal(after.prepare('SELECT state FROM pending WHERE id=?').get(pendingId)?.state,'applied');
   after.close();
   await r2.stop();
   console.log('Pi RPC: explicit management submission from a second process, targeted delivery and same-turn acknowledgement.');

   const p3=profile({policy:false});
   const rule={effect:'always_ask',category:'*',content:'Ask before altering fixture data.'};
   reset((body,res,n)=>{
      if(n===1)return sendTool(res,'ask_user_policy',{action:'create',rule},'call_policy');
      const outcome=payload(body);assert.equal(outcome.rule.source,'explicit_user_instruction',JSON.stringify(outcome));assert.equal(outcome.rule.status,'active');
      return sendText(res,'FIXTURE COMPLETE');
   });
   const r3=rpc(p3,true);r3.send({id:'prompt',type:'prompt',message:`ASK_USER_POLICY ${JSON.stringify(rule)}`});
   await r3.until(x=>x.type==='agent_end');assert.equal(requests.length,2);await r3.stop();
   console.log('Pi RPC: durable rule matched against authentic user input without further confirmation.');

   const automatic=profile({mode:'auto',policy:false});
   const autoQuestion={...question,recommendation:{optionIds:['keep'],reason:'Makes the fixture replayable.'}};
   let exactBinding;
   reset((body,res,n)=>{
      if(n===1)return sendTool(res,'ask_user',autoQuestion,'call_preview');
      assert.ok(transcript(body,'Default user-question policy'));
      exactBinding=payload(body).decisionBinding;
      return sendText(res,'PREVIEW COMPLETE');
   });
   const aut=rpc(automatic,true);
   aut.send({id:'preview',type:'prompt',message:'Show the exact decision for this harmless fixture.'});
   await aut.until(x=>x.type==='agent_end');
   assert.ok(exactBinding);
   const grant={effect:'auto_recommended',category:'*',content:'Allow Keep for this exact rehearsal fixture and no other decision.',binding:exactBinding};
   reset((body,res,n)=>{
      if(n===1)return sendTool(res,'ask_user_policy',{action:'create',rule:grant},'call_grant');
      assert.equal(payload(body).status,'active');
      return sendText(res,'GRANT COMPLETE');
   });
   let checkpointAuto=aut.messages.length;
   aut.send({id:'authorization',type:'prompt',message:`ASK_USER_POLICY ${JSON.stringify(grant)}`});
   await aut.until(x=>x.type==='agent_end'&&aut.messages.indexOf(x)>=checkpointAuto);
   reset(scriptAsk({ask:autoQuestion,marker:false,source:'auto',extra:(_b,r)=>assert.deepEqual(r.answer,{kind:'selection',selections:['Keep']})}));
   checkpointAuto=aut.messages.length;
   aut.send({id:'auto',type:'prompt',message:'Proceed with the reviewed fixture.'});
   await aut.until(x=>x.type==='agent_end'&&aut.messages.indexOf(x)>=checkpointAuto);
   assert.equal(requests.length,3);
   assert.ok(!aut.messages.some(x=>x.method==='select'||x.method==='input'));
   console.log('Pi RPC: auto mode adopted the exact persisted authorization without a dialog.');
   writeFileSync(join(automatic.agent,'ask-user-settings.json'),JSON.stringify({mode:'timeout_auto',timeoutMs:150}));
   reset(scriptAsk({ask:autoQuestion,marker:false,source:'timeout_auto',suffix:'_timeout',extra:(_b,r)=>assert.deepEqual(r.answer,{kind:'selection',selections:['Keep']})}));
   checkpointAuto=aut.messages.length;
   aut.send({id:'timeout',type:'prompt',message:'Proceed with the fixture, allowing the UI to time out.'});
   await aut.until(x=>x.type==='extension_ui_request'&&x.method==='select');
   await aut.until(x=>x.type==='agent_end'&&aut.messages.indexOf(x)>=checkpointAuto);
   assert.equal(requests.length,3);
   await aut.stop();
   console.log('Pi RPC: actual timeout_auto dialog expired and used the same exact authorization.');

   const retry=profile();
   reset((body,res,n)=>{
      if(n===1)return sendTool(res,'ask_user',question,'call_retry_review');
      assert.ok(transcript(body,'Host-marker'));
      res.writeHead(400,{'Content-Type':'application/json'});
      res.end(JSON.stringify({error:{message:'Fixture provider failure',type:'invalid_request_error'}}));
   });
   const rr=rpc(retry,true);
   rr.send({id:'failure',type:'prompt',message:'Request a review which fails at provider boundary.'});
   await rr.until(x=>x.type==='agent_end');
   assert.equal(requests.length,2);
   reset((body,res)=>{
      assert.ok(transcript(body,'Host-marker'),'failed review material should remain available to retry');
      return sendText(res,'RETRY COMPLETE');
   });
   const retryCheckpoint=rr.messages.length;
   rr.send({id:'retry',type:'prompt',message:'Retry the prior review.'});
   await rr.until(x=>x.type==='agent_end'&&rr.messages.indexOf(x)>=retryCheckpoint);
   assert.equal(requests.length,1);
   await rr.stop();
   console.log('Pi RPC: a failed provider request retained the temporary review for retry.');

   const p4=profile({mode:'timeout_auto',timeoutMs:15000});
   reset(scriptAsk({source:'user',extra:(_b,r)=>assert.deepEqual(r.answer,{kind:'selection',selections:['Keep']})}));
   await runTui(p4,'overlay');
   assert.equal(requests.length,3);

   const p5=profile({mode:'timeout_auto',timeoutMs:15000});
   const inline={question:'Type the fixture label',displayMode:'inline'};
   reset(scriptAsk({ask:inline,source:'user',extra:(_b,r)=>assert.deepEqual(r.answer,{kind:'freeform',text:'fixture text'})}));
   await runTui(p5,'inline');
   assert.equal(requests.length,3);

   for(const delegate of [false,true]) {
      const p6=profile({policy:false});
      let p6Id;
      reset((body,res,n)=>{
         if(n===1) return sendTool(res,'pending_decision',{action:'create',decision:question},'call_tui_pending');
         const result=payload(body); assert.equal(result.status,'deferred'); p6Id=result.pendingId;
         return sendText(res,'Pending fixture created.');
      });
      const author=rpc(p6);
      author.send({id:'create',type:'prompt',message:'Create a pending decision for a management UI test.'});
      await author.until(x=>x.type==='agent_end');
      await author.stop();
      assert.ok(p6Id);
      await runTui(p6,delegate?'pending-delegate':'pending');
      const p6Db=dbFor(p6);
      const submitted=JSON.parse(p6Db.prepare('SELECT body FROM pending WHERE id=?').get(p6Id).body);
      const linked=JSON.parse(p6Db.prepare('SELECT body FROM rules').get().body);
      p6Db.close();
      assert.equal(submitted.status,'resolved');
      assert.equal(submitted.resolution.source,delegate?'user_delegated':'user');
      assert.deepEqual(submitted.resolution.answer,delegate?null:{kind:'selection',selections:['Keep']});
      assert.equal(linked.scope,'project');
      assert.equal(linked.effect,'delegate');
      assert.equal(linked.binding,submitted.delegationBinding);
      assert.equal(linked.content,'Allow the Agent to choose this exact fixture.');
   }

   if (process.env.ASK_USER_TEST_GOAL_ENTRY) {
      const gp=profile({policy:false});
      const cfg=join(gp.agent,'pi-goal-x-settings.json');
      const goalSettings={strictExecutionContract:true,maxAutonomousRuns:4};
      writeFileSync(cfg,JSON.stringify(goalSettings));
      let blockedId;
      reset((body,res,n)=>{
         if(n===1) return sendTool(res,'create_goal',{objective:'Persist one local fixture decision and then pause the goal.'},'call_goal_create');
         if(n===2) return sendTool(res,'pending_decision',{action:'create',decision:question,blocking:{scope:'full',affectedTasks:['fixture'],independentTasks:[]}},'call_goal_pending');
         if(n===3) {
            blockedId=payload(body).pendingId;
            assert.ok(blockedId);
            return sendTool(res,'update_goal',{continuation:{kind:'wait',reason:`ask-user-x: ${blockedId}`,deadline:new Date(Date.now()+90_000).toISOString()}},'call_goal_wait');
         }
         if(n===4) {
            assert.ok(transcript(body,'Saved decisions for this logical session'),'a real wake must include the targeted decision');
            return sendTool(res,'pending_decision',{action:'acknowledge',id:blockedId,version:2,summary:'Applied after the real goal wake.'},'call_goal_ack');
         }
         if(n===5) return sendTool(res,'update_goal',{status:'paused',reason:'The fixture decision was applied.'},'call_goal_pause');
         assert.fail('Goal produced an unexpected provider continuation');
      });
      const ga=rpc(gp,false,['-e',process.env.ASK_USER_TEST_GOAL_ENTRY]);
      ga.send({id:'goal',type:'prompt',message:'Explicitly create a persistent goal for the local fixture test.'});
      await ga.until(x=>x.type==='tool_execution_end'&&x.toolCallId==='call_goal_wait');
      assert.equal(requests.length,3);
      await submitChoice(gp,blockedId);
      await ga.until(x=>x.type==='tool_execution_end'&&x.toolCallId==='call_goal_pause');
      assert.equal(requests.length,5);
      const gdb=dbFor(gp);
      assert.equal(gdb.prepare('SELECT state FROM pending WHERE id=?').get(blockedId)?.state,'applied'); gdb.close();
      assert.deepEqual(JSON.parse(readFileSync(cfg,'utf8')),goalSettings);
      await ga.stop();
      console.log('Pi Goal: strict wait, cross-process resolution, public wake and acknowledgement (settings unchanged).');
   }
   if (process.env.ASK_USER_TEST_ACTOR_ENTRY) {
      const ap=profile({mode:'manual',policy:false});
      mkdirSync(join(ap.agent,'actor-subagents'));
      writeFileSync(join(ap.agent,'actor-subagents','settings.json'),JSON.stringify({childExtensions:[resolve(process.env.ASK_USER_TEST_EXTENSION ?? 'extension.ts')]}));
      let childCalls=0, childId;
      const actors=rpc(ap,true,['-e',process.env.ASK_USER_TEST_ACTOR_ENTRY]);
      const childQuestion={...question,question:'Choose a fixture for a headless actor'};
      reset((body,res,n)=>{
         const child=body.messages.some(m=>m.role==='user'&&JSON.stringify(m.content).includes('CHILD_FIXTURE_ONLY'));
         if(!child) return n===1 ? sendTool(res,'spawn_subagent',{name:'fixture-child',systemPrompt:'Verify the Ask User plugin in a local fixture; no external work.',message:'CHILD_FIXTURE_ONLY. Skip the backbrief; only exercise the reviewed question fixture.'},'call_spawn') : sendText(res,'PARENT COMPLETE');
         childCalls++;
         assert.ok(body.tools.some(x=>x.function.name==='ask_user'));
         if(childCalls===1)return sendTool(res,'ask_user',childQuestion,'call_child_review');
         if(childCalls===2)return sendTool(res,'ask_user',{...childQuestion,reviewId:payload(body).reviewId,necessityReason:'Headless test requires a pending record.'},'call_child_ask');
         const result=payload(body); assert.equal(result.status,'deferred');assert.equal(result.reason,'no_reachable_ui');childId=result.pendingId;
         return sendText(res,'CHILD COMPLETE');
      });
      actors.send({id:'actors',type:'prompt',message:'Create one scripted actor for a local fixture compatibility test.'});
      await actors.until(()=>!!childId);
      assert.equal(childCalls,3);
      const childDb=dbFor(ap);const row=JSON.parse(childDb.prepare('SELECT body FROM pending WHERE id=?').get(childId).body);childDb.close();
      assert.equal(row.status,'pending');assert.ok(row.origin.sessionId);
      assert.ok(!actors.messages.some(x=>x.method==='select'||x.method==='input'));
      await actors.stop();
      console.log('Pi Actor: childExtensions whitelist, headless review and durable deferred child decision.');
   }
} finally {
   for(const p of processes) p.kill('SIGTERM');
   server.closeAllConnections();await new Promise(r=>server.close(r));
   rmSync(root,{recursive:true,force:true});
}
