export interface ProjectClaim {
  field: string;
  value: string;
  previous?: string;
  superseded_by?: string;
  conflict?: true;
}

interface ClaimSource {
  project_slug: string;
  slug: string;
  date: string;
  date_source: string;
  claims: ProjectClaim[];
}

function calendarValue(raw: string): string | undefined {
  const match = raw.match(/^(\d{4})(?:年|[-/])(\d{1,2})(?:月|[-/])(\d{1,2})日?(?:\s*(\d{1,2})[:：](\d{2}))?$/);
  if (!match) return;
  const [, year, month, day, hour, minute] = match;
  const iso = [year, month!.padStart(2,'0'), day!.padStart(2,'0')].join('-');
  const date = new Date(iso+'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0,10) !== iso) return;
  if (!hour) return iso;
  if (Number(hour)>23 || Number(minute)>59) return;
  return iso+' '+hour.padStart(2,'0')+':'+minute;
}

const statuses = new Map([
  ['立项','已立项'],['启动','已启动'],['进行中','进行中'],['推进中','进行中'],
  ['暂停','暂停'],['延期','延期'],['终止','终止'],['取消','取消'],
  ['完成','完成'],['结项','结项'],['验收中','验收中'],['上线','上线'],['待验收','待验收'],
]);

function normalize(field: string, raw: string): string | undefined {
  const value = raw.trim();
  if (field.endsWith('日期')) return calendarValue(value);
  if (field.endsWith('负责人')) {
    if (/不|尚|未|拟|等人|待定|待确认|暂无|另定|暂由|取消|空缺|团队|部门|公司|原定|候选|及|和|或|吗|离职|待选|待任命/.test(value)) return;
    if (/^(?:另行|后续|稍后|另作|另择|另日|再行|择日)(?:通知|安排|确定|公布|指定|决定|任命|确认|选定)$/.test(value)) return;
    if (/负责|辞职|代理|待公布|暂缺|待安排|已确定|待分配|待指定|待选定|待通知|待补充|待落实|^未知$|^(?:tbd|unknown|none|null|tbc)$/i.test(value)) return;
    return /^(?:\p{Script=Han}{2,4}|[A-Za-z][A-Za-z.-]{1,24})$/u.test(value) ? value : undefined;
  }
  if (field === '项目状态') return statuses.get(value.replace(/^已/, ''));
  if (field.endsWith('决策')) {
    const action = value.match(/^(按期|延期|推迟|暂停|取消|恢复|启动|停止|继续)(上线|交付|验收|采购|发布)$/);
    if (!action || action[2]+'决策' !== field) return;
    return value.replace(/^推迟/, '延期');
  }
  const option = value.match(/^(?:方案\s*([A-Za-z0-9甲乙丙丁一二三四]{1,8})|([A-Za-z0-9甲乙丙丁一二三四]{1,8})\s*方案)$/);
  return option ? '方案'+(option[1] ?? option[2])!.toUpperCase() : undefined;
}

function parseClause(clause: string): ProjectClaim | undefined {
  const owner = clause.match(/^由(.+?)负责$/);
  if (owner) clause = '负责人为'+owner[1];
  const action = clause.match(/^(?:正式|最终)?(?:决定|决策[:：]?)(按期|延期|推迟|暂停|取消|恢复|启动|停止|继续)(上线|交付|验收|采购|发布)$/);
  if (action) clause = action[2]+'决策为'+action[1]+action[2];
  const match = clause.match(/^(?:正式|最终)?(?:确认|明确)?(技术负责人|业务负责人|交付负责人|负责人|上线决策|交付决策|验收决策|采购决策|发布决策|验收|上线|交付|开工|启动|完工|截止|投产|发布|状态|决策|决定|方案)(.*)$/);
  if (!match) return;
  const key = match[1]!;
  let rest = match[2]!.trim();
  let field: string;
  if (/^(决定|决策|方案)$/.test(key)) {
    field = '方案';
    rest = rest.replace(/^(?:正式)?(?:采用|选用|选择)/, '');
  } else if (key === '状态') field = '项目状态';
  else if (key.endsWith('负责人') || key.endsWith('决策')) {
    if (!/^(?:从|由|确定为|调整为|变更为|改为|为|是|[:：])/.test(rest)) return;
    field = key;
  } else {
    field = key+'日期';
    rest = rest.replace(/^(?:日期|时间|日)/,'');
  }
  rest = rest.trimStart().replace(/^[:：]\s*(?=从|由)/, '');
  const change = rest.match(/^(?:从|由)\s*(.+?)\s*(?:正式)?(?:调整为|变更为|改为|改至|推迟至|提前至|改用|更换为)\s*(.+)$/);
  const previous = change ? normalize(field, change[1]!) : undefined;
  if (change && !previous) return;
  if (!change && /^(从|由)/.test(rest)) return;
  const value = normalize(field, change ? change[2]! : rest.replace(/^(?:确定为|定为|定于|调整为|变更为|改为|改至|为|是|[:：])/,''));
  if (!value) return;
  return previous && previous !== value ? {field,value,previous} : {field,value};
}

export function pendingDecision(text: string): boolean {
  return /仅供讨论|仅为建议|尚未批准|未获批准|未批准|待审批|待批准|仍需审批|待确认|草案|尚未通过|未通过审批|待审议/.test(text);
}

function parseGroup(body: string, name: string) {
  const claims: ProjectClaim[] = [];
  let budget: string | undefined;
  for (const part of body.split(/\s*[,，;；\n]\s*/u)) {
    const clause = part.startsWith(name) ? part.slice(name.length).trim() : part;
    if (/^(?:(?:最终确认|正式批准|已批准|批复|正式确认|审议通过)(?:的)?)?总?预算(?:为|是|[:：])?\s*\d+(?:\.\d+)?\s*[亿万]?元$/.test(clause)) {
      if (budget) return;
      budget = clause;
      continue;
    }
    const claim = parseClause(clause);
    if (!claim) return;
    claims.push(claim);
  }
  return {claims, budget};
}

export function projectGroup(sentence: string, name: string) {
  const text = sentence.trim().replace(/[。！!]$/, '');
  if (!text.startsWith(name)) return;
  const body = text.slice(name.length).trim().replace(/^(?:项目)?(?:的)?(?:当前)?[:：]?\s*/, '');
  return parseGroup(body, name);
}

export function projectClaims(preview: string, name: string, truncated = false): ProjectClaim[] {
  if (!name || pendingDecision(preview) || /撤回|撤销|作废|失效|废止/.test(preview)) return [];
  const sentences = preview.split(/(?<=[。！？!?])|\n[^\S\n]*\n/u);
  if (truncated) sentences.pop();
  const claims: ProjectClaim[] = [];
  for (const sentence of sentences) {
    if (/[?？]/.test(sentence)) continue;
    const group = projectGroup(sentence, name);
    if (group) claims.push(...group.claims);
  }
  return claims;
}

export function reconcileProjectClaims(rows: ClaimSource[]): void {
  const groups = new Map<string, Array<{row: ClaimSource; claim: ProjectClaim}>>();
  for (const row of rows) {
    for (const claim of row.claims) {
      delete claim.superseded_by;
      delete claim.conflict;
      const key = JSON.stringify([row.project_slug, claim.field]);
      const items = groups.get(key) ?? [];
      items.push({row,claim});
      groups.set(key,items);
    }
  }
  const dated = (row: ClaimSource) => ['date','published','event_date','effective_date','filename'].includes(row.date_source);
  for (const items of groups.values()) {
    items.sort((a,b) => a.row.date.localeCompare(b.row.date) || a.row.slug.localeCompare(b.row.slug));
    for (const {row,claim} of items) {
      if (!claim.previous || !dated(row)) continue;
      for (const old of items) {
        if (old.claim.value === claim.previous && dated(old.row) && old.row.date.slice(0,10) < row.date.slice(0,10)) {
          old.claim.superseded_by ??= row.slug;
        }
      }
    }
    const active = items.filter(item => !item.claim.superseded_by);
    for (const {claim} of active) {
      if (active.some(({claim: other}) => {
        if (other.value === claim.value) return false;
        if (!claim.field.endsWith('日期')) return true;
        return other.value.slice(0,10) !== claim.value.slice(0,10)
          || (claim.value.length > 10 && other.value.length > 10);
      })) claim.conflict = true;
    }
  }
}

export function changeLabels(claims: ProjectClaim[]): string[] {
  return [...new Set(claims.flatMap(claim => {
    if (claim.superseded_by) return [claim.field+'已替代'];
    if (claim.conflict) return [claim.field+'冲突'];
    if (claim.previous) return [claim.field+'变更'];
    return [];
  }))];
}
