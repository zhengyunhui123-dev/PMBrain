import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gbrainPath } from '../core/config.ts';
import { VERSION } from '../version.ts';
import type { LintContentOpts, LintIssue } from './lint.ts';

export type DeepAuditOptions = { sourceId: string; cacheDir?: string; contentSanity?: LintContentOpts['contentSanity'] };
type Finding = Pick<LintIssue,'line'|'rule'>;
type Entry = { counts: Record<string,number>; first?: Finding; total: number };
const blocking: Record<string,string> = {
  'frontmatter-null-bytes':'含空字节，请核对原文编码或从历史版本恢复',
  'frontmatter-missing-close':'文件头未正确闭合，请检查 ---',
  'frontmatter-yaml-parse':'文件头 YAML 无法解析',
  'frontmatter-nested-quotes':'文件头引号嵌套错误',
  'read-error':'无法读取，请检查权限和文件占用',
};
const digest = (value:string) => createHash('sha256').update(value).digest('hex');

export class DeepLintAudit {
  private readonly path: string;
  private readonly salt: string;
  private previous: Record<string,Entry> = {};
  private next: Record<string,Entry> = {};
  private readonly report = {
    blocking_pages:0, suggestions:0, reused:0, deferred:0, examples:[] as string[],
    rules:{} as Record<string,number>, cache_saved:false,
  };
  constructor(root:string, private options: DeepAuditOptions, sanity:LintContentOpts['contentSanity']) {
    const scope = digest(JSON.stringify([resolve(root),options.sourceId]));
    this.path = join(options.cacheDir ?? gbrainPath('cache','deep-lint'),scope+'.json');
    this.salt = digest(JSON.stringify([VERSION,scope,sanity]));
    try {
      const cached = JSON.parse(readFileSync(this.path,'utf8'));
      if (cached.salt === this.salt && cached.digest === digest(JSON.stringify(cached.entries))) this.previous = cached.entries;
    } catch {}
  }
  defer() { this.report.deferred++; }
  unreadable(file:string) {
    this.record(file,{counts:{'read-error':1},total:1,first:{rule:'read-error',line:0}});
  }
  inspect(file:string, text:string, lint:()=>LintIssue[]):number {
    const key = digest(JSON.stringify([file,digest(text)]));
    let entry = this.previous[key];
    if (entry) this.report.reused++;
    else {
      const issues = lint();
      entry = { counts:{}, total:issues.length };
      for (const {rule,line} of issues) {
        entry.counts[rule] = (entry.counts[rule] ?? 0)+1;
        if (blocking[rule] && !entry.first) entry.first = {rule,line};
      }
    }
    this.next[key] = entry;
    this.record(file,entry);
    return entry.total;
  }
  private record(file:string, entry:Entry) {
    for (const [rule,n] of Object.entries(entry.counts)) {
      this.report.rules[rule] = (this.report.rules[rule] ?? 0)+n;
      if (!blocking[rule]) this.report.suggestions+=n;
    }
    if (!entry.first) return;
    this.report.blocking_pages++;
    const {line,rule}=entry.first;
    if (this.report.examples.length < 6) this.report.examples.push(
      `${this.options.sourceId}/${file.replaceAll('\\','/')}${line ? ' 第 '+line+' 行' : ''}，${blocking[rule]}`
    );
  }
  finish() {
    const temp = this.path+'.'+randomUUID()+'.tmp';
    try {
      mkdirSync(dirname(this.path),{recursive:true});
      const entries=this.next;
      writeFileSync(temp,JSON.stringify({salt:this.salt,digest:digest(JSON.stringify(entries)),entries}),{flag:'wx',mode:0o600});
      renameSync(temp,this.path);
      this.report.cache_saved=true;
    } catch {
      try { unlinkSync(temp); } catch {}
    }
    return this.report;
  }
}
