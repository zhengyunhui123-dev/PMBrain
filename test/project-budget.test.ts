import { expect, test } from 'bun:test';
import { budgetEvidence, markBudgetConflicts } from '../src/core/mentions/project-budget.ts';

test('预算只在金额明确且同项目有不同确认记录时提示冲突',()=>{
  for(const n of [1,25,85,1000]){
    const parse=(body:string)=>budgetEvidence('星图'+body,'星图');
    const first=parse('已批准预算'+n+'万元。');
    expect(first).toMatchObject({status:'confirmed',amount_yuan:n*10000});
    const rows=[first,parse('正式确认预算'+n*10000+'元。'),parse('拟批准预算'+(n+1)+'万元。')]
      .map(budget=>({project_slug:'star',budget}));
    rows.push({project_slug:'other',budget:parse('最终确认预算'+(n+1)+'万元。')});
    markBudgetConflicts(rows);
    expect(rows.every(row=>!row.budget?.conflict)).toBe(true);
    rows.push({project_slug:'star',budget:parse('正式批准预算'+(n+1)+'万元。')});
    markBudgetConflicts(rows);
    expect(rows.map(row=>!!row.budget?.conflict)).toEqual([true,true,false,false,true]);
  }
});

test('含否定、问句、撤回、截断或多金额的句子不能自动判为确认',()=>{
  for (const text of ['已批准预算85万元吗？','正式批准预算85万元？','预计正式批准预算85万元。','没有正式批准预算85万元。',
    '已批准预算85万元，现已撤回。','正式批准预算85万元至90万元。','已批准预算85万元，北斗项目另计。',
    '已批准预算85万元。该决定已撤销。','正式批准预算85万元，'+'说明'.repeat(90),'已批准预算85万元，但还在讨论。',
    '已批准年度预算85万元。','已批准预算约85万元。','已批准预算85万元，实际为采购费用。']){
    expect(budgetEvidence('星图'+text,'星图')?.status,text).not.toBe('confirmed');
  }
});
