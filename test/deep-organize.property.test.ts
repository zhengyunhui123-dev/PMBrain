import {expect,test} from 'bun:test';
import fc from 'fast-check';
import {parseLlmJson} from '../src/core/llm-json';
import {resumeDeepOrganizeCheckpoint} from '../src/product/tasks/checkpoint';
import type {MaintenanceCheckpoint} from '../src/product/tasks/types';
import {locateQuote,verifiedAtomRows} from '../src/core/cycle/extract-atoms';
import {entityCaptureRequest} from '../src/core/pmbrain-adapters/entity-capture-model';
import {planCaptureBodies} from '../src/core/pmbrain-adapters/entity-capture-plan';
import {maintenanceFailure} from '../src/product/tasks/maintenance-orchestration';
import {toRun} from '../src/product/tasks/run-presentation';
import {taskCanRetry} from '../admin/src/product/task-presentation';

const options={seed:467,numRuns:100};
const fragments=fc.array(fc.constantFrom('文','😀','“','\\','"','\n','[{}]','```json','<think>','</think>'),{maxLength:30}).map(parts=>parts.join(''));
test('围栏和推理稿不改变最终 JSON，单独推理稿与截断不能通过',()=>{
  fc.assert(fc.property(fragments,fc.boolean(),fc.nat(),(text,array,n)=>{
    const value=array?[{text}]:{text};
    const raw=JSON.stringify(value);
    const read=(s:string)=>parseLlmJson(s,{array});
    expect(read(raw)).toEqual(value);
    expect(read('```json\n'+raw+'\n```')).toEqual(value);
    expect(read('<think>{"draft":true}</think>'+raw)).toEqual(value);
    expect(read('<think>'+JSON.stringify(array?[1]:{a:n})+'</think>')).toBeNull();
    expect(read(raw.slice(0,n%raw.length))).toBeNull();
  }),options);
});
test('来源由程序绑定，身份只能使用本轮候选和原文',()=>{
  fc.assert(fc.property(fc.nat(),fc.integer({min:1,max:200}),fc.boolean(),(n,id,duplicate)=>{
    const slug='notes/'+n, body='李四负责项目'+n;
    const source={slug,sourceId:'default',body,chunkBody:body};
    const request=entityCaptureRequest(source,[{role:'user',content:body}]);
    const entry={type:'person',title:'李四',slug:'people/lisi',facts:[body]};
    const decoded=request.decode({entities:[entry],relations:[]});
    if(!('input' in decoded))throw new Error('valid proposal rejected');
    expect((decoded.input as any).entities[0].content).toContain(body+' [Source: '+slug+']');
    expect(request.decode({entities:[entry]})).toHaveProperty('error');
    expect(request.decode({entities:[{...entry,facts:[body+' [Source: foreign]']}],relations:[]})).toHaveProperty('error');
    const verify=entityCaptureRequest(source,[
      {role:'assistant',content:[{type:'tool-call',toolName:'brain_capture_entities',toolCallId:'a',input:decoded.input}]},
      {role:'user',content:[{type:'tool-result',toolCallId:'a',toolName:'brain_capture_entities',output:{pending:{0:{slug:'default:people/lisi',reason:'确认身份'}}}}]},
    ]);
    const indexed={id:0,action:'new',evidence_id:0};
    expect(verify.decode({decisions:[indexed]})).toMatchObject({input:{entities:[{distinguishing_evidence:body}]}});
    for(const extra of [{evidence_id:id},{evidence_id:-id},{evidence:'source: '+body},{evidence_id:'0'}])
      expect(verify.decode({decisions:[{...indexed,...extra}]})).toHaveProperty('error');
    const choice={id:0,action:'new',evidence:body};
    expect(verify.decode({decisions:[choice]})).toHaveProperty('input');
    for(const decisions of [duplicate?[choice,choice]:[{...choice,id}],[{...choice,evidence:body+'伪造'}],[{id:0,action:'reuse',candidate:id}]])
      expect(verify.decode({decisions})).toHaveProperty('error');
  }),options);
});
test('引文必须唯一，偏移量能精确切回原文',()=>{
  fc.assert(fc.property(fragments,fragments,fc.nat(),(before,after,n)=>{
    const quote='唯一原文'+n+'😀',body=before+quote+after;
    expect(locateQuote(body,quote)).toEqual({start:before.length,end:before.length+quote.length});
    expect(locateQuote(body+quote,quote)).toBeNull();
    expect(locateQuote(body,quote+'虚构')).toBeNull();
  }),options);
});
test('断点只复用仍存在的正文，新内容留在本轮计划',()=>{
  fc.assert(fc.property(fc.integer({min:1,max:8000}),fc.nat(),(n,id)=>{
    const body='旧资料。'.repeat(n),prefix='新增资料'+id+'。';
    const receipts=[...planCaptureBodies(body,[])].map(p=>p.body);
    const plan=[...planCaptureBodies(prefix+body,receipts)];
    expect(plan.some(p=>!p.reused&&p.body.includes(prefix))).toBe(true);
    for(const p of plan){
      expect((prefix+body).slice(p.start,p.start+p.body.length)).toBe(p.body);
      if(p.reused)expect(receipts).toContain(p.body);
    }
  }),options);
});
test('混合错误与顺序无关，只有持久化的局部失败可继续',()=>{
  fc.assert(fc.property(fc.shuffledSubarray(['parse','ingest_validation','truncated'],{minLength:3}),fc.integer({min:1,max:100}),fc.boolean(),(kinds,n,fatal)=>{
    const details={isolated_output_failures:true,fatal_failure:false,pages_processed:n,pages_remaining:n+3,pages_failed:kinds.length,stop_reason:kinds[0],page_failures:kinds.map(kind=>({kind}))};
    const report=(extra={})=>({status:'partial',phases:[{phase:'capture_entities',status:'warn',details:{...details,...extra}}]});
    expect(maintenanceFailure(report())).toBeNull();
    expect(maintenanceFailure(report(fatal?{fatal_failure:true}:{pages_processed:0}))).not.toBeNull();
    expect(maintenanceFailure(report({page_failures:[...details.page_failures,{kind:'network'}]}))).not.toBeNull();
    const run=toRun({id:n,status:'failed',data:{kind:'dream_full',task:{type:'dream',input:{preset:'full'}}},result:report(),
      created_at:new Date(),updated_at:new Date(),finished_at:new Date(),error_text:'实体摄入失败：ingest_provider_parse: invalid JSON'} as any);
    expect(taskCanRetry({...run,result:undefined})).toBe(true);
  }),options);
});

