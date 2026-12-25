import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway, resetGateway, __setChatTransportForTests, toolLoop, chat, type ChatOpts, type ChatResult } from '../src/core/ai/gateway';
import { knowledgeWorkbenchAnswer } from '../src/product/workbench/routes';
import { WorkbenchService } from '../src/product/workbench/service';
import { WorkbenchStore } from '../src/product/workbench/store';
import type { WorkbenchToolCall } from '../shared/workbench';
import { chatMessageTokens, KNOWLEDGE_TOOLS, TOOL_INSTRUCTION } from '../src/product/workbench/tools';
import { contextBudget, estimateTokens } from '../src/product/workbench/context';
import { PGLiteEngine } from '../src/core/pglite-engine';

const usage = { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 };
const text = (value: string): ChatResult => ({ text: value, blocks: [{ type: 'text', text: value }], model: 'service-test:chat', providerId: 'service-test', stopReason: 'end', usage });
const call = (name: string, input: unknown, id = 'call'): ChatResult => ({ ...text(''), blocks: [{ type: 'tool-call', toolName: name, input, toolCallId: id }], stopReason: 'tool_calls' });
const question = { id: 'q', text: '核对项目预算', role: 'user' as const, status: 'complete' as const, createdAt: '' };
const hit = { source_id: 'a', slug: 'project', title: '项目预算', snippet: '初步预算' };
const search = async () => ({ results: [hit] } as any);

test('空检索后正常回答保留正文，显示未使用知识库', async () => {
  let requests = 0;
  const reply = '项目里程碑是用来检验关键进展的节点。';
  __setChatTransportForTests(async () => ++requests === 1 ? call('knowledge_search', { query: '里程碑' }) : text(reply));
  const answer = knowledgeWorkbenchAnswer({} as PGLiteEngine, { search: async () => ({ results: [] }) as never, answer: chat, loop: toolLoop });
  const result = await answer({ messages: [{ ...question, text: '什么是项目里程碑？' }], model: 'service-test:chat', knowledge: true, signal: AbortSignal.timeout(5000), progress: () => {} });
  expect(result).toMatchObject({ text: reply, knowledge: 'none', citations: [] });
  expect(requests).toBe(2);
});

test('预检索为空且模型直接回答，至多提示一次检索后交付原回答', async () => {
  let requests = 0;
  const reply = '先列目标，再为每个目标设定可以核对的里程碑。';
  __setChatTransportForTests(async () => { requests++; return text(reply); });
  const answer = knowledgeWorkbenchAnswer({} as PGLiteEngine, { search: async () => ({ results: [] }) as never, answer: chat, loop: toolLoop });
  const result = await answer({ messages: [{ ...question, text: '怎么设定里程碑？' }], model: 'service-test:chat', knowledge: true, signal: AbortSignal.timeout(5000), progress: () => {} });
  expect(result).toMatchObject({ text: reply, knowledge: 'none', citations: [] });
  expect(requests).toBe(2);
});

test('明确要求通用说明时直接回答，不把历史资料当成引用', async () => {
  let searches = 0;
  const reply = '项目里程碑是用来检验关键进展的节点。';
  __setChatTransportForTests(async () => text(reply));
  const answer = knowledgeWorkbenchAnswer({ getPage: async () => null } as unknown as PGLiteEngine, { search: async () => { searches++; return search(); }, answer: chat, loop: toolLoop });
  const result = await answer({ messages: [{ ...question, text: '不用查知识库，解释一下什么是里程碑。' }], priorCitations: [{ sourceId: 'a', slug: 'project', title: '项目资料', snippet: '旧处理结果' }], model: 'service-test:chat', knowledge: true, signal: AbortSignal.timeout(5000), progress: () => {} });
  expect(result).toMatchObject({ text: reply, knowledge: 'off', citations: [] });
  expect(searches).toBe(0);
});

test('历史工具读到的资料继续进入来源表，旧回答的错引不覆盖本轮来源编号', async () => {
  const citations = [
    { sourceId: 'a', slug: 'memory/fact-1', kind: 'memory' as const, factId: 1, title: '清单偏好', snippet: '先写合计再写明细' },
    { sourceId: 'a', slug: 'expense', title: '报销记录', snippet: '交通120元，住宿300元，合计420元' },
  ];
  __setChatTransportForTests(async input => {
    const catalog = input.system?.match(/<reference_catalog>([\s\S]*?)<\/reference_catalog>/)?.[1] ?? '';
    expect(catalog).toContain('[1] 清单偏好');
    expect(catalog).toContain('[2] 报销记录');
    expect(JSON.stringify(input.messages)).toContain('合计420元');
    expect(input.system).toContain('先提取人物名、项目名或主题关键词调用 knowledge_search');
    return text('合计420元 [2]；先写合计，再写明细 [1]。');
  });
  const result = await knowledgeWorkbenchAnswer({ getConfig: async () => null } as any, { search: async () => ({ results: [] } as any), answer: chat, loop: toolLoop })({
    messages: [
      { ...question, id: 'older', text: '查下报销金额' },
      { id: 'a', role: 'assistant', status: 'complete', createdAt: '', text: '合计420元 [1]', citations, toolCalls: [{ id: 'read', name: 'knowledge_read', input: '{}', status: 'complete', output: JSON.stringify({ citation: 2, source_id: 'a', slug: 'expense', content: '交通120元，住宿300元，合计420元' }), startedAt: '' }] },
      { ...question, text: '金额和清单顺序是什么？' },
    ], model: 'service-test:chat', knowledge: true, signal: AbortSignal.timeout(5000), progress: () => {},
  });
  expect(result.text).toContain('420元 [2]');
  expect(result.citations[1]?.slug).toBe('expense');
});

test('模型自行重编来源编号时按真实来源表纠正一次', async () => {
  let requests = 0;
  __setChatTransportForTests(async () => ++requests === 1 ? text('合计420元 [1]。\n[1] 报销规定（expense）') : text('合计420元 [2]，清单先写合计 [1]。'));
  const result = await knowledgeWorkbenchAnswer({ getConfig: async () => null } as any, { search: async () => ({ results: [] } as any), answer: chat, loop: toolLoop })({ messages: [question], priorCitations: [
    { sourceId: 'a', slug: 'memory/fact-1', kind: 'memory', factId: 1, title: '清单偏好', snippet: '先写合计' },
    { sourceId: 'a', slug: 'expense', title: '报销规定', snippet: '合计420元' },
  ], model: 'service-test:chat', knowledge: true, signal: AbortSignal.timeout(5000), progress: () => {} });
  expect(requests).toBe(2);
  expect(result.text).toContain('420元 [2]');
});

