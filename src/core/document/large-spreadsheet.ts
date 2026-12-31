import {createHash} from 'node:crypto';
import {basename,extname} from 'node:path';
import {statSync} from 'node:fs';
import type {BrainEngine} from '../engine.ts';
import type {ImportResult} from '../import-file.ts';
import type {ChunkInput} from '../types.ts';
import {slugifyPath} from '../sync.ts';
import {MARKDOWN_CHUNKER_VERSION} from '../chunkers/recursive.ts';
import {streamSpreadsheet,type SheetCursor} from './parsers/spreadsheet-rows.ts';
import type {DocumentRuntime} from './resource-policy.ts';

interface Receipt {sheets:SheetCursor[];chunks:number;digest:string}
interface Stage {id:number;frontmatter:{sheet_stage:string;receipt:Receipt};content_hash:string}
const md5=(text:string)=>createHash('md5').update(text).digest('hex');
const stamp=(i:number,text:string)=>String(i)+':'+md5(text)+':office_child';

export async function importLargeSpreadsheet(engine:BrainEngine,path:string,relativePath:string,opts:{
  runtime:DocumentRuntime;sourceId:string;hash:string;validate:()=>Promise<void>;
}):Promise<ImportResult>{
  const {sourceId,hash,runtime}=opts;
  const slug=slugifyPath(relativePath);
  const title=basename(relativePath,extname(relativePath));
  const original=relativePath.replaceAll('\\','/');
  const key='sheet-stage/'+createHash('sha256').update(original).digest('hex');
  const prior=await engine.executeRaw<{id:number;source_path:string;content_hash:string;updated:string}>(
    'SELECT id,source_path,content_hash,updated_at::text updated FROM pages WHERE source_id=$1 AND slug=$2',[sourceId,slug]);
  if(prior.length&&prior[0].source_path?.replaceAll('\\','/')!==original)throw new Error('同名资料已存在，请核对文件路径');
  const stage=await engine.transaction(async tx=>{
    const [old]=await tx.executeRaw<Stage>('SELECT id,frontmatter,content_hash FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NOT NULL FOR UPDATE',[sourceId,key]);
    if(old){
      if(old.frontmatter.sheet_stage!==original)throw new Error('表格断点路径冲突');
      if(old.content_hash===hash)return old;
      await tx.executeRaw('DELETE FROM pages WHERE id=$1',[old.id]);
    }
    const [row]=await tx.executeRaw<Stage>(`INSERT INTO pages(source_id,slug,type,title,content_hash,frontmatter,deleted_at,chunker_version)
      VALUES($1,$2,'source',$3,$4,$5::jsonb,now(),-1) RETURNING id,frontmatter,content_hash`,
      [sourceId,key,title,hash,JSON.stringify({sheet_stage:original,receipt:{sheets:[],chunks:0,digest:''}})]);
    return row;
  });
  let receipt=stage.frontmatter.receipt;
  const manifest=createHash('md5');
  for(let offset=0;offset<receipt.chunks;offset+=128){
    runtime.signal?.throwIfAborted();
    const rows=await engine.executeRaw<{idx:number;token:string}>( `SELECT chunk_index idx,chunk_index::text||':'||md5(chunk_text)||':'||chunk_source token FROM content_chunks
      WHERE page_id=$1 AND chunk_index >= $2 AND chunk_index < $3 ORDER BY chunk_index`,[stage.id,offset,Math.min(offset+128,receipt.chunks)]);
    if(rows.length!==Math.min(128,receipt.chunks-offset))throw new Error('表格断点缺少已保存分块');
    for(const row of rows)manifest.update((row.idx?',':'')+row.token);
  }
  if(receipt.chunks&&manifest.copy().digest('hex')!==receipt.digest)throw new Error('表格断点内容校验失败');
  let batch:ChunkInput[]=[];
  let bytes=0;
  const sheets=structuredClone(receipt.sheets);
  const commit=async()=>{
    if(!batch.length)return;
    await runtime.checkpoint(true);
    const next:Receipt={chunks:receipt.chunks+batch.length,sheets:structuredClone(sheets),digest:manifest.copy().digest('hex')};
    await engine.transaction(async tx=>{
      const updated=await tx.executeRaw(`UPDATE pages SET frontmatter=jsonb_set(frontmatter,'{receipt}',$1::jsonb),deleted_at=now()
        WHERE id=$2 AND content_hash=$3 AND deleted_at IS NOT NULL AND (frontmatter->'receipt'->>'chunks')::int=$4 RETURNING id`,
        [JSON.stringify(next),stage.id,hash,receipt.chunks]);
      if(!updated.length)throw new Error('表格断点已变化，请重新同步');
      await tx.upsertChunks(key,batch,{sourceId,replaceExisting:false});
      runtime.signal?.throwIfAborted();
    });
    receipt=next;
    batch=[];bytes=0;
    const last=sheets.at(-1)!;
    process.stderr.write(JSON.stringify({event:'tick',phase:'import.process',file:relativePath,done:sheets.reduce((n,s)=>n+(s?.count??0),0),unit:'行',stage:'已保存工作表 '+last.name+' 至第 '+last.row+' 行'})+'\n');
    await runtime.afterSheetBatch();
  };
  let lines:string[]=[],first=0,length=0,last:SheetCursor|undefined;
  const flush=async()=>{
    if(!lines.length||!last)return;
    const text='Sheet: '+last.name+' · '+first+'-'+last.row+'\n'+lines.join('\n');
    const index=receipt.chunks+batch.length;
    manifest.update((index?',':'')+stamp(index,text));
    batch.push({chunk_index:index,chunk_text:text,chunk_source:'office_child',start_line:first,end_line:last.row});
    sheets[last.sheet]={...last};
    bytes+=Buffer.byteLength(text);
    lines=[];length=0;
    if(bytes>=65536||batch.length>=24)await commit();
  };
  const stats=await streamSpreadsheet(path,runtime,receipt.sheets,async(cursor,line)=>{
    if(last&&(last.sheet!==cursor.sheet||last.row+1!==cursor.row||length+line.length>3500||lines.length>=128))await flush();
    if(!lines.length)first=cursor.row;
    lines.push(line);length+=line.length+1;last={...cursor};
  });
  await flush();await commit();
  if(!receipt.chunks)throw new Error('Excel 文件中没有可读取的行');
  await opts.validate();
  runtime.signal?.throwIfAborted();
  const fm={id:'office:'+hash,raw_sha256:hash,original_path:original,source_format:extname(path).slice(1).toLowerCase(),
    file_size_bytes:statSync(path).size,document_parser:'pmbrain-sheet-batches-v1',document_structured:true,document_parse_local:true,
    document_tables:stats.length,document_sections:receipt.chunks,document_chunk_count:receipt.chunks,document_chunk_hash:receipt.digest,
    document_sheets:stats,retrieval_mode:'office_parent_child'};
  const body=['# '+title,...stats.map(sheet=>sheet.name+' · '+sheet.count+' 行')].join('\n');
  await engine.transaction(async tx=>{
    const [locked]=await tx.executeRaw(`SELECT id FROM pages WHERE id=$1 AND content_hash=$2 AND deleted_at IS NOT NULL
      AND frontmatter->'receipt'->>'digest'=$3 FOR UPDATE`,[stage.id,hash,receipt.digest]);
    if(!locked)throw new Error('表格断点已变化');
    const [current]=await tx.executeRaw<{id:number;updated:string}>('SELECT id,updated_at::text updated FROM pages WHERE source_id=$1 AND slug=$2 FOR UPDATE',[sourceId,slug]);
    if(current?.id!==prior[0]?.id||current?.updated!==prior[0]?.updated)throw new Error('同步期间原资料已变化');
    if(current){
      await tx.executeRaw('DELETE FROM content_chunks WHERE page_id=$1',[current.id]);
      await tx.executeRaw('UPDATE content_chunks SET page_id=$1 WHERE page_id=$2',[current.id,stage.id]);
      await tx.executeRaw('DELETE FROM pages WHERE id=$1',[stage.id]);
    }else await tx.executeRaw('UPDATE pages SET slug=$1 WHERE id=$2',[slug,stage.id]);
    await tx.putPage(slug,{type:'source',title,compiled_truth:body,frontmatter:fm,content_hash:hash,source_path:relativePath,
      source_kind:'document_file',source_uri:original,ingested_via:'pmbrain:import',import_filename:basename(relativePath),
      chunker_version:MARKDOWN_CHUNKER_VERSION},{sourceId});
  });
  return {slug,status:'imported',chunks:receipt.chunks,embeddingPending:true};
}