test('证据编号不能越界、伪造或与传回的引文冲突',()=>{
  fc.assert(fc.property(fc.integer({min:1,max:30}),fc.nat(),(length,n)=>{
    const passages=Array.from({length},(_,i)=>'段落'+i+'结束。');
    const body=passages.join('');
    const verify=(quote_id:unknown,extra={})=>verifiedAtomRows(JSON.stringify([{title:'标题',atom_type:'insight',body:'摘要',quote_id,...extra}]),body,true,passages);
    const row={title:'标题',atom_type:'insight',body:'摘要',quote_id:n%length};
    expect(verifiedAtomRows(JSON.stringify({atoms:[row]}),body,true,passages)).toEqual(verify(n%length));
    expect(()=>verifiedAtomRows(JSON.stringify({type:'array',items:{required:['title']}}),body,true,passages)).toThrow();
    expect(()=>verifiedAtomRows(JSON.stringify({unrelated:[row]}),body,true,passages)).toThrow();
    expect(verify(n%length)[0]?.source_quote).toBe(passages[n%length]);
    for(const bad of [length+n,-1-n,n%length+0.5,String(n%length),null])expect(()=>verify(bad)).toThrow('invalid quote_id');
    expect(()=>verify(n%length,{source_quote:'其他资料'})).toThrow('invalid quote_id');
  }),options);
});
test('已结束的任务重开最早未完成阶段，中途停止保留前序回执',()=>{
  fc.assert(fc.property(fc.boolean(),fc.integer({min:1,max:10000}),fc.boolean(),(done,n,reverse)=>{
    const phases:MaintenanceCheckpoint['phases'][string]=[
      {phase:'sync',status:'ok',summary:'已同步',duration_ms:1,details:{}},
      {phase:'extract_atoms',status:'warn',summary:'未完成',duration_ms:1,details:{pages_remaining:n}},
      {phase:'capture_entities',status:'warn',summary:'未完成',duration_ms:1,details:{pages_remaining:n}},
    ];
    const checkpoint:MaintenanceCheckpoint={phases:{default:reverse?phases.reverse():phases},reports:{},
      deepProgress:{stage:done?'done':'review',stages:[],scan:{scanned:n,unchanged:0,complete:true}}};
    resumeDeepOrganizeCheckpoint(checkpoint,Date.now());
    expect(checkpoint.deepProgress?.stage).toBe(done?'knowledge':'review');
    expect(checkpoint.phases.default.map(p=>p.phase)).toEqual(done?['sync']:phases.map(p=>p.phase));
  }),options);
});