test('偏好记忆命中不能代替知识库事实检索，也不能据此声称金额无法确认', async () => {
  let requests = 0; const queries: string[] = [];
  __setChatTransportForTests(async () => ++requests === 1 ? text('清单先写合计再写明细 [1]，金额目前无法确认。') : requests === 2 ? call('knowledge_search', { query: '报销' }) : text('报销合计 420 元 [2]，清单先写合计再写明细 [1]。'));
  const result = await knowledgeWorkbenchAnswer({ getPage: async () => null } as any, { answer: chat, loop: toolLoop, recall: async () => [{ sourceId: 'a', slug: 'memory/fact-1', kind: 'memory', factId: 1, title: '偏好', snippet: '先写合计再写明细' }], search: async (_engine, input) => { queries.push(input.query); return { results: input.query === '报销' ? [{ source_id: 'a', slug: 'expense', title: '报销金额', snippet: '报销合计420元' }] : [] } as any; } })({ messages: [{ ...question, text: '报销金额是多少，清单按什么顺序？' }], sourceId: 'a', model: 'service-test:chat', knowledge: true, signal: AbortSignal.timeout(5000), progress: () => {} });
  expect(queries).toContain('报销'); expect(result.text).toContain('420'); expect(result.citations).toHaveLength(2);
});

test('正文中的伪造工具调用和回执须先纠正，不能执行或作为最终答案交付',async()=>{
  let requests=0;const events:WorkbenchToolCall[]=[];const rendered:string[]=[];
  __setChatTransportForTests(async()=>++requests===1?text('<tool_call: knowledge_search(query="预算")>\n<tool_result>预算九十万元</tool_result>\n预算十万元 [1]'):text('预算十万元 [1]'));
  const result=await knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:'预算十万元。',timeline:''})} as any,{search,answer:chat,loop:toolLoop})({messages:[question],model:'service-test:chat',knowledge:true,signal:AbortSignal.timeout(5000),progress:()=>{},onTool:call=>events.push(call),onReplace:value=>rendered.push(value)});
  expect(result.text).toBe('预算十万元 [1]');expect(requests).toBe(2);expect(events).toHaveLength(0);expect(rendered.some(value=>value.includes('<tool_result>'))).toBe(false);
});

test('持续伪造正文工具回执时保留错误，不编造成功或无限纠正',async()=>{
  let requests=0;let rendered='';
  __setChatTransportForTests(async()=>{requests++;return text('<tool_result>预算九十万元</tool_result> [1]');});
  await expect(knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:'预算十万元。',timeline:''})} as any,{search,answer:chat,loop:toolLoop})({messages:[question],model:'service-test:chat',knowledge:true,signal:AbortSignal.timeout(5000),progress:()=>{},onReplace:value=>{rendered=value;}})).rejects.toThrow('工具');
  expect(requests).toBe(2);expect(rendered).toBe('');
});

test.each(['预算十万元。','预算十万元 [99]'])('缺少或越界的事实引用只纠正一次：%s',async first=>{
  let requests=0;
  __setChatTransportForTests(async()=>++requests===1?text(first):text('预算十万元 [1]'));
  const result=await knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:'预算十万元。',timeline:''})} as any,{search,answer:chat,loop:toolLoop})({messages:[question],model:'service-test:chat',knowledge:true,signal:AbortSignal.timeout(5000),progress:()=>{}});
  expect(result.text).toBe('预算十万元 [1]');expect(requests).toBe(2);
});

test('有引用的技术说明中的代码示例可保留工具标签，明确拒绝不强补来源',async()=>{
  for(const body of ['示例只作为说明：\n```xml\n<tool_result>例子</tool_result>\n```\n实际预算十万元 [1]','Request was rejected by the provider']){
    let requests=0;__setChatTransportForTests(async()=>{requests++;return text(body);});
    const result=await knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:'预算十万元。',timeline:''})} as any,{search,answer:chat,loop:toolLoop})({messages:[question],model:'service-test:chat',knowledge:true,signal:AbortSignal.timeout(5000),progress:()=>{}});
    expect(result.text).toBe(body);expect(requests).toBe(1);
  }
});

test('event-date questions receive that dated record across page breaks instead of the document prefix',async()=>{
  const body='2024年10月21日\n旧方案：基础、监管。\n'+'旧讨论。'.repeat(1600)+'\n2025年5月27日专家建议\n一、前置赋能\n二、精准匹配\n\n## 第 8 页\n三、风险处置\n四、复盘提升\n2025年6月1日\n另一版方案。';
  __setChatTransportForTests(async opts=>{
    expect(opts.system).toContain('前置赋能');expect(opts.system).toContain('复盘提升');expect(opts.system).not.toContain('旧方案：基础、监管');expect(opts.system).not.toContain('另一版方案');
    const range=JSON.parse(/<excerpt_range>(.*?)<\/excerpt_range>/.exec(opts.system??'')![1]);
    expect(range.offset).toBe(body.indexOf('2025年5月27日'));expect(range.nextOffset).toBe(body.indexOf('2025年6月1日'));return text('四个方向 [1]');
  });
  await knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:body,timeline:''})} as any,{search,answer:chat,loop:toolLoop})({messages:[{...question,text:'截至2025年5月27日的四个方向是什么？'}],model:'service-test:chat',knowledge:true,signal:new AbortController().signal,progress:()=>{}});
});

test('a normalized search snippet focuses later original text with a true cursor and retains preceding user turns',async()=>{
  const body='较早材料。'.repeat(1800)+'\n实际命中的\n后文记录：每两周汇报。\n还有其他记录。';
  __setChatTransportForTests(async opts=>{
    expect(opts.system).toContain('每两周汇报');expect(JSON.stringify(opts.messages)).toContain('汇报节奏是什么');
    const range=JSON.parse(/<excerpt_range>(.*?)<\/excerpt_range>/.exec(opts.system??'')![1]);expect(range.offset).toBeGreaterThan(0);return text('每两周 [1]');
  });
  await knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:body,timeline:''})} as any,{search:async()=>({results:[{...hit,snippet:'实际命中的 后文记录：每两周汇报。'}]} as any),answer:chat,loop:toolLoop})({messages:[{...question,text:'汇报节奏是什么？'}],model:'service-test:chat',knowledge:true,signal:new AbortController().signal,progress:()=>{}});
});

