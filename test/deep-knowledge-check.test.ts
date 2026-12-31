import { expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
import { autoFixFrontmatter } from '../src/core/brain-writer.ts';
import { runLintCore } from '../src/commands/lint.ts';
import { runPhaseLint, runPhaseBacklinks } from '../src/core/cycle.ts';
import { summarizeDeepStage } from '../shared/deep-organize-progress.ts';

test('合法 YAML 注释、块文本与真正缺少结束符的文档分别判断', () => {
  for (const indent of [0, 1, 2, 4, 8]) for (const eol of ['\n','\r\n']) {
    const md = ['---','type: note','title: title',' '.repeat(indent)+'# YAML comment','description: |','  # literal','---','# heading'].join(eol);
    expect(parseMarkdown(md,'x.md',{validate:true}).errors).toEqual([]);
    expect(autoFixFrontmatter(md).content).toBe(md);
    expect(parseMarkdown(md.replace(eol+'---'+eol,eol),'x.md',{validate:true}).errors?.some(e=>e.code==='MISSING_CLOSE')).toBe(true);
  }
});

test('生成的成果沿用真实创建时间且保留显式日期，普通页面不补写', () => {
  const page:any={type:'note',title:'x',created_at:new Date('2024-03-01T06:00:00Z'),frontmatter:{}};
  for(const flags of [{dream_generated:true},{ingested_via:'mcp:put_page'},{ingested_via:'put_page'}]){
    expect(serializePageToMarkdown(page,[],{frontmatterOverrides:flags})).toContain('created:');
    expect(serializePageToMarkdown({...page,frontmatter:{created:'2020-01-01'}},[],{frontmatterOverrides:flags})).toContain('2020-01-01');
  }
  expect(serializePageToMarkdown(page,[])).not.toContain('created:');
});

test('只读检查按来源分开复用，建议不阻断，真实问题保留位置，手动严格检查保留',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'pmbrain-check-'));
  const target=join(dir,'source'),cache=join(dir,'cache');
  try{
    mkdirSync(join(target,'node_modules','dep'),{recursive:true});
    writeFileSync(join(target,'node_modules','dep','x.md'),'BAD\0');
    const note=join(target,'note.md');
    writeFileSync(note,'# 普通资料');
    writeFileSync(join(target,'generated.md'),'---\ntype: project\ntitle: A\ndream_generated: true\n---\n内容');
    const scan=(sourceId='one')=>runLintCore({target,contentSanity:{},dryRun:true,deepAudit:{sourceId,cacheDir:cache}});
    const first=await scan();
    expect(first).toMatchObject({pages_scanned:2,total_issues:1,audit:{blocking_pages:0,suggestions:1,reused:0}});
    expect((await scan()).audit?.reused).toBe(2);
    expect((await scan('two')).audit?.reused).toBe(0);
    expect((await runLintCore({target,contentSanity:{},dryRun:true})).pages_scanned).toBe(3);
    const phase=()=>runPhaseLint(target,true,undefined,undefined,undefined,{sourceId:'one',cacheDir:cache,contentSanity:{}});
    expect(summarizeDeepStage('check',[await phase()]).status).toBe('completed');
    for(const count of [1,3,100]){
      const bad='第一行\n文'+ '\0'.repeat(count);
      writeFileSync(note,bad);
      const result=await phase();
      const view=summarizeDeepStage('check',[result]);
      expect(view.status).toBe('partial');
      expect(view.detail).toContain('note.md');
      expect(view.detail).toContain('空字节');
      expect(view.detail).toContain('第 2 行');
      expect(readFileSync(note,'utf8')).toBe(bad);
      expect((await scan()).audit?.blocking_pages).toBe(1);
    }
    for(const f of readdirSync(cache))writeFileSync(join(cache,f),'{}');
    expect((await scan()).audit?.blocking_pages).toBe(1);
    writeFileSync(note,'# 已恢复');
    expect((await scan()).audit?.blocking_pages).toBe(0);
    expect((await runPhaseBacklinks(target,false,undefined,undefined,true)).status).toBe('ok');
  }finally{rmSync(dir,{recursive:true,force:true})}
});

test('写入保护允许来源内的多级路径，拒绝同前缀邻居目录和目录跳转', async()=>{
  const {writeBrainPage} = await import('../src/core/brain-writer.ts');
  const {symlinkSync,existsSync}=await import('node:fs');
  const root=mkdtempSync(join(tmpdir(),'pmbrain-writer-'));
  const sourcePath=join(root,'source'), other=join(root,'source-old');
  try{
    mkdirSync(sourcePath);mkdirSync(other);
    symlinkSync(other,join(sourcePath,'jump'),process.platform==='win32'?'junction':'dir');
    for(const n of [0,1,3,6]){
      const parts=Array(n).fill('目录');
      const inside=join(sourcePath,...parts,'note.md');
      writeBrainPage(inside,'# note',{sourcePath});
      expect(readFileSync(inside,'utf8')).toBe('# note');
      for(const dir of [other,join(sourcePath,'jump')]){
        const outside=join(dir,...parts,'note.md');
        expect(()=>writeBrainPage(outside,'bad',{sourcePath})).toThrow();
        expect(existsSync(outside)).toBe(false);
      }
    }
  }finally{rmSync(root,{recursive:true,force:true})}
});

test('普通内容保留真正损坏的 YAML 与整页围栏，教程内示例不当作整页围栏', async()=>{
  const {lintContent}=await import('../src/commands/lint.ts');
  for(const eol of ['\n','\r\n']){
    const rules=(s:string)=>lintContent(s.replaceAll('\n',eol),'doc.md',{deepCheck:true}).map(i=>i.rule);
    const sample=['```markdown','# example','```'].join('\n');
    expect(rules(sample)).toContain('code-fence-wrap');
    expect(rules('教程\n'+sample)).not.toContain('code-fence-wrap');
    expect(rules('---\ntitle: [broken\n---\ntext')).toContain('frontmatter-yaml-parse');
    expect(rules('---\ntitle: hello\n# title\ntext')).toContain('frontmatter-missing-close');
  }
});
