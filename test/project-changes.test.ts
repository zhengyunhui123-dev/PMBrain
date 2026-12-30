import {expect,test} from 'bun:test';
import {projectClaims, reconcileProjectClaims} from '../src/core/mentions/project-changes.ts';

const row=(text:string,day:number,project='云帆项目',dateSource='date')=>({
  slug:'note-'+day,project_slug:project,date:`2026-12-${day}T00:00:00Z`,date_source:dateSource,
  claims:projectClaims(project+text,project),
});

test('同义写法和不同事项不会误报，时间按实际日历校验',()=>{
  for(const [a,b] of [
    ['验收时间为2028年2月29日','验收日期为2028-02-29'],
    ['上线日期为2027-01-02','验收日期为2027-01-10'],
    ['技术负责人是李四','负责人：张三'],
    ['状态为已暂停','项目状态：暂停'],
    ['决定采用方案A','决定采用A方案'],
    ['交付时间为2027/1/2 9:05','交付日期为2027-01-02 09:05'],
  ] as const){
    const rows=[row(a,10),row(b,11),row('负责人为王五',12,'其他项目')];
    reconcileProjectClaims(rows);
    for(const record of rows){
      expect(record.claims).toHaveLength(1);
      expect(record.claims[0]?.conflict).toBeUndefined();
    }
  }
  for(const invalid of ['2027年2月29日','2027年4月31日','明天','下周三','2026-12-10 24:99'])
    expect(row('验收日期为'+invalid,10).claims).toEqual([]);
});

test('不把假设、撤回、提案、问题、跨项目表述和截断识别为确认',()=>{
  for(const text of ['负责人为待确认','负责人为张三吗？','负责人为张三，尚未批准。','负责人为张三。该决定已撤回。','负责人为张三或李四','状态可能为暂停','建议采用方案A','决定不采用方案A','决定采用方案A还是方案B？','负责人为张三，另一个项目负责人为李四。','负责人为张三，仅供讨论','拟定验收日期为2027年1月1日'])
    expect(row(text,10).claims,text).toEqual([]);
  expect(projectClaims('云帆项目负责人为李四','云帆项目',true)).toEqual([]);
});

test('变更链按明确旧值逐步替代，碰到无可靠先后、分叉及无关旧值保留冲突',()=>{
  for(const reverse of [false,true]){
    const a=row('负责人为张三',10),b=row('负责人由张三变更为李四',11),c=row('负责人由李四调整为王五',12);
    const rows=[a,b,c];
    reconcileProjectClaims(reverse?rows.reverse():rows);
    expect(a.claims[0]?.superseded_by).toBe(b.slug);
    expect(b.claims[0]?.superseded_by).toBe(c.slug);
    expect(c.claims[0]?.conflict).toBeUndefined();
  }
  for(const [day,source,prior] of [[10,'date','张三'],[11,'updated_at','张三'],[11,'fallback','张三'],[11,'date','赵六']] as const){
    const rows=[row('负责人为张三',10),row('负责人由'+prior+'改为李四',day,'云帆项目',source)];
    reconcileProjectClaims(rows);
    expect(rows.every(r=>r.claims[0]?.conflict)).toBe(true);
  }
  const fork=[row('负责人为张三',10),row('负责人由张三改为李四',11),row('负责人由张三改为王五',12)];
  reconcileProjectClaims(fork);
  expect(fork.slice(1).every(r=>r.claims[0]?.conflict)).toBe(true);
});