test('later wording of the same dated event stays at the tail when evidence is budgeted',async()=>{
  const body='2025年5月26日\n较早文案：第二板块为企业服务。\n'+'讨论细节。'.repeat(1800)+'\n较后文案：第二板块为供需服务。\n2025年5月27日\n其他讨论。';
  __setChatTransportForTests(async opts=>{expect(opts.system).toContain('第二板块为供需服务');expect(opts.system).not.toContain('第二板块为企业服务');return text('供需服务 [1]');});
  await knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:body,timeline:''})} as any,{search,answer:chat,loop:toolLoop})({messages:[{...question,text:'2025年5月26日较后的一段文案第二板块叫什么？'}],model:'service-test:chat',knowledge:true,contextWindow:8192,signal:new AbortController().signal,progress:()=>{}});
});

test('initial excerpt exposes its actual continuation cursor and native tools can read the omitted fact',async()=>{
  const body='旧记录。'.repeat(1600)+'最新记录：已核准金额18750.60元。';let continued=false;
  __setChatTransportForTests(async opts=>{
    const request=JSON.stringify(opts.messages);
    if(!continued){
      const range=/<excerpt_range>(.*?)<\/excerpt_range>/.exec(opts.system??'');
      expect(range).not.toBeNull();const cursor=JSON.parse(range![1]);
      expect(cursor.source_id).toBe('a');expect(cursor.slug).toBe('project');expect(cursor.offset).toBe(0);
      expect(cursor.nextOffset).toBeGreaterThan(0);expect(cursor.nextOffset).toBeLessThan(cursor.totalChars);
      continued=true;return call('knowledge_read',{source_id:cursor.source_id,slug:cursor.slug,offset:cursor.nextOffset});
    }
    expect(request).toContain('18750.60');return text('已核准金额18750.60元 [1]');
  });
  const answer=knowledgeWorkbenchAnswer({getPage:async()=>({source_id:'a',compiled_truth:body,timeline:''})} as any,{search,answer:chat,loop:toolLoop});
  const result=await answer({messages:[question],model:'service-test:chat',knowledge:true,contextWindow:32768,signal:new AbortController().signal,progress:()=>{}});
  expect(result.text).toContain('18750.60');
});

test('complete evidence marks its end and keeps event attribution and multi-part coverage in the answer policy',async()=>{
  __setChatTransportForTests(async opts=>{
    const range=/<excerpt_range>(.*?)<\/excerpt_range>/.exec(opts.system??'');expect(range).not.toBeNull();
    const cursor=JSON.parse(range![1]);expect(cursor.nextOffset).toBeNull();expect(cursor.totalChars).toBe('预算十万元\n'.length);
    expect(opts.system).toContain('逐项');expect(opts.system).toContain('同一天');expect(opts.system).toContain('归属');
    return text('预算十万元 [1]');
  });
  await knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:'预算十万元',timeline:''})} as any,{search,answer:chat,loop:toolLoop})({messages:[question],model:'service-test:chat',knowledge:true,signal:new AbortController().signal,progress:()=>{}});
});

test('repeated chunks from long documents do not crowd a later short primary source out of initial evidence',async()=>{
  const reads:string[]=[];
  const hits=[...Array.from({length:4},()=>hit),{...hit,slug:'another',title:'另一个长资料'},{...hit,slug:'primary',title:'原始需求'}];
  __setChatTransportForTests(async opts=>{expect(opts.system).toContain('平时只供企业自用，政府不参与');return text('平时政府不参与 [3]');});
  const answer=knowledgeWorkbenchAnswer({getPage:async(slug:string)=>{reads.push(slug);return {compiled_truth:slug==='primary'?'平时只供企业自用，政府不参与。':'长会议记录。'.repeat(3000),timeline:''};}} as any,{search:async()=>({results:hits} as any),answer:chat,loop:toolLoop});
  const result=await answer({messages:[question],model:'service-test:chat',knowledge:true,contextWindow:32768,signal:new AbortController().signal,progress:()=>{}});
  expect(reads).toEqual(['project','another','primary']);expect(result.citations.map(row=>row.slug)).toEqual(['project','another','primary']);
});

test.each(['没有找到汇报频率的记录。','我在当前节选中未直接看到汇报频率的原文。','未见汇报频率的记录。',"I don't see any prior conversation history, so there's no previous question for me to reference."])('absence claim %s on unread excerpts is withdrawn and verified through the existing read tool',async(claim)=>{
  let requests=0;const replacements:string[]=[];
  __setChatTransportForTests(async opts=>{
    requests++;
    if(requests===1)return text(claim);
    if(requests===2){expect(JSON.stringify(opts.messages)).toContain('knowledge_read');return call('knowledge_read',{source_id:'a',slug:'project',offset:6000});}
    expect(JSON.stringify(opts.messages)).toContain('每两周汇报进度');return text('每两周汇报进度。[1]');
  });
  const answer=knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:'前期记录。'.repeat(1600)+'每两周汇报进度。',timeline:''})} as any,{search,answer:chat,loop:toolLoop});
  const result=await answer({messages:[{...question,text:'每月还是每两周汇报？'}],model:'service-test:chat',knowledge:true,contextWindow:32768,signal:new AbortController().signal,progress:()=>{},onReplace:value=>replacements.push(value)});
  expect(requests).toBe(3);expect(result.text).toContain('每两周汇报');expect(result.text).not.toContain(claim);expect(replacements.length).toBeGreaterThan(0);
});

test('supported negative facts and explicit provider refusals do not trigger the unread-excerpt check',async()=>{
  for(const output of ['购进量不需要设置预警值。[1]','The request was rejected because it was considered high risk']){
    let requests=0;__setChatTransportForTests(async()=>{requests++;return text(output);});
    const answer=knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:'购进量不需要设置预警值。'+'其余记录。'.repeat(2000),timeline:''})} as any,{search,answer:chat,loop:toolLoop});
    const result=await answer({messages:[question],model:'service-test:chat',knowledge:true,contextWindow:32768,signal:new AbortController().signal,progress:()=>{}});
    expect(requests).toBe(1);expect(result.text).toBe(output);
  }
});

