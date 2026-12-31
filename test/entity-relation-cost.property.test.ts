import fc from 'fast-check';
import {expect,test} from 'bun:test';
import {createHash} from 'node:crypto';
import {tokenizeForScan} from '../src/core/by-mention';
import {stripCodeBlocks} from '../src/core/link-extraction';
import {CJK_SLUG_CHARS} from '../src/core/cjk';
import * as evidence from '../src/core/pmbrain-adapters/ingest-provenance';
import type {BrainEngine} from '../src/core/engine';

let seed=30130;
function pick<T>(values:T[]):T{
  seed=(Math.imul(seed,1664525)+1013904223)>>>0;
  return values[seed%values.length]!;
}

test('seed 30130 混合文字、未闭合代码和偏移与双遍扫描一致',()=>{
  const word=new RegExp(`(?![${CJK_SLUG_CHARS}])[\\p{L}0-9](?:(?![${CJK_SLUG_CHARS}])[\\p{L}\\p{M}0-9])*`,'gu');
  const cjk=new RegExp(`[${CJK_SLUG_CHARS}]`,'gu');
  for(let i=0;i<400;i++){
    const body=Array.from({length:i%91},()=>pick(['中文','갑','あ','A','1','K','𐐀','e','\u0301','💡','\r','\n','`','```',' ','_','。','\ud800'])).join('');
    let ref='';
    for(let j=0;j<body.length;){
      const n=body.startsWith('```',j)?3:body[j]==='`'?1:0;
      const end=n?body.indexOf('`'.repeat(n),j+n):-1;
      if(n===3||(n===1&&end>=0&&!body.slice(j+1,end).includes('\n'))){
        const next=end<0?body.length:end+n;
        ref+=' '.repeat(next-j);j=next;
      }else ref+=body[j++];
    }
    expect(stripCodeBlocks(body)).toBe(ref);
    const expected=[...ref.matchAll(word),...ref.matchAll(cjk)].sort((a,b)=>a.index!-b.index!).map(m=>({text:m[0].normalize('NFC').toLowerCase(),offset:m.index,length:m[0].length}));
    expect(tokenizeForScan(ref)).toEqual(expected);
  }
});

test('seed 30130 共用来源只读取一次，来源变更、删除和同名跨库不复用',async()=>{
  const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
  const origins=Array.from({length:70},(_,i)=>({id:String(i),sourceId:'vault',slug:'notes/'+i,revision:'v1',bodyHash:hash('原件'+i)}));
  let calls=0;
  const engine={executeRaw:async(_:string,[ids]:[string[]])=>{calls++;return origins.filter(o=>ids.includes(o.id)&&o.id!=='7');}} as unknown as BrainEngine;
  const pages=Array.from({length:140},(_,i)=>{
    const o=origins[i%70]!;
    return {compiled_truth:'事实\n保留',timeline:'事实',frontmatter:{pmbrain_ingest_provenance:[{line:hash('事实'),sourceId:pick(['vault','other','vault']),slug:o.slug,pageId:o.id,bodyHash:pick([o.bodyHash,'old',o.bodyHash])}]}};
  });
  const expected=await Promise.all(pages.map(p=>evidence.activeIngestContent(engine,p)));
  calls=0;
  expect(await evidence.activeIngestBatch(engine,pages)).toEqual(expected);
  expect(calls).toBe(2);
  origins[0]!.bodyHash='changed';
  expect((await evidence.activeIngestBatch(engine,[pages[0]!]))[0]!.origins).toEqual([]);
});
 
test('seed 30130 本轮新资料不截断，历史按整份纳入，断点续跑不扩容',async()=>{
  const {planCaptureRound}=await import('../src/core/pmbrain-adapters/deep-round-work');
  const random=fc.integer({min:1,max:900000});
  fc.assert(fc.property(fc.array(random,{minLength:1,maxLength:150}),sizes=>{
    const pages=sizes.map((bodyBytes,i)=>({slug:String(i),bodyBytes}));
    const fresh=new Set(pages.filter((_,i)=>i%3===0).map(p=>p.slug));
    const selected=planCaptureRound(pages,fresh);
    const old=selected.filter(p=>!fresh.has(p.slug));
    expect(selected.filter(p=>fresh.has(p.slug))).toEqual(pages.filter(p=>fresh.has(p.slug)));
    expect(old).toEqual(pages.filter(p=>!fresh.has(p.slug)).slice(0,old.length));
    expect(old.length).toBeLessThanOrEqual(32);
    if(pages.length>1)expect(old.length).toBeGreaterThan(0);
    if(old.length>1)expect(old.reduce((a,p)=>a+p.bodyBytes,0)).toBeLessThanOrEqual(256000);
    expect(planCaptureRound([...pages.slice(1),{slug:'new',bodyBytes:1}],fresh,selected.map(p=>p.slug))).toEqual(selected.slice(1));
  }),{seed:30130,numRuns:120});
  expect(planCaptureRound(Array.from({length:1787},(_,i)=>({slug:String(i),bodyBytes:100})),new Set())).toHaveLength(32);
});
