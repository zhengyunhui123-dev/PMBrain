import { expect, test } from 'bun:test';
import fc from 'fast-check';
import type { BrainEngine } from '../src/core/engine.ts';
import { budgetEvidence } from '../src/core/mentions/project-budget.ts';
import { projectClaims, reconcileProjectClaims } from '../src/core/mentions/project-changes.ts';
import { newerProjectMentions } from '../src/core/mentions/referrers.ts';

const options = {seed: 167782, numRuns: 100};
const name = '云帆项目';
const separator = fc.constantFrom('，', ',', '；', ';', '\n');

test('限定语在金额前后或另起一句均不能确认预算', () => {
  fc.assert(fc.property(fc.constantFrom('仅为草案','尚未批准','待审批','仍需审批','待确认','仅供讨论','未获批准'),
    fc.constantFrom('。','；','\n','！'), fc.integer({min:1,max:999}), (note, sep, amount) => {
      const body = name+'正式批准预算为'+amount+'万元';
      expect(budgetEvidence(body,name)?.status).toBe('confirmed');
      for (const text of [body+sep+note+'。',note+sep+body+'。'])
        expect(budgetEvidence(text,name)?.status).not.toBe('confirmed');
    }), options);
});

test('独立的草案标题不能在截取项目预览时丢失', async () => {
  for (const heading of ['草案','## 待审批','仅供讨论']) {
    const body = heading+'\n'+name+'正式批准预算为100万元。';
    const engine = {getConfig:async()=>null, executeRaw:async()=>[
      {project_slug:name,project_title:name,slug:'draft',linked:true,body},
    ]} as unknown as BrainEngine;
    const rows = await newerProjectMentions(engine,'test',[name]);
    expect(rows[0]?.budget?.status).toBe('proposal');
    expect(rows[0]?.preview).toContain(heading.replace(/^## /,''));
  }
});

test('人员安排占位语不能替代原负责人', () => {
  fc.assert(fc.property(fc.constantFrom('负责人','技术负责人','交付负责人','业务负责人'),
    fc.constantFrom('另行','后续','稍后','另作'),fc.constantFrom('通知','安排','确定','公布'),(role, prefix, action) => {
      const row = (day:string, tail:string) => ({project_slug:name,slug:day,date:'2026-12-'+day,date_source:'date',
        claims:projectClaims(name+role+tail,name)});
      const old = row('10','为张三');
      const next = row('11','由张三改为'+prefix+action);
      reconcileProjectClaims([next,old]);
      expect(old.claims).toEqual([{field:role,value:'张三'}]);
      expect(next.claims).toEqual([]);
    }), options);
});

test('共享纪要按项目与资料成对去重，顺序和重复行不影响归属', async () => {
  await fc.assert(fc.asyncProperty(fc.shuffledSubarray([name,'星河项目','北斗项目'],{minLength:2}),
    fc.boolean(),async (names,reverse) => {
      const owners = ['张三','李四','王五'];
      const body = names.map((n,i)=>n+'负责人为'+owners[i]+'。').join('');
      const rows = names.map(n=>({project_slug:n,project_title:n,slug:'shared',linked:true,body}));
      if (reverse) rows.reverse();
      let reads = 0;
      const engine = {getConfig:async()=>null,executeRaw:async()=>{reads++;return [...rows,...rows]}} as unknown as BrainEngine;
      const result = await newerProjectMentions(engine,'test',names);
      expect(reads).toBe(1);
      expect(result).toHaveLength(names.length);
      for (const [i,n] of names.entries())
        expect(result.find(r=>r.project_slug===n)?.claims).toEqual([{field:'负责人',value:owners[i]}]);
    }),options);
});

test('并列金额位置和分隔符不改变其他字段，限定语仍阻止替代', () => {
  fc.assert(fc.property(separator,fc.shuffledSubarray(['负责人为张三','状态为进行中','预算为100万元'],{minLength:3}),
    (sep,parts) => {
      const body = name+parts.join(sep);
      expect(projectClaims(body,name)).toEqual(parts.flatMap(p=>projectClaims(name+p,name)));
      expect(budgetEvidence(body,name)?.amount_yuan).toBe(1000000);
      expect(projectClaims(body+sep+'待确认',name)).toEqual([]);
      expect(budgetEvidence(name+'正式批准预算为100万元'+sep+'预算为90万元',name)).toBeUndefined();
      expect(projectClaims(body.replace('预算为100万元','预算待确认'),name)).toEqual([]);
    }),options);
});

test('万元、亿元换算精确到整元，拒绝非整元和超安全范围金额', () => {
  const parse = (value:string) => budgetEvidence(name+'正式批准预算为'+value+'元。',name);
  expect(parse('1.15亿')?.amount_yuan).toBe(115000000);
  fc.assert(fc.property(fc.integer({min:1,max:2000000000}),fc.constantFrom(4,8),(yuan,scale) => {
    const digits = String(yuan).padStart(scale+1,'0');
    const unit = scale===4?'万':'亿';
    const amount = digits.slice(0,-scale)+'.'+digits.slice(-scale);
    expect(parse(amount+unit)).toEqual(parse(String(yuan)));
    expect(parse(amount+'01'+unit)).toBeUndefined();
  }),options);
  expect(parse('9007199254740992')).toBeUndefined();
  expect(parse('9007199254740991.1')).toBeUndefined();
});