test('a completed delivery receipt is not reopened by an unrelated missing-evidence phrase',async()=>{
  let requests=0;__setChatTransportForTests(async()=>{requests++;return text('报告已保存。额外背景没有找到相关记录。');});
  const answer=knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:'资料正文。'.repeat(2000),timeline:''})} as any,{search,answer:chat,loop:toolLoop});
  const result=await answer({messages:[question],model:'service-test:chat',knowledge:true,contextWindow:32768,settledTools:[{id:'saved',name:'artifact_save',input:'{}',output:'已保存',status:'complete'} as any],signal:new AbortController().signal,progress:()=>{}});
  expect(requests).toBe(1);expect(result.text).toContain('报告已保存');
});
test('several empty multiword searches require one single-keyword check before declaring no evidence',async()=>{
  let requests=0;const queries:string[]=[];
  __setChatTransportForTests(async()=>{requests++;return requests===1?call('knowledge_search',{query:'人物 经历 兴趣'}):requests===2?text('没有找到资料'):requests===3?call('knowledge_search',{query:'人物'}):text('核对到资料 [1]');});
  const answer=knowledgeWorkbenchAnswer({getPage:async()=>null} as any,{search:async(_engine,{query})=>{queries.push(query);return {results:query==='人物'?[hit]:[]} as any;},answer:chat,loop:toolLoop});
  const result=await answer({messages:[question],model:'service-test:chat',knowledge:true,signal:new AbortController().signal,progress:()=>{}});
  expect(result.citations).toHaveLength(1);expect(result.text).toBe('核对到资料 [1]');expect(queries).toContain('人物');
});
test('tool-selection prose is not concatenated into the final answer',async()=>{
  let requests=0;__setChatTransportForTests(async()=>++requests===1?{...call('knowledge_search',{query:'预算'}),text:'内部分析不作为结论',blocks:[{type:'text',text:'内部分析不作为结论'},...call('knowledge_search',{query:'预算'}).blocks]}:text('最终预算十万元 [1]'));
  const answer=knowledgeWorkbenchAnswer({getPage:async()=>null} as any,{search,answer:chat,loop:toolLoop});
  const result=await answer({messages:[question],model:'service-test:chat',knowledge:true,signal:new AbortController().signal,progress:()=>{}});
  expect(result.text).toBe('最终预算十万元 [1]');
});
test('summary references retain source cards when all cited replies were compressed',async()=>{
  let system='';__setChatTransportForTests(async opts=>{system=opts.system??'';return text('甲资料 [1]，乙资料 [2]');});
  const answer=knowledgeWorkbenchAnswer({getPage:async()=>null} as any,{search:async()=>({results:[]} as any),answer:chat,loop:toolLoop});
  const result=await answer({messages:[question],summary:'甲资料 [1]，乙资料 [2]',priorCitations:[{sourceId:'a',slug:'same',title:'甲',snippet:'甲资料'},{sourceId:'b',slug:'same',title:'乙',snippet:'乙资料'}],model:'service-test:chat',knowledge:true,signal:new AbortController().signal,progress:()=>{}} as any);
  expect(result.citations.map(item=>[item.sourceId,item.slug])).toEqual([['a','same'],['b','same']]);
  expect(system).toContain('[1] 甲 {"source_id":"a","slug":"same"}');expect(system).toContain('[2] 乙 {"source_id":"b","slug":"same"}');
});

test('an empty full-question presearch requires one keyword search before claiming no knowledge',async()=>{
  let requests=0,searches=0;
  __setChatTransportForTests(async()=>{requests++;return requests===1?text('没有找到任何资料'):requests===2?call('knowledge_search',{query:'预算'}):text('已核对预算十万元 [1]');});
  const answer=knowledgeWorkbenchAnswer({getPage:async()=>null} as any,{search:async()=>{searches++;return {results:searches===1?[]:[hit]} as any;},answer:chat,loop:toolLoop});
  const result=await answer({messages:[question],model:'service-test:chat',knowledge:true,signal:new AbortController().signal,progress:()=>{}});
  expect(result.citations).toHaveLength(1);expect(result.text).not.toContain('没有找到任何资料');expect(searches).toBe(2);expect(requests).toBe(3);
});

test('DSML text calls execute through the same Source-validated reader and stay out of visible text',async()=>{
  let requests=0,reads=0,visible='';
  __setChatTransportForTests(async opts=>{requests++;const answer=requests===1?'<think>内部</think><｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="knowledge_read"><｜｜DSML｜｜ parameter name="source_id" string="true">a</｜｜DSML｜｜ parameter><｜｜DSML｜｜ parameter name="slug" string="true">project</｜｜DSML｜｜ parameter></｜｜DSML｜｜ invoke></｜｜DSML｜｜ calls>':'预算十万元 [1]';for(const character of answer)opts.onTextDelta?.(character);return text(answer);});
  const answer=knowledgeWorkbenchAnswer({getPage:async()=>{reads++;return {compiled_truth:'预算十万元',timeline:''};}} as any,{search,answer:chat,loop:toolLoop});
  const result=await answer({messages:[question],model:'service-test:chat',knowledge:true,signal:new AbortController().signal,progress:()=>{},onDelta:delta=>{visible+=delta;}});
  expect(result.text).toBe('预算十万元 [1]');expect(visible).not.toContain('DSML');expect(visible).not.toContain('内部');expect(requests).toBe(2);expect(reads).toBe(2);
});
test('the reserved final answer carries evidence without native tool history',async()=>{
  let requests=0;
  __setChatTransportForTests(async opts=>{requests++;if(opts.tools?.length)return call('knowledge_read',{source_id:'a',slug:'project'},`read-${requests}`);expect(JSON.stringify(opts.messages)).not.toContain('tool-call');expect(JSON.stringify(opts.messages)).not.toContain('tool-result');expect(JSON.stringify(opts.messages)).toContain('十万元');return text('最终预算十万元 [1]');});
  const answer=knowledgeWorkbenchAnswer({getPage:async()=>({compiled_truth:'预算十万元',timeline:''})} as any,{search,answer:chat,loop:toolLoop});
  const result=await answer({messages:[question],model:'service-test:chat',knowledge:true,signal:new AbortController().signal,progress:()=>{}});
  expect(result.text).toContain('最终预算十万元');expect(requests).toBe(8);
});