test('否定和人事描述不是姓名，角色与决策事项分开比较',()=>{
  for(const phrase of ['负责人不是张三','负责人已离职','负责人拟为李四','负责人未确定','负责人为张三等人','负责人为尚未决定','负责人为候选人','负责人可能为李四'])
    expect(row(phrase,10).claims,phrase).toEqual([]);
  const records=['由张三负责','交付负责人为李四','决定按期上线','决定延期上线','决定暂停采购'].map((text,i)=>row(text,10+i));
  reconcileProjectClaims(records);
  expect(records.map(r=>r.claims[0]?.field)).toEqual(['负责人','交付负责人','上线决策','上线决策','采购决策']);
  expect(records.map(r=>!!r.claims[0]?.conflict)).toEqual([false,false,true,true,false]);
  records.push(row('上线决策由按期上线改为延期上线',18));
  reconcileProjectClaims(records);
  expect(records[2]!.claims[0]?.superseded_by).toBe('note-18');
  expect(records.every(record=>!record.claims[0]?.conflict)).toBe(true);
});

test('只精确到日的计划与同日具体时间相容，两个不同钟点需要核对',()=>{
  const rows=['2027-02-01','2027年2月1日 09:30','2027-02-01 10:00'].map((v,i)=>row('上线时间为'+v,10+i));
  reconcileProjectClaims(rows.slice(0,2));
  expect(rows[0]?.claims[0]?.conflict).toBeUndefined();
  expect(rows[1]?.claims[0]?.conflict).toBeUndefined();
  reconcileProjectClaims(rows);
  expect(rows.map(r=>!!r.claims[0]?.conflict)).toEqual([false,true,true]);
});

test('同项目并列字段与逐句声明等价，疑问只排除所在问句',()=>{
  const name='云帆项目';
  const fields=['负责人为张三','验收日期为2027-01-05','状态为进行中','决定采用方案A'];
  for(const sep of ['，',', ','；',';','\n']){
    for(let i=0;i<fields.length;i++){
      const parts=fields.slice(i).concat(fields.slice(0,i));
      const expected=parts.flatMap(p=>projectClaims(name+p,name));
      expect(projectClaims(name+'：'+parts.join(sep)+'。预算多少？',name),sep+i).toEqual(expected);
      expect(projectClaims(name+'：'+parts.join(sep)+'？',name)).toEqual([]);
    }
  }
  expect(projectClaims(name+'负责人为张三。'+name+'状态为暂停？',name)).toEqual([{field:'负责人',value:'张三'}]);
  for(const tail of ['另一项目负责人为李四','仍需审批','待确认','如无异议','并非最终结果'])
    expect(projectClaims(name+'负责人为张三，'+tail,name)).toEqual([]);
});

test('人员描述、占位符和变更中的未定人选不能替代已确认负责人',()=>{
  for(const who of ['张三负责','张三辞职','已确定','空缺中','TBD','unknown','待公布','暂缺','张三代理','原负责人','负责人','待安排']){
    for(const prefix of ['负责人为','负责人由李四变更为','技术负责人：'])
      expect(row(prefix+who,11).claims,prefix+who).toEqual([]);
  }
});

test('变更字段兼容常见纪要格式和冒号，不能跳过提案限定',()=>{
  for(const sep of ['：',': ',' ']){
    const clauses=['负责人由张三改为李四','验收时间从2027-01-05推迟至2027-01-06','方案由方案A改用方案B','状态由进行中改为暂停'];
    for(const clause of clauses){
      const labeled=clause.replace(/由|从/,v=>sep+v);
      expect(row(labeled,11).claims,labeled).toEqual(row(clause,11).claims);
      expect(row('建议'+labeled,11).claims).toEqual([]);
    }
  }
});

test('不跨项目或段落借用项目名，变更遇到限定语不能替代原件',()=>{
  for(const sep of ['，','；','\n']){
    const old=row('负责人为张三',10);
    const change=row('负责人由张三改为李四'+sep+'待确认',11);
    reconcileProjectClaims([old,change]);
    expect(old.claims[0]?.superseded_by).toBeUndefined();
    expect(change.claims).toEqual([]);
  }
  for(const gap of ['\n\n','\n  \n','\r\n\r\n']){
    expect(row('负责人为张三'+gap+'状态为暂停',11).claims).toEqual([{field:'负责人',value:'张三'}]);
  }
});
