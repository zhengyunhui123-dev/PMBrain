import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { runStructuredImport } from '../src/commands/import.ts';
import { QuickSyncPlan } from '../src/product/tasks/quick-sync-plan.ts';
import { quickScanManifestKey } from '../src/product/tasks/quick-scan-index.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFile } from '../src/core/import-file.ts';
import { performSync } from '../src/commands/sync.ts';
import { loadSyncFailures, recordFailures } from '../src/core/sync-failure-ledger.ts';
import { withEnv } from './helpers/with-env.ts';
import { applyDeepSyncFileCounts, summarizeDeepStage } from '../shared/deep-organize-progress.ts';

test('失败、自动跳过、推迟、恢复和再次同步按本轮文件回执及来源结算',async()=>{
  const home=mkdtempSync(join(tmpdir(),'pmbrain-deep-retry-'));
  const repo=join(home,'repo');
  mkdirSync(repo);
  try {
    await withEnv({PMBRAIN_HOME:home,GBRAIN_HOME:home,GBRAIN_SYNC_AUTOSKIP_AFTER:'3'},async()=>{
      const engine=new PGLiteEngine();
      await engine.connect({});
      try {
        await engine.initSchema();
        await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'",[repo]);
        const bad=join(repo,'bad.md');
        writeFileSync(join(repo,'good.md'),'# Good\n\n保留正常资料');
        recordFailures('other',[{path:'bad.md',error:'NULL_BYTES'}],'c');
        const sync=(mode='all')=>performSync(engine,{repoPath:repo,sourceId:'default',localPathOnly:true,noPull:true,noEmbed:true,noExtract:true,
          fileRuntime:{signal:new AbortController().signal,listFiles:async(_,discover)=>discover(),
            importFiles:()=>mode==='empty'?[]:undefined,
            importFile:async(path,rel,opts)=>mode==='defer'&&path===bad?{slug:'',status:'skipped',chunks:0,nextRound:true}:importFile(engine,path,rel,{...opts,desktopDeepSync:true}),
            finish:async()=>{}}});
        const rows=()=>loadSyncFailures().filter(r=>r.source_id==='default');
        for(const count of [1,3,1058]){
          writeFileSync(bad,'# Bad\n\n测试'+'\0'.repeat(count));
          const result=await sync();
          expect(rows()[0].code).toBe('NULL_BYTES');
          if(count===1058)expect(result.skippedFiles).toBe(1);
          else expect(result.failedFiles).toBe(1);
        }
        expect(rows()[0].state).toBe('auto_skipped');
        for(const name of ['good.md','bad.md']){
          await engine.setConfig(quickScanManifestKey('default',repo,name),JSON.stringify({slug:'good',hash:'old',fingerprint:'previous'}));
        }
        const plan=new QuickSyncPlan({phases:{},reports:{}},async()=>{},()=>{});
        await plan.loadFingerprints(engine,repo,repo,[bad,join(repo,'good.md')]);
        expect(plan.stored(repo,'bad.md')).toBeUndefined();
        expect(plan.stored(repo,'good.md')?.hash).toBe('old');
        for(const mode of ['empty','defer']){
          await sync(mode);
          expect(rows()).toHaveLength(1);
        }
        writeFileSync(bad,'# Bad\n\n恢复后的正文');
        expect((await sync()).added).toBe(1);
        expect(rows()).toHaveLength(0);
        expect(loadSyncFailures().map(r=>r.source_id)).toEqual(['other']);
        expect((await sync()).added).toBe(0);
        const pages=await engine.executeRaw<{compiled_truth:string}>("SELECT compiled_truth FROM pages WHERE source_id='default' AND deleted_at IS NULL");
        expect(pages).toHaveLength(2);
        expect(pages.some(p=>p.compiled_truth.includes('恢复后的正文'))).toBe(true);
        const git=(...args:string[])=>execFileSync('git',['-C',repo,...args],{stdio:'ignore'});
        git('init');
        git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-m','fixture');
        for(const field of ['last_commit','last_run','repo_path'])await engine.setConfig('sync.'+field,'before');
        for(const name of ['bad.md','good.md']){
          recordFailures('default',[{path:name,error:'NULL_BYTES'}],'retry');
          const single=await runStructuredImport(engine,{path:join(repo,name),noEmbed:true,fresh:true},{sourceId:'default'});
          expect(single.unchanged).toBe(1);
          for(const field of ['last_commit','last_run','repo_path'])expect(await engine.getConfig('sync.'+field)).toBe('before');
          expect(rows()).toHaveLength(0);
          expect(loadSyncFailures()[0].source_id).toBe('other');
        }
      } finally { await engine.disconnect(); }
    });
  } finally {rmSync(home,{recursive:true,force:true});}
},120000);

test('多来源同步保留失败位置，队列结算后不重复计数',()=>{
  for(const n of [1,2,7]){
    const phases=Array.from({length:n},(_,i)=>({phase:'sync',status:'warn' as const,details:{failedFiles:1,syncFailureExamples:['s'+i+'/bad.md，文件含空字节']}}));
    const scan={scanned:n+2,unchanged:1,complete:true};
    const summary=summarizeDeepStage('sync',phases,scan);
    const result=applyDeepSyncFileCounts(summary,scan,{total:n+1,completed:1,failed:n,remaining:0});
    expect(result.failed).toBe(n);
    expect(result.status).toBe('partial');
    expect(result.detail).toContain('s0/bad.md，文件含空字节');
  }
});