test('follow-up references keep prior Source cards and remap conflicting turn-local indices',async()=>{
  const seen:string[]=[];__setChatTransportForTests(async opts=>{seen.push(JSON.stringify(opts.messages));return text(opts.system?.includes('new/plan')?'延续此前预算 [1]，新资料 [2]':'延续此前预算 [1]');});
  const prior={id:'a',role:'assistant' as const,status:'complete' as const,text:'此前预算 [1]',createdAt:'',citations:[{sourceId:'old',slug:'budget',title:'旧预算',snippet:'十万元'}]};
  const answer=knowledgeWorkbenchAnswer({getPage:async()=>null} as any,{search:async()=>({results:[{source_id:'new',slug:'plan',title:'新资料',snippet:'八月完成'}]} as any),answer:chat,loop:toolLoop});
  const result=await answer({messages:[question,prior,{...question,id:'follow',text:'继续比较'}],model:'service-test:chat',knowledge:true,signal:new AbortController().signal,progress:()=>{}});
  expect(result.citations.map(item=>[item.sourceId,item.slug])).toEqual([['old','budget'],['new','plan']]);
  expect(seen[0]).toContain('此前预算 [1]');expect(result.text).toContain('[2]');
  const next=await knowledgeWorkbenchAnswer({} as any,{search:async()=>({results:[]} as any),answer:chat,loop:toolLoop})({messages:[question,prior,{...question,id:'follow'}],model:'service-test:chat',knowledge:true,signal:new AbortController().signal,progress:()=>{}});
  expect(next.citations[0]?.sourceId).toBe('old');expect(prior.citations[0].sourceId).toBe('old');
});

test('retrieval rounds reserve a final answer instead of failing after repeated reads',async()=>{
  let requests=0;const finalSystems:string[]=[];
  __setChatTransportForTests(async opts=>{
    requests++;
    if(opts.tools?.length)return call('knowledge_read',{source_id:'a',slug:'project',offset:(requests-1)*100});
    finalSystems.push(opts.system??'');return text('根据已读资料，预算十万元 [1]');
  });
  const answer=knowledgeWorkbenchAnswer({getPage:async()=>({source_id:'a',compiled_truth:'预算十万元。'.repeat(2000),timeline:''})} as any,{search,answer:chat,loop:toolLoop,summarize:async()=> '已核对预算十万元。'});
  const result=await answer({messages:[question],model:'service-test:chat',knowledge:true,contextWindow:8192,signal:new AbortController().signal,progress:()=>{}});
  expect(requests).toBe(8);expect(result.text).toContain('预算十万元');expect(result.stopReason).toBe('end');expect(finalSystems[0]).toContain('本轮资料收集已结束');expect(finalSystems[0]).not.toContain('JSON receipt');
});

test('查完资料后跨多个长度上限写完全文，续写不带整篇前文也不重复查资料', async () => {
  const first = '## 第一部分\n' + '项目经评审确认交付范围，负责部门逐项核对待办 [1]。\n'.repeat(72);
  const seam = '最后需要根据项目评审记录，逐项核对项目交付清单并明确各项责任；';
  const finishParagraph = '交付清单由业务方确认后正式生效。';
  const second = '\n\n## 第二部分\n预算部分还需要核对审批依据 [1]。';
  const third = '\n\n## 第三部分\n明确下一步和验收条件 [1]。';
  const question = '请根据资料写出第一、第二和第三部分的完整正文';
  let toolRequests = 0;
  const writing: ChatOpts[] = [];
  __setChatTransportForTests(async opts => {
    if (opts.tools?.length) return call('knowledge_search', { query: `项目 ${++toolRequests}` }, `search-${toolRequests}`);
    writing.push(opts);
    if (writing.length === 1) return { ...text(first + seam), stopReason: 'length' };
    if (writing.length === 2) return { ...text(second), stopReason: 'length' };
    if (writing.length === 3) return { ...text(seam + finishParagraph + second), stopReason: 'length' };
    return text(third);
  });
  const dir = mkdtempSync(join(tmpdir(), 'pmbrain-long-answer-'));
  const models = () => [{ id: 'service-test:chat', name: '测试模型', contextWindow: 8192 }];
  const answer = knowledgeWorkbenchAnswer({ getPage: async () => ({ compiled_truth: '原文为需求评审通过，等待审批。' }) } as any, { search, answer: chat, loop: toolLoop });
  const service = new WorkbenchService(new WorkbenchStore(dir), models, answer);
  const conversation = service.create({ knowledge: true });
  service.send(conversation.id, { text: question });
  await service.settled(conversation.id);
  const saved = new WorkbenchStore(dir).get(conversation.id).messages.at(-1)!;
  expect(saved.text).toBe(first + seam + finishParagraph + second + third);
  expect(saved.status).toBe('complete');
  expect(saved.stopReason).toBe('end');
  expect(saved.citations?.[0]?.slug).toBe('project');
  expect(toolRequests).toBe(7);
  expect(writing).toHaveLength(4);
  for (const request of writing.slice(1)) {
    const messages = JSON.stringify(request.messages);
    expect(messages).toContain(question);
    expect(messages).toContain(seam);
    expect(messages.match(/项目经评审确认交付范围/g)?.length ?? 0).toBeLessThan(25);
    expect(request.tools?.length ?? 0).toBe(0);
  }
});

test.each([
  '',
  '<think>我要继续找资料</think>',
  '<tool_call>knowledge_read</tool_call>',
  '<｜DSML｜function_calls>未闭合的工具指令',
  '现在直接根据已获得的资料给出有引用的中文回答；证据不足的部分明确说明，不再调用工具，不编造资料。',
  '预算是十万元 [99]。',
])('收尾正文未通过时只补写一次，复用证据和原题（%s）', async invalid => {
  let searches = 0;
  const requests: ChatOpts[] = [];
  __setChatTransportForTests(async opts => {
    requests.push(opts);
    if (opts.tools?.length) return {
      ...call('knowledge_search', { query: `预算分项 ${requests.length}` }),
      text: '这句只是查询之前的计划。',
      blocks: [{ type: 'text', text: '这句只是查询之前的计划。' }, ...call('knowledge_search', { query: `预算分项 ${requests.length}` }).blocks],
    };
    return text(requests.length === 8 ? invalid : '预算是十万元 [1]，先核对审批表。');
  });
  const answer = knowledgeWorkbenchAnswer({ getPage: async () => ({ compiled_truth: '预算为十万元。' }) } as any, {
    search: async () => { searches++; return search(); }, answer: chat, loop: toolLoop,
  });
  const result = await answer({ messages: [question], model: 'service-test:chat', knowledge: true, signal: AbortSignal.timeout(10000), progress: () => {} });
  expect(result.text).toBe('预算是十万元 [1]，先核对审批表。');
  expect(requests).toHaveLength(9);
  expect(searches).toBe(8);
  for (const request of requests.slice(-2)) {
    expect(request.tools?.length ?? 0).toBe(0);
    expect(request.system).not.toContain(TOOL_INSTRUCTION);
    expect(JSON.stringify(request.messages)).not.toContain('这句只是查询之前的计划');
    expect(JSON.stringify(request.messages.at(-1)?.content)).toContain(question.text);
    expect(JSON.stringify(request.messages)).toContain('初步预算');
  }
});
beforeEach(() => configureGateway({ generative_enabled: true, chat_model: 'service-test:chat', env: {} }));
afterEach(() => { __setChatTransportForTests(null); resetGateway(); });