test('重新排队和运行中不展示上一轮失败或跳过的结论',()=>{
  fc.assert(fc.property(fc.constantFrom('active','waiting','delayed','waiting-children'),fc.constantFrom('skipped','failed','partial'),fc.nat(),(status,old,n)=>{
    const result={status:old,phases:[{phase:'capture_entities',status:'fail',details:{pages_remaining:n}}]};
    const run=toRun({id:1,status,data:{kind:'dream_full',task:{type:'dream',input:{preset:'full'}}},result,
      progress:{product:{name:'AI 深度整理',stage:'本轮执行中',steps:[{id:'entities',label:'识别实体',phases:['capture_entities'],status:'running'}],metrics:[]}},
      created_at:new Date(),updated_at:new Date(),error_text:'实体摄入失败：ingest_provider_parse: invalid JSON'} as any);
    expect(run.status).toBe(status==='active'||status==='waiting-children'?'running':'queued');
    expect(run.product?.steps[0]?.status).not.toBe('failed');
    expect(run.product?.stage).not.toBe('任务未执行');
    expect(run.error).toBeNull();
    expect(run.result).toBeUndefined();
    expect(taskCanRetry({...run})).toBe(false);
  }),options);
});

test('编号引文精确定位重复片段，自由引文仍拒绝歧义和伪造位置',()=>{
  fc.assert(fc.property(fc.integer({min:2,max:25}),fc.nat(),(size,n)=>{
    const quote='核验😀资料。', id=n%size, body=('  '+quote+'\r\n').repeat(size);
    const atom={title:'标题',atom_type:'insight',body:'摘要',source_quote:quote,source_quote_offset:[0,1]};
    expect(()=>verifiedAtomRows(JSON.stringify([atom]),body,true)).toThrow('atom_evidence_unverified');
    const [verified]=verifiedAtomRows(JSON.stringify([{...atom,quote_id:id}]),body,true,Array(size).fill(quote));
    const start=id*(quote.length+4)+2;
    expect(verified?.verifiedOffset).toEqual([start,start+quote.length]);
  }),{seed:1657,numRuns:50});
});

test('同一资料同一实体多条事实按来源合并，名称或类型冲突不能自动合并',()=>{
  fc.assert(fc.property(fc.integer({min:2,max:12}),fc.boolean(),(n,qualified)=>{
    const source={sourceId:'vault',slug:'notes/t',chunkBody:'甲项目',body:'甲项目',quickEntitiesOnly:true};
    const request=entityCaptureRequest(source,[{role:'user',content:source.body}]);
    const entities=Array.from({length:n},(_,i)=>({slug:(qualified&&i?'vault:':'')+'projects/a',type:'project',title:'甲项目',aliases:['甲'+i],facts:['工作'+i,'相同事实']}));
    const decoded=request.decode({entities,relations:[]});
    if(!('input' in decoded))throw Error('unexpected conflict');
    const proposals=(decoded.input as any).entities;
    expect(proposals).toHaveLength(1);
    expect(proposals[0].content.match(/相同事实/g)).toHaveLength(1);
    for(let i=0;i<n;i++){
      expect(proposals[0].content).toContain('工作'+i+' [Source: notes/t]');
      expect(proposals[0].content).toContain('甲'+i);
    }
    for(const change of [{title:'乙项目'},{type:'person'},{slug:'concepts/a'}]){
      expect(request.decode({entities:[entities[0],{...entities[1],...change}],relations:[]})).toHaveProperty('error');
    }
  }),{seed:1658,numRuns:32});
});

test('实体矛盾回执只返回固定纠正原因，不回传未受信的报错内容',()=>{
  fc.assert(fc.property(fragments,fc.boolean(),(text,structured)=>{
    const message='ingest no_entities conflicts with proposed entities: private-marker'+text;
    const source={slug:'notes/a',sourceId:'default',body:'原文',chunkBody:'原文'};
    const request=entityCaptureRequest(source,[
      {role:'user',content:'原文'},
      {role:'user',content:[{type:'tool-result',toolCallId:'a',toolName:'brain_capture_entities',isError:true,output:structured?{message}:message}]},
    ]);
    const payload=JSON.stringify(request.messages);
    expect(payload).toContain('ingest no_entities conflicts');
    expect(payload).not.toContain('private-marker');
  }),{seed:1662,numRuns:32});
});
