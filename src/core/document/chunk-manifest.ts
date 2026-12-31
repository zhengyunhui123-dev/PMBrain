import {createHash} from 'node:crypto';
import type {BrainEngine} from '../engine.ts';
import { currentMemoryPageSql } from '../pmbrain-adapters/memory-projections.ts';

export function documentChunkManifest(chunks:Array<{chunk_index:number;chunk_text:string;chunk_source:string}>){
  const entries=chunks.map(chunk=>`${chunk.chunk_index}:${createHash('md5').update(chunk.chunk_text).digest('hex')}:${chunk.chunk_source}`);
  return {count:chunks.length,hash:createHash('md5').update(entries.join(',')).digest('hex')};
}

type ChunkManifest = { chunks: number; pending: number; chunk_hash: string };
const manifestSql = `SELECT count(*)::int AS chunks,
    count(*) FILTER (WHERE embedding IS NULL)::int AS pending,
    md5(COALESCE(string_agg(chunk_index::text||':'||md5(chunk_text)||':'||chunk_source,',' ORDER BY chunk_index),'')) AS chunk_hash
    FROM content_chunks`;

export async function readDocumentChunkManifest(engine: Pick<BrainEngine, 'executeRaw'>, pageId: number) {
  const [state] = await engine.executeRaw<ChunkManifest>(`${manifestSql} WHERE page_id=$1`, [pageId]);
  return state;
}

export async function readSyncPageManifest(engine: Pick<BrainEngine, 'executeRaw'>, slug: string, sourceId: string) {
  const [row] = await engine.executeRaw<ChunkManifest & { content_hash: string; source_path: string | null; chunker_version: number; hasBody: boolean }>(
    `SELECT p.content_hash,p.source_path,p.chunker_version,octet_length(p.compiled_truth)>0 AS "hasBody",m.*
     FROM pages p CROSS JOIN LATERAL (${manifestSql} WHERE page_id=p.id) m
     WHERE p.slug=$1 AND p.source_id=$2 AND p.deleted_at IS NULL
       ${slug.startsWith('conversations/pmbrain/') ? 'AND ' + currentMemoryPageSql('p') : ''}`, [slug, sourceId]);
  return row;
}