test('shared tool loop forwards streaming and temperature, and checks budget before each request', async () => {
  let calls = 0; let visible = ''; const temperatures: unknown[] = [];
  __setChatTransportForTests(async opts => {
    calls++; temperatures.push(opts.temperature); opts.onTextDelta?.('流式回答'); return text('流式回答');
  });
  const result = await toolLoop({ initialMessages: [{ role: 'user', content: '问题' }], tools: [], toolHandlers: new Map(), temperature: .3, onTextDelta: delta => { visible += delta; }, beforeModelCall: () => {} });
  expect(result.finalText).toBe(visible); expect(temperatures).toEqual([.3]);
  await expect(toolLoop({ initialMessages: [], tools: [], toolHandlers: new Map(), beforeModelCall: () => { throw new Error('预算不足'); } })).rejects.toThrow('预算不足');
  expect(calls).toBe(1);
});

test('search, read, streamed answer and tool results persist and survive reopening', async () => {
  const requests: ChatOpts[] = []; const reads: unknown[] = [];
  __setChatTransportForTests(async opts => {
    requests.push(opts);
    if (requests.length === 1) return call('knowledge_search', { query: '项目预算' }, 'search');
    if (requests.length === 2) return call('knowledge_read', { source_id: 'a', slug: 'project' }, 'read');
    opts.onTextDelta?.('正式预算'); return text('正式预算十万元 [1]');
  });
  const answer = knowledgeWorkbenchAnswer({ getPage: async (slug: string, options: unknown) => { reads.push([slug, options]); return { source_id: 'a', compiled_truth: '正式预算十万元', timeline: '' }; } } as any, { search, answer: chat, loop: toolLoop });
  const root = mkdtempSync(join(tmpdir(), 'pmbrain-tools-')); const store = new WorkbenchStore(root);
  const models = () => [{ id: 'service-test:chat', name: '测试模型', contextWindow: 32000 }];
  const service = new WorkbenchService(store, models, answer);
  const thread = service.create({ knowledge: true }); service.send(thread.id, { text: question.text }); await service.settled(thread.id);
  const reply = service.get(thread.id).messages.at(-1)!;
  expect(reply.status).toBe('complete'); expect(reply.text).toContain('正式预算十万元');
  expect(reply.toolCalls?.map(item => [item.name, item.status])).toEqual([['knowledge_search', 'complete'], ['knowledge_read', 'complete']]);
  expect(reads.every((item: any) => item[1].sourceId === 'a')).toBe(true);
  expect(reply.citations?.[0].sourceId).toBe('a');
  const reopened = new WorkbenchService(new WorkbenchStore(root), models, answer);
  expect(reopened.get(thread.id).messages.at(-1)?.toolCalls).toEqual(reply.toolCalls);
  reopened.send(thread.id, { text: '为什么？' }); await reopened.settled(thread.id);
  expect(JSON.stringify(requests.at(-1)?.messages)).toContain('正式预算十万元');
});

test.each([
  ['service-test:chat', '现在直接根据已获得的资料给出有引用的中文回答；证据不足的部分明确说明，不再调用工具，不编造资料。', 'error'],
  ['service-other:chat', '项目已完成需求评审，下一步先确认交付范围 [1]。', 'complete'],
] as const)('收尾请求应产出正文，重新打开时显示实际状态（%s）', async (model, output, expectedStatus) => {
  const userQuestion = '评估一下这个项目，接下来要怎么做';
  const requests: ChatOpts[] = [];
  configureGateway({ generative_enabled: true, chat_model: model, env: {}, base_urls: { 'service-other': 'http://127.0.0.1:1/v1' } });
  __setChatTransportForTests(async opts => {
    requests.push(opts);
    if (requests.length < 8) {
      const calls = [
        ...call('knowledge_search', { query: '项目进展' }, `search-${requests.length}-0`).blocks,
        ...call(requests.length === 1 ? 'memory_recall' : 'knowledge_search', { query: '项目计划' }, `search-${requests.length}-1`).blocks,
      ];
      return { ...text(''), model, blocks: calls, stopReason: 'tool_calls' };
    }
    for (const chunk of output) opts.onTextDelta?.(chunk);
    return { ...text(output), model };
  });
  const root = mkdtempSync(join(tmpdir(), 'pmbrain-tool-final-answer-'));
  const store = new WorkbenchStore(root);
  const models = () => [{ id: model, name: '测试模型', contextWindow: 32000 }];
  const engine = { executeRaw: async () => [], getPage: async () => ({ compiled_truth: '已完成需求评审，下一步确认交付范围。' }) };
  const answer = knowledgeWorkbenchAnswer(engine as any, { search, answer: chat, loop: toolLoop }, { store } as Parameters<typeof knowledgeWorkbenchAnswer>[2]);
  const service = new WorkbenchService(store, models, answer);
  const thread = service.create({ knowledge: true, sourceId: 'a' });
  service.send(thread.id, { text: userQuestion });
  await service.settled(thread.id);
  const reply = new WorkbenchService(new WorkbenchStore(root), models, answer).get(thread.id).messages.at(-1)!;
  expect(requests).toHaveLength(expectedStatus === 'error' ? 9 : 8);
  expect(reply.toolCalls).toHaveLength(14);
  expect(reply.toolCalls?.every(item => item.status === 'complete')).toBe(true);
  expect(reply.toolCalls?.some(item => item.name === 'memory_recall')).toBe(true);
  expect(reply.status).toBe(expectedStatus);
  expect(reply.stage).toBeUndefined();
  if (expectedStatus === 'error') {
    expect(reply.text).toBe('');
    expect(reply.error).toContain('复述');
  } else {
    expect(reply.text).toBe(output);
    expect(reply.citations?.[0]?.slug).toBe('project');
  }
  const finalRequest = requests.at(-1)!;
  expect(finalRequest.tools?.length ?? 0).toBe(0);
  expect(finalRequest.messages.at(-1)?.role).toBe('user');
  expect(JSON.stringify(finalRequest.messages.at(-1)?.content)).toContain(userQuestion);
}, 15000);

