import { entityCaptureRequest } from '../src/core/pmbrain-adapters/entity-capture-model.ts';
import { expect,test } from 'bun:test';
import { captureScopeKey,captureChunkKey,planCaptureBodies,compileCaptureContract,sourceTimelineDates } from '../src/core/pmbrain-adapters/entity-capture-plan.ts';
import { readIngestContract,locateIngestSkillsDir } from '../src/core/pmbrain-adapters/entity-ingest-workflow.ts';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const identity={sourceId:'vault',slug:'notes/a',pageId:1,sourceIncarnation:'one',title:'资料',model:'mimo:test',contract:'contract-one'};

test('实体分块凭据跟随实际输入，页内位置和其他段落变化不影响命中',()=>{
  const scope=captureScopeKey(identity);
  const body='未变化的段落';
  expect(captureChunkKey(scope,body)).toBe(captureChunkKey(captureScopeKey({...identity}),body));
  for(const change of [{sourceId:'other'},{pageId:2},{sourceIncarnation:'two'},{title:'新标题'},{model:'other:model'},{contract:'contract-two'}]){
    expect(captureChunkKey(captureScopeKey({...identity,...change}),body)).not.toBe(captureChunkKey(scope,body));
  }
  expect(captureChunkKey(scope,body+'新增事实')).not.toBe(captureChunkKey(scope,body));
});

test('变化一段或前插一段时，既有成功分块仍按正文命中且全篇有覆盖',()=>{
  const body=Array.from({length:2400},(_,i)=>`${i}号记录内容。`).join('');
  const first=[...planCaptureBodies(body,[])];
  expect(first.length).toBeGreaterThan(2);
  for(const changed of ['新增开头。'+body,body.slice(0,1500)+'明确新增事实。'+body.slice(1500)]){
    const next=[...planCaptureBodies(changed,first.map(item=>item.body))];
    expect(next.filter(item=>item.reused).length).toBeGreaterThanOrEqual(first.length-1);
    expect(next.filter(item=>!item.reused).length).toBe(1);
    const coverage=new Uint8Array(changed.length);
    for(const item of next){
      expect(item.body).toBe(changed.slice(item.start,item.start+item.body.length));
      expect(item.body.length).toBeLessThanOrEqual(8000);
      coverage.fill(1,item.start,item.start+item.body.length);
    }
    expect(coverage.every(value=>value===1)).toBe(true);
  }
});

test('重复正文的规划有上限，旧分块删掉后不能误算成功',()=>{
  const body='可重复的资料。'.repeat(5000);
  const original=[...planCaptureBodies(body,[])];
  const next=[...planCaptureBodies(body,original.map(item=>item.body))];
  expect(next.length).toBeLessThanOrEqual(original.length+1);
  expect(next.every(item=>item.reused)).toBe(true);
  expect([...planCaptureBodies('全新正文',original.map(item=>item.body))]).toEqual([{body:'全新正文',start:0,reused:false}]);
});

test('实体专用契约保留出处、回链、状态、查重与主体归档，去掉媒体流程',()=>{
  const directory=locateIngestSkillsDir()!;
  const sources=['ingest/SKILL.md','_brain-filing-rules.md','conventions/quality.md'].map(path=>readFileSync(join(directory,path),'utf8'));
  const compact=compileCaptureContract(sources);
  expect(compact.length).toBeLessThan(readIngestContract().length/2);
  for(const rule of ['[Source:','Back-link all entities','Timeline merge','Notability Gate','PRIMARY SUBJECT','State sections','Source precedence'])expect(compact).toContain(rule);
  expect(compact).not.toContain('Videos & Podcasts');
  expect(compact).not.toContain('upload-raw <file>');
});

test('时间线候选只包含原文中的真实完整日期，不把月份补成一号',()=>{
  expect(sourceTimelineDates('2017年5月，2026-02，2026年2月30日。')).toEqual([]);
  expect(sourceTimelineDates('2026年1月9日确认，2026-01-09重复，2024年2月29日完成。')).toEqual(['2024-02-29','2026-01-09']);
  expect(sourceTimelineDates('1789年7月14日，0004-02-29，2400-02-29，2500-02-29。')).toEqual(['0004-02-29','1789-07-14','2400-02-29']);
});

