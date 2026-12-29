export type BudgetEvidence = {
  amount_yuan: number;
  status: 'proposal' | 'confirmed' | 'unverified';
  conflict?: true;
};

export function budgetEvidence(preview: string, name: string): BudgetEvidence | undefined {
  if (preview.length >= 160 || /[?？]|撤销|撤回|作废|已废止|已取消|失效/.test(preview)) return;
  const sentences = preview.split(/[。！？；\n]/u).filter(line => line.includes(name) && line.includes('预算'));
  if (sentences.length !== 1) return;
  const sentence = sentences[0]!;
  const amounts = [...sentence.matchAll(/(\d+(?:\.\d+)?)\s*(亿|万)?元/g)];
  if (amounts.length !== 1 || /\d[,，]\d|美元|港元|欧元|日元|约|左右|不超过|上限|下限|追加|增加|减少|分项|首期|年度|每年|至|~|～|[+-]\d/.test(sentence)) return;
  const amount = amounts[0]!;
  if (sentence.indexOf('预算') > amount.index!) return;
  const yuan = Number(amount[1]) * (amount[2] === '亿' ? 1e8 : amount[2] === '万' ? 1e4 : 1);
  if (!Number.isSafeInteger(yuan) || yuan <= 0) return;
  const proposal = /建议|拟|讨论|草案|方案待|待批|暂定|尚未|未获|提议|计划|预估|预计|申请|待确认/.test(sentence);
  const before = sentence.slice(0, sentence.indexOf(name)).trim();
  const after = sentence.slice(sentence.indexOf(name) + name.length, amount.index).replace(/\s+/g, '');
  const confirmed = !before && !sentence.slice(amount.index! + amount[0].length).trim()
    && /^(?:项目)?(?:的)?(?:(?:最终确认|正式批准|已批准|批复|正式确认|审议通过)(?:的)?(?:总)?预算|(?:总)?预算(?:最终确认|正式批准|已批准|批复|正式确认|审议通过))(?:为|是|调整为|[:：])?$/.test(after);
  return { amount_yuan: yuan, status: proposal ? 'proposal' : confirmed ? 'confirmed' : 'unverified' };
}

export function markBudgetConflicts(rows: Array<{project_slug: string; budget?: BudgetEvidence}>) {
  for (const row of rows) {
    const budget = row.budget;
    if (budget?.status !== 'confirmed') continue;
    if (rows.some(other => other.project_slug === row.project_slug && other.budget?.status === 'confirmed'
      && other.budget.amount_yuan !== budget.amount_yuan)) budget.conflict = true;
  }
}