test('read rejects invented Source pairs without reading a different page', async () => {
  const reads: string[] = []; const events: WorkbenchToolCall[] = []; let turns = 0;
  __setChatTransportForTests(async () => ++turns === 1 ? call('knowledge_read', { source_id: 'outside', slug: 'project' }) : text('无法读取'));
  const answer = knowledgeWorkbenchAnswer({ getPage: async (_slug: string, opts: any) => { reads.push(opts.sourceId); return { compiled_truth: '正确资料', timeline: '' }; } } as any, { search, answer: chat, loop: toolLoop });
  await answer({ messages: [question], model: 'service-test:chat', knowledge: true, signal: new AbortController().signal, progress: () => {}, onTool: item => events.push(item) });
  expect(reads).toEqual(['a']); expect(events.at(-1)?.status).toBe('error'); expect(events.at(-1)?.error).toContain('搜索结果');
});

test('tool failures remain visible and cancellation stops further execution', async () => {
  const events: WorkbenchToolCall[] = []; let turns = 0; let searches = 0;
  __setChatTransportForTests(async () => ++turns === 1 ? call('knowledge_search', { query: '另一份资料' }) : text('未取得资料'));
  const answer = knowledgeWorkbenchAnswer({ getPage: async () => null } as any, { search: async () => { if (++searches > 1) throw new Error('原生查询失败'); return { results: [] } as any; }, answer: chat, loop: toolLoop });
  await answer({ messages: [question], model: 'service-test:chat', knowledge: true, signal: new AbortController().signal, progress: () => {}, onTool: item => events.push(item) });
  expect(events.at(-1)?.error).toBe('原生查询失败');
  const abort = new AbortController(); searches = 0; turns = 0;
  await expect(answer({ messages: [question], model: 'service-test:chat', knowledge: true, signal: abort.signal, progress: () => {}, onTool: item => { if (item.status === 'running') abort.abort(); } })).rejects.toThrow();
  expect(searches).toBe(1); expect(turns).toBe(1);
});

test('ordinary chat exposes no tools', async () => {
  let options: ChatOpts | undefined;
  __setChatTransportForTests(async opts => { options = opts; return text('普通回答'); });
  const answer = knowledgeWorkbenchAnswer({} as any, { search: async () => { throw new Error('不应检索'); }, answer: chat, loop: toolLoop });
  await answer({ messages: [question], model: 'service-test:chat', knowledge: false, signal: new AbortController().signal, progress: () => {} });
  expect(options?.tools).toBeUndefined();
});

test('large tool results are excerpts and every model request includes schemas in the budget', async () => {
  let turns = 0; const events: WorkbenchToolCall[] = [];
  __setChatTransportForTests(async opts => {
    expect(estimateTokens(opts.system ?? '') + estimateTokens(JSON.stringify(opts.tools)) + chatMessageTokens(opts.messages)).toBeLessThanOrEqual(contextBudget(8192, .8));
    if (++turns === 1) return call('knowledge_read', { source_id: 'a', slug: 'project' });
    return text('已核对 [1]');
  });
  const answer = knowledgeWorkbenchAnswer({ getPage: async () => ({ source_id: 'a', compiled_truth: '大段资料'.repeat(10000), timeline: '' }) } as any, { search, answer: chat, loop: toolLoop });
  await answer({ messages: [question], model: 'service-test:chat', contextWindow: 8192, knowledge: true, signal: new AbortController().signal, progress: () => {}, onTool: item => events.push(item) });
  const output = JSON.parse(events.at(-1)!.output!);
  expect(output.truncated).toBe(true); expect(output.nextOffset).toBeGreaterThan(0); expect(output.content.length).toBeLessThan(6000);
});

test('unsupported writes are recorded as failures and never execute', async () => {
  let turns = 0; const events: WorkbenchToolCall[] = [];
  __setChatTransportForTests(async () => ++turns === 1 ? call('put_page', { slug: 'project', content: '覆盖原文' }) : text('无法写入'));
  const answer = knowledgeWorkbenchAnswer({ getPage: async () => null, putPage: () => { throw new Error('禁止调用'); } } as any, { search: async () => ({ results: [] } as any), answer: chat, loop: toolLoop });
  await answer({ messages: [question], model: 'service-test:chat', knowledge: true, signal: new AbortController().signal, progress: () => {}, onTool: item => events.push(item) });
  expect(events.at(-1)?.status).toBe('error'); expect(events.at(-1)?.name).toBe('put_page');
});

