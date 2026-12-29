import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { buildContextDelta, buildContextPack } from '../src/core/context/context-pack.ts';
import { appendCheckpointManifest, getSessionContextState } from '../src/core/context/session-state.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';

const url = process.env.PMBRAIN_AMBIENT_TEST_DATABASE_URL;
if (url) assertSafeE2eDatabaseUrl(url);
const engine: BrainEngine = url ? new PostgresEngine() : new PGLiteEngine();
const sourceId = 'continuity-' + randomUUID();

beforeAll(async () => {
  await engine.connect(url ? { database_url: url } : {});
  await engine.initSchema();
  await engine.executeRaw('INSERT INTO sources (id,name) VALUES ($1,$1)', [sourceId]);
}, 60000);
afterAll(async () => engine.disconnect());

test('会话增量在同毫秒内按微秒续读，相同时间的页面和事实只交付一次', async () => {
  for (const [count, fraction] of [[105,'000001'],[50,'000002'],[51,'000999']] as const) {
    const sessionId = 'ties-' + count;
    const stamp = `2026-01-01T00:00:01.${fraction}Z`;
    await engine.executeRaw(`INSERT INTO pages (slug,source_id,type,title,compiled_truth,timeline,updated_at)
      SELECT $1::text||i,$2,'note','验收','','',$3::text::timestamptz FROM generate_series(1,$4::int) i`,[sessionId,sourceId,stamp,count]);
    await engine.executeRaw(`INSERT INTO facts (source_id,fact,kind,source,valid_from,confidence,visibility,created_at)
      SELECT $1,$2::text||i,'fact','验收纪要',$3::text::timestamptz,0.9,'world',$3::text::timestamptz FROM generate_series(1,$4::int) i`,[sourceId,sessionId,stamp,count]);
    const pages = new Set<string>(), facts = new Set<number>();
    for (let i=0; i<=Math.ceil(count/50); i++) {
      const delta = await buildContextDelta(engine,{sourceId,sessionId,since:i===0?stamp:undefined});
      const remaining = Math.max(0,count-50*i);
      expect(delta.pages).toHaveLength(Math.min(50,remaining));
      expect(delta.facts).toHaveLength(Math.min(50,remaining));
      expect(delta.overflow).toBe(remaining>50);
      if (remaining>0) {
        expect(delta.pages[0]!.updated_at).toBe(stamp);
        expect(delta.facts[0]!.created_at).toBe(stamp);
      }
      for(const page of delta.pages) pages.add(page.slug);
      for(const fact of delta.facts) facts.add(fact.id);
    }
    expect(pages.size).toBe(count);
    expect([...pages].every(slug=>slug.startsWith(sessionId))).toBe(true);
    expect(facts.size).toBe(count);
  }
},30000);

test('恢复时采用最新标题，十条失效记录不能挤掉仍有效的项目',async()=>{
  const sessionId='restore';
  const links=Array.from({length:12},(_,i)=>({slug:'notes/review-'+i,title:'旧版范围'+i}));
  await engine.executeRaw(`INSERT INTO pages (slug,source_id,type,title,compiled_truth,timeline,frontmatter)
    SELECT 'notes/review-'||i,$1,'note','北斗项目验收'||i,'','',jsonb_build_object('private',i=10)
    FROM generate_series(10,11) i`,[sourceId]);
  await appendCheckpointManifest(engine,sourceId,null,sessionId,links,'review');
  for(const excludePrivate of [true,false]){
    const pack=await buildContextPack(engine,{sourceId,sessionId,excludePrivate});
    expect(pack.checkpoints.map(row=>row.slug)).toEqual(links.slice(excludePrivate?11:10).map(row=>row.slug));
    expect(pack.text).not.toContain('旧版范围');
    const current=await buildContextPack(engine,{sourceId,sessionId,excludePrivate,query:'北斗项目什么时候验收？'});
    expect(current.text).toContain('北斗项目验收11');
  }
});

test('项目改期后上下文和增量返回同一条可查证事实，排除撤回和私有出处',async()=>{
  const { operationsByName }=await import('../src/core/operations.ts');
  const ctx={engine,sourceId,remote:true,config:{engine:engine.kind},dryRun:false,logger:{info(){},warn(){},error(){}}};
  const since='2025-02-01T00:00:00Z';
  const slug='notes/private-origin';
  await engine.putPage(slug,{type:'note',title:'内部讨论',compiled_truth:'内部',frontmatter:{private:true}},{sourceId});
  const [active]=await engine.executeRaw<{id:number}>(`INSERT INTO facts(source_id,fact,kind,source,valid_from,confidence,visibility,created_at,source_markdown_slug,expired_at)
    VALUES ($1,'天枢项目验收改到周一','fact','项目例会',$2,0.9,'world',$2,NULL,NULL),
           ($1,'天枢项目验收原定周五','fact','旧会',$2,0.9,'world',$2,NULL,now()),
           ($1,'天枢项目内部意见','fact','内部会议',$2,0.9,'world',$2,$3,NULL) RETURNING id`,[sourceId,since,slug]);
  const token='sk-'+'a'.repeat(30);
  await engine.executeRaw(`INSERT INTO facts(source_id,fact,kind,source,valid_from,confidence,visibility,created_at)
    VALUES ($1,'天枢项目维持原预算','fact',$2,$3,0.9,'world',$3)`,[sourceId,'会议 '+token,since]);
  for(const op of ['context_pack','delta']){
    const data=await operationsByName[op]!.handler(ctx,{session_id:op,query:'天枢项目什么时候验收？',since}) as {facts:Array<{fact:string;fact_id:string;provenance:string}>};
    const facts=data.facts.filter(row=>row.fact.includes('天枢项目'));
    expect(JSON.stringify(data)).not.toContain(token);
    expect(facts).toHaveLength(2);
    expect(facts.find(row=>row.fact.includes('改到'))).toMatchObject({fact:'天枢项目验收改到周一',fact_id:String(active!.id),provenance:'项目例会'});
    expect(JSON.stringify(data)).not.toContain('内部意见');
  }
},30000);

test('页面比事实晚一微秒时，会话共同进度保留较早时间',async()=>{
  const sessionId='mixed';
  const since='2099-01-01T00:00:00.000001Z';
  await engine.executeRaw(`INSERT INTO pages (slug,source_id,type,title,compiled_truth,timeline,updated_at)
    VALUES ('notes/later',$1,'note','进度','','','2099-01-01T00:00:00.000002Z')`,[sourceId]);
  const result=await buildContextDelta(engine,{sourceId,sessionId,since});
  expect(result.pages.map(row=>row.slug)).toEqual(['notes/later']);
  expect(result.facts).toHaveLength(0);
  expect((await getSessionContextState(engine,sourceId,null,sessionId))?.last_wake_at).toBe(since);
});