test('实体契约区分共同功能与实体身份，资料元数据不成为事件日期',()=>{
  const directory=locateIngestSkillsDir()!;
  const sources=['ingest/SKILL.md','_brain-filing-rules.md','conventions/quality.md'].map(path=>readFileSync(join(directory,path),'utf8'));
  const contract=compileCaptureContract(sources);
  expect(contract).toContain('Shared features are not entity identity');
  expect(contract).toContain('Do not register a generic feature');
  expect(contract).toContain('Software systems are not companies');
  expect(contract).toContain('Do not use a document-format title');
  expect(contract).toContain('Source-document back-links are provenance');
  expect(contract).toContain('Document creation, export, import, and modification dates are not event dates');
});

test('恢复身份确认时不能选择不存在的候选、重复编号或虚构原文证据',()=>{
  const request=entityCaptureRequest({slug:'notes/a',sourceId:'default',body:'李四有独立项目',chunkBody:'李四有独立项目'},[
    {role:'user',content:'原始资料'},
    {role:'assistant',content:[{type:'tool-call',toolName:'brain_capture_entities',toolCallId:'a',input:{entities:[{slug:'people/lisi',content:'---\ntitle: 李四\ntype: person\n---\n李四有独立项目 [Source: notes/a]'}],relations:[]}}]},
    {role:'user',content:[{type:'tool-result',toolCallId:'a',toolName:'brain_capture_entities',output:{pending:{0:{slug:'default:people/lisi',reason:'确认身份'}}}}]},
  ]);
  expect(request.name).toBe('entity_identity');
  for(const decisions of [[],[{id:0,action:'reuse',candidate:0}],[{id:0,action:'new',evidence:'没有此证据'}],[{id:0,action:'defer'},{id:0,action:'defer'}]]) {
    expect(request.decode({decisions})).toHaveProperty('error');
  }
  expect(request.decode({decisions:[{id:0,action:'new',evidence:'李四有独立项目'}]})).toHaveProperty('input');
});

import fc from 'fast-check';
import {RoundEvidence} from '../src/core/pmbrain-adapters/round-evidence.ts';
import {rankCaptureCandidates} from '../src/core/cycle/entity-capture-budget.ts';

test('原文复用必须同库同页同版本，未命中原文的引文不能影响候选',()=>{
  fc.assert(fc.property(fc.nat(9999),fc.integer({min:17,max:50}),(rev,n)=>{
    const page={...identity,revision:String(rev)};
    const evidence=new RoundEvidence();
    const people=Array.from({length:n},(_,i)=>({sourceId:'vault',type:'person',slug:'people/'+(100+i),title:'成员'+(100+i),aliases:[]}));
    const target=people[n-1];
    const quote=target.title+'负责验收';
    const body=people.map(p=>p.title).join('、')+'。'+quote;
    evidence.remember(page,body,[quote,quote,'不存在的引文']);
    expect(evidence.lookup(page)?.quotes).toEqual([quote]);
    for(const change of [{sourceId:'other'},{pageId:2},{sourceIncarnation:'two'},{slug:'other'},{revision:String(rev+1)},{revision:undefined}]){
      expect(evidence.lookup({...page,...change})).toBeUndefined();
    }
    const rank=(quotes:string[])=>rankCaptureCandidates(body,people,{limit:16,quotes});
    expect(rank([])).not.toContain(target);
    expect(rank([quote+'虚构'])).toEqual(rank([]));
    expect(rank([quote])[0]).toBe(target);
    evidence.clear();
    expect(evidence.lookup(page)).toBeUndefined();
  }),{seed:1666,numRuns:32});
});

test('短回执遇到连续重复原文时有界推进，表情和生僻字不会在边界被切开',()=>{
  for(const size of [501,502,510,750,999,1000]){
    const body='乙'.repeat(20000);
    const plan=[...planCaptureBodies(body,['乙'.repeat(size)])];
    expect(plan.length).toBeLessThan(90);
    expect(plan[0]!.reused).toBe(true);
    let covered=0;
    for(const part of plan){
      expect(part.start).toBeLessThanOrEqual(covered);
      expect(body.slice(part.start,part.start+part.body.length)).toBe(part.body);
      expect(part.body.length).toBeLessThanOrEqual(8000);
      covered=part.start+part.body.length;
    }
    expect(covered).toBe(body.length);
  }
  const short='𠮷'+'甲'.repeat(499);
  for(const part of planCaptureBodies(short+'乙'.repeat(2000),[short]))expect(Buffer.from(part.body).toString()===part.body).toBe(true);
  for(const offset of [7499,7999,14999,15499]){
    const body='甲'.repeat(offset)+'𠮷😀'+'乙'.repeat(11000);
    for(const part of planCaptureBodies(body,[])){
      expect(Buffer.from(part.body).toString()===part.body).toBe(true);
      expect(part.body.length).toBeLessThanOrEqual(8000);
    }
  }
});