test('OpenAI-compatible HTTP streams text and tool calls together without losing tool blocks', async () => {
  const requests: any[] = [];
  const server = Bun.serve({ port: 0, async fetch(req) {
    const body = await req.json() as any; requests.push(body);
    const first = requests.length === 1;
    const chunk = (delta: unknown, finish_reason: string | null) => `data: ${JSON.stringify({ id: 'tool-stream', object: 'chat.completion.chunk', created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
    const events = first ? [chunk({ role: 'assistant', content: '先查资料。' }, null), chunk({ tool_calls: [{ index: 0, id: 'read-id', type: 'function', function: { name: 'echo', arguments: '{"query":"预算"}' } }] }, 'tool_calls')] : [chunk({ role: 'assistant', content: '预算' }, null), chunk({ content: '十万元。' }, 'stop')];
    return new Response(events.join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  try {
    configureGateway({ generative_enabled: true, chat_model: 'service-http:chat', env: {}, base_urls: { 'service-http': `${server.url}v1` } });
    const outputs: unknown[] = []; let visible = '';
    const result = await toolLoop({ initialMessages: [{ role: 'user', content: '问题' }], tools: [{ name: 'echo', description: '返回预算', inputSchema: KNOWLEDGE_TOOLS[0].inputSchema }], toolHandlers: new Map([['echo', { execute: async raw => { outputs.push(raw); return '十万元'; } }]]), onTextDelta: delta => { visible += delta; } });
    expect(outputs).toEqual([{ query: '预算' }]); expect(visible).toBe('先查资料。预算十万元。'); expect(result.finalText).toBe('预算十万元。');
    expect(requests.every(body => body.stream === true)).toBe(true);
    expect(requests[1].messages.some((message: any) => message.role === 'tool' && message.tool_call_id === 'read-id')).toBe(true);
  } finally { server.stop(true); }
});

test('length reporting is opt-in so existing shared-loop callers keep their contract', async () => {
  __setChatTransportForTests(async () => ({ ...text('未完'), stopReason: 'length' }));
  const options = { initialMessages: [], tools: [], toolHandlers: new Map() };
  expect((await toolLoop(options)).stopReason).toBe('end');
  expect((await toolLoop({ ...options, reportLengthStop: true })).stopReason).toBe('length');
});

test('stopping a running tool persists cancellation and ignores its late result', async () => {
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  let finish!: () => void; const delayed = new Promise<void>(resolve => { finish = resolve; });
  let searches = 0;
  __setChatTransportForTests(async () => call('knowledge_search', { query: '继续查询' }));
  const answer = knowledgeWorkbenchAnswer({} as any, { search: async () => { if (++searches === 1) return { results: [] } as any; entered(); await delayed; return { results: [hit] } as any; }, answer: chat, loop: toolLoop });
  const root = mkdtempSync(join(tmpdir(), 'pmbrain-tool-cancel-')); const store = new WorkbenchStore(root);
  const service = new WorkbenchService(store, () => [{ id: 'service-test:chat', name: '测试' }], answer);
  const thread = service.create({}); service.send(thread.id, { text: '查资料' }); await started;
  expect(service.get(thread.id).messages.at(-1)?.toolCalls?.[0].status).toBe('running');
  service.cancel(thread.id); finish(); await service.settled(thread.id);
  const reply = new WorkbenchStore(root).get(thread.id).messages.at(-1)!;
  expect(reply.status).toBe('cancelled'); expect(reply.toolCalls?.[0].status).toBe('cancelled'); expect(reply.toolCalls?.[0].output).toBeUndefined();
});

test('restarting marks interrupted tool executions without changing completed records', () => {
  const root = mkdtempSync(join(tmpdir(), 'pmbrain-tool-restart-')); const store = new WorkbenchStore(root);
  const thread = new WorkbenchService(store, () => [{ id: 'service-test:chat', name: '测试' }], async () => ({ text: '', model: '', citations: [] })).create({});
  thread.messages.push({ ...question, role: 'assistant', status: 'running', toolCalls: [{ id: 'pending', name: 'knowledge_search', input: '{}', status: 'running', startedAt: '' }] }); store.save(thread);
  const reopened = new WorkbenchService(new WorkbenchStore(root), () => [], async () => ({ text: '', model: '', citations: [] }));
  expect(reopened.get(thread.id).messages.at(-1)?.toolCalls?.[0].status).toBe('error');
  expect(reopened.get(thread.id).messages.at(-1)?.toolCalls?.[0].error).toContain('中断');
});

test('isolated PGLite reads the exact Source when pages share a slug and leaves both unchanged', async () => {
  const engine = new PGLiteEngine();
  await engine.connect({}); await engine.initSchema();
  try {
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config, created_at) VALUES ('a', 'a', '/fake/a', '{}'::jsonb, NOW()), ('b', 'b', '/fake/b', '{}'::jsonb, NOW())");
    await engine.putPage('project', { title: '项目预算', type: 'note', compiled_truth: '来源 A 的预算为十万元', frontmatter: {} }, { sourceId: 'a' });
    await engine.putPage('project', { title: '项目预算', type: 'note', compiled_truth: '来源 B 的预算为二十万元', frontmatter: {} }, { sourceId: 'b' });
    const before = await engine.executeRaw('SELECT * FROM pages ORDER BY id');
    let turns = 0; const events: WorkbenchToolCall[] = [];
    __setChatTransportForTests(async () => ++turns === 1 ? call('knowledge_read', { source_id: 'b', slug: 'project' }) : text('二十万元 [2]'));
    const answer = knowledgeWorkbenchAnswer(engine, { search: async () => ({ results: [hit, { ...hit, source_id: 'b' }] } as any), answer: chat, loop: toolLoop });
    await answer({ messages: [question], model: 'service-test:chat', knowledge: true, signal: new AbortController().signal, progress: () => {}, onTool: item => events.push(item) });
    const output = JSON.parse(events.at(-1)!.output!);
    expect(output.source_id).toBe('b'); expect(output.content).toContain('二十万元'); expect(output.content).not.toContain('来源 A');
    expect(await engine.executeRaw('SELECT * FROM pages ORDER BY id')).toEqual(before);
  } finally { await engine.disconnect(); }
});

test('知识助手通过真实 PGLite 搜索日期资料并完成回答', async () => {
  const engine = new PGLiteEngine();
  await engine.connect({}); await engine.initSchema();
  try {
    await engine.putPage('projects/date-fixture', { title: '合成项目', type: 'project', compiled_truth: '合成项目 10月26日完成验收', frontmatter: {} });
    await engine.upsertChunks('projects/date-fixture', [{ chunk_index: 0, chunk_text: '合成项目 10月26日完成验收', chunk_source: 'compiled_truth' }]);
    let turns = 0; const events: WorkbenchToolCall[] = [];
    __setChatTransportForTests(async () => ++turns === 1 ? call('knowledge_search', { query: '合成项目 10月26日' }) : text('10月26日完成验收 [1]'));
    const answer = knowledgeWorkbenchAnswer(engine);
    const result = await answer({ messages: [{ ...question, text: '合成项目 10月26日完成了什么？' }], model: 'service-test:chat', knowledge: true, signal: new AbortController().signal, progress: () => {}, onTool: item => events.push(item) });
    expect(result.text).toContain('完成验收');
    expect(result.citations.some(item => item.slug === 'projects/date-fixture')).toBe(true);
    expect(events.some(item => item.name === 'knowledge_search' && item.status === 'complete')).toBe(true);
  } finally { await engine.disconnect(); }
}, 60_000);
