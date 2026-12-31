import { test,expect } from 'bun:test';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { assertSafeE2eDatabaseUrl } from './helpers/db-guard.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importLargeSpreadsheet } from '../src/core/document/large-spreadsheet.ts';
import { DocumentRuntime } from '../src/core/document/resource-policy.ts';
import { documentFileHash } from '../src/core/document/file-snapshot.ts';
import { readStoredOfficeImport } from '../src/core/office-import.ts';

test('large workbook checkpoints survive disconnect, retain every row, and never publish partial data',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pmbrain-xlsx-test-'));
  const file=join(dir,'sample.xlsx');
  const zip=new JSZip();
  zip.file('xl/workbook.xml','<workbook><sheets><sheet name="一" id="a"/><sheet name="二" id="b"/></sheets></workbook>');
  zip.file('xl/sharedStrings.xml','<sst><si><t>第一列</t></si></sst>');
  for(const n of [1,2]) zip.file('xl/worksheets/sheet'+n+'.xml','<worksheet><sheetData>'+Array.from({length:1650},(_,i)=>
    `<row r="${i+1}"><c r="A${i+1}" t="s"><v>0</v></c><c r="C${i+1}" t="inlineStr"><is><t>${n}表&amp;${i} ${'x'.repeat(100)}</t></is></c></row>`).join('')+'</sheetData></worksheet>');
  writeFileSync(file,await zip.generateAsync({type:'nodebuffer'}));
  const runtime=new DocumentRuntime();
  const hash=await documentFileHash(file,runtime);
  const database=process.env.PMBRAIN_SHEET_TEST_DATABASE_URL;
  if(database)assertSafeE2eDatabaseUrl(database);
  const create=()=>database?new PostgresEngine():new PGLiteEngine();
  const settings=database?{database_url:database}:{database_path:join(dir,'db')};
  let engine=create();
  const run=(validate:()=>Promise<void>)=>importLargeSpreadsheet(engine,file,'sample.xlsx',{runtime,hash,validate,sourceId:'default'});
  try{
    await engine.connect(settings);await engine.initSchema();
    expect(await run(async()=>{throw new Error('injected stop')}).catch(String)).toContain('injected stop');
    expect(await readStoredOfficeImport(engine,'sample.xlsx',hash,{})).toBeNull();
    const ids=await engine.executeRaw('select id from content_chunks order by id');
    expect(ids.length).toBeGreaterThan(1);
    await engine.disconnect();engine=create();
    await engine.connect(settings);
    const result=await run(async()=>{});
    expect(result.status).toBe('imported');
    expect(await engine.executeRaw('select id from content_chunks order by id')).toEqual(ids);
    const chunks=await engine.executeRaw<{chunk_text:string}>('select chunk_text from content_chunks order by chunk_index');
    const text=chunks.map(row=>row.chunk_text).join('\n');
    expect(text.match(/第一列\t\t/g)?.length).toBe(3300);
    expect(text).toContain('2表&1649');
    expect((await readStoredOfficeImport(engine,'sample.xlsx',hash,{}))?.status).toBe('skipped');
    const old=await engine.getPage(result.slug);
    expect(old?.frontmatter.document_sheets).toMatchObject([{count:1650},{count:1650}]);
    const change=async(value:string)=>{
      zip.file('xl/worksheets/sheet2.xml',`<worksheet><sheetData><row r="9"><c r="C9" t="inlineStr"><is><t>${value}</t></is></c></row></sheetData></worksheet>`);
      writeFileSync(file,await zip.generateAsync({type:'nodebuffer'}));
      return documentFileHash(file,runtime);
    };
    const intermediate=await change('不得发布');
    const abort=new DocumentRuntime({afterSheetBatch:async()=>{throw Error('stop after commit');}});
    expect(await importLargeSpreadsheet(engine,file,'sample.xlsx',{runtime:abort,sourceId:'default',hash:intermediate,validate:async()=>{}}).catch(String)).toContain('stop after commit');
    expect((await engine.getPage(result.slug))?.content_hash).toBe(hash);
    const updated=await change('更新值');
    await importLargeSpreadsheet(engine,file,'sample.xlsx',{runtime,sourceId:'default',hash:updated,validate:async()=>{}});
    const current=await engine.getPage(result.slug);
    expect(current?.id).toBe(old?.id);
    expect(current?.frontmatter.document_sheets).toMatchObject([{count:1650},{count:1,row:9}]);
    const after=(await engine.getChunks(result.slug)).map(c=>c.chunk_text).join('\n');
    expect(after).toContain('更新值');
    expect(after).not.toContain('不得发布');
    expect(after).not.toContain('2表&1649');
    expect((await readStoredOfficeImport(engine,'sample.xlsx',updated,{}))?.status).toBe('skipped');
  }finally{await engine.disconnect();rmSync(dir,{recursive:true,force:true});}
},120000);
