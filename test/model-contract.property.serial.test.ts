import {afterEach,expect,test} from 'bun:test';
import fc from 'fast-check';
import {chat,configureGateway,resetGateway,toolLoop} from '../src/core/ai/gateway.ts';
import {entityCaptureRequest} from '../src/core/pmbrain-adapters/entity-capture-model.ts';
import {applyMimoChatCompletionBody} from '../src/core/ai/recipes/mimo.ts';

const providers=[
  ['mimo','mimo-v2.6-flash','MIMO_API_KEY'],
  ['deepseek','deepseek-v4-flash','DEEPSEEK_API_KEY'],
  ['custom-openai','Qwen3.6-35B-A3B','CUSTOM_OPENAI_API_KEY'],
  ['custom-openai','deepseek-v4-pro','CUSTOM_OPENAI_API_KEY'],
  ['custom-openai','XiaomiMiMo/MiMo-V2.6-Flash','CUSTOM_OPENAI_API_KEY'],
  ['custom-openai','other-chat','CUSTOM_OPENAI_API_KEY'],
] as const;
let server:ReturnType<typeof Bun.serve>|undefined;
afterEach(()=>{server?.stop(true);resetGateway();});
const source={sourceId:'default',slug:'notes/test',body:'李四负责验收。',chunkBody:'李四负责验收。'};
const answer=JSON.stringify({entities:[{type:'person',slug:'people/lisi',title:'李四',facts:[source.body]}],relations:[]});
const draft=JSON.stringify({entities:[],relations:[],no_entities:true});
function completion(content:string, streamed:boolean, finish='stop'){
  const message={role:'assistant',content,reasoning_content:draft};
  const usage={prompt_tokens:50,completion_tokens:15,total_tokens:65};
  if(!streamed)return Response.json({id:'isolated',object:'chat.completion',created:1,model:'test',choices:[{index:0,finish_reason:finish,message}],usage});
  const events=[{choices:[{index:0,delta:{reasoning_content:draft}}]},{choices:[{index:0,delta:{content}}]},{choices:[{index:0,delta:{},finish_reason:finish}],usage}];
  return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
}
function setup(provider:typeof providers[number], respond:(req:any,index:number)=>Response|Promise<Response>){
  const [id,name,key]=provider;
  const requests:any[]=[];
  server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
    const body=await req.json();requests.push(body);return respond(body,requests.length);
  }});
  configureGateway({generative_enabled:true,chat_model:id+':'+name,base_urls:{[id]:server.url.origin+'/v1'},env:{[key]:'test-only'}});
  return requests;
}
test('MiMo 输出上限转换对任意正整数幂等且不改写其他字段',()=>{
  fc.assert(fc.property(fc.integer({min:1,max:131072}),fc.option(fc.integer({min:1,max:131072})),fc.string(),(limit,explicit,tag)=>{
    const input:Record<string,unknown>={max_tokens:limit,...(explicit?{max_completion_tokens:explicit}:{}),tag};
    applyMimoChatCompletionBody(input);
    expect(input).toEqual({max_completion_tokens:explicit??limit,tag});
    expect(applyMimoChatCompletionBody(input)).toBe(false);
  }),{numRuns:150,seed:461});
});
for(const provider of providers)test(provider[0]+':'+provider[1]+' 结构化任务仅保存最终回答，空白、缺字段和截断不能把推理稿落库',async()=>{
  let streamed=false,first='',finish='stop';
  const requests=setup(provider,(_,i)=>completion(i===1?first:answer,streamed,i===1?finish:'stop'));
  await fc.assert(fc.asyncProperty(fc.boolean(),fc.constantFrom('',' ','\n\t','{}','{"entities":[]}',answer),fc.constantFrom('stop','length','content_filter'),async(stream,raw,reason)=>{
    requests.length=0;streamed=stream;first=raw;finish=reason;
    const writes:any[]=[];
    const result=await toolLoop({initialMessages:[{role:'user',content:'只返回 JSON，资料：'+source.body}],
      tools:[],toolHandlers:new Map([['brain_capture_entities',{idempotent:true,execute:async input=>{writes.push(input);return 'ok';}}]]),
      jsonToolCalls:true,jsonDirectTool:{name:'brain_capture_entities',prepare:m=>entityCaptureRequest(source,m)},
      maxTokens:512,modelOutputLimit:1024,retryLength:true,maxTurns:2,allowFallback:false,maxRetries:0,disableReasoning:true,
      turnTimeoutMs:5000,completionFromTools:async()=> 'ok'});
    if(reason==='content_filter'){
      expect(writes).toHaveLength(0);
      expect(requests).toHaveLength(1);
      expect(result.stopReason).toBe('content_filter');
      return;
    }
    expect(writes).toHaveLength(1);
    expect(writes[0].entities[0]?.content).toContain('[Source: notes/test]');
    expect(requests).toHaveLength(reason==='stop'&&first===answer?1:2);
    expect(result.totalUsage.input_tokens).toBe(requests.length*50);
    for(const req of requests){
      expect(req.model).toBe(provider[1]);
      expect(req.tools).toBeUndefined();
      if(provider[0]==='mimo')expect(req.max_tokens).toBeUndefined();
      else expect(req.max_completion_tokens).toBeUndefined();
      if(/mimo|deepseek/i.test(provider[1]))expect(req.thinking).toEqual({type:'disabled'});
    }
  }),{numRuns:36,seed:462});
},30000);

for(const provider of providers.slice(0,2))test(provider[0]+' 拒绝 JSON Schema 后仅对象可改用 JSON 模式，保留请求上限',async()=>{
  const requests=setup(provider,body=>body.response_format?.type==='json_schema'
    ?Response.json({error:{message:'json_schema unsupported'}},{status:400})
    :completion('{"ok":true}',false));
  await fc.assert(fc.asyncProperty(fc.integer({min:64,max:500}),async maxTokens=>{
    const result=await chat({messages:[{role:'user',content:'JSON {"ok":true}'}],maxTokens,responseSchema:{name:'probe',schema:{type:'object'}}});
    expect(result.text).toBe('{"ok":true}');
    expect(requests.at(-1).response_format).toEqual({type:'json_object'});
    expect(requests.at(-1).max_tokens??requests.at(-1).max_completion_tokens).toBe(maxTokens);
  }),{numRuns:8,seed:463});
  expect(requests).toHaveLength(9);
  await chat({messages:[{role:'user',content:'JSON array'}],responseSchema:{name:'atoms',schema:{type:'array'}}});
  expect(requests.at(-1).response_format).toBeUndefined();
});

for(const provider of providers.slice(0,2)){
  test(provider[0]+' 并发拒绝同一参数不能跨级关闭 JSON 模式',async()=>{
    let ready!:()=>void;
    const barrier=new Promise<void>(resolve=>ready=resolve);
    const requests=setup(provider,async(body,i)=>{
      if(i===3)ready();
      await barrier;
      return body.response_format?.type==='json_schema'?Response.json({error:{message:'json_schema unsupported'}},{status:422}):completion(answer,false);
    });
    await fc.assert(fc.asyncProperty(fc.integer({min:3,max:7}),async n=>{
      const offset=requests.length;
      await Promise.all(Array.from({length:n},()=>chat({messages:[{role:'user',content:'JSON'}],responseSchema:{name:'probe',schema:{type:'object'}}})));
      expect(requests.slice(offset).filter(r=>r.response_format?.type==='json_object')).toHaveLength(n);
    }),{seed:467,numRuns:4});
  });
  test(provider[0]+' 鉴权、限流和服务错误不触发参数回退',async()=>{
    let status=401;
    const requests=setup(provider,()=>Response.json({error:{message:'json_schema unsupported'}},{status}));
    await fc.assert(fc.asyncProperty(fc.constantFrom(401,403,429,500,503),async code=>{
      status=code;requests.length=0;
      await expect(chat({messages:[{role:'user',content:'JSON'}],maxRetries:0,allowFallback:false,responseSchema:{name:'probe',schema:{type:'object'}}})).rejects.toThrow();
      expect(requests).toHaveLength(1);
      expect(requests[0].response_format.type).toBe('json_schema');
    }),{seed:468,numRuns:8});
  });
}

for(const provider of providers.slice(0,2))test(provider[0]+' 身份决策只能纠正一次，重复出错不回到实体提取',async()=>{
  let bad='',recover=false;
  const valid=JSON.stringify({decisions:[{id:0,action:'new',evidence:source.body}]});
  const requests=setup(provider,(_,i)=>completion(i===1?answer:i===3&&recover?valid:bad,false));
  await fc.assert(fc.asyncProperty(fc.constantFrom('', '{}','{"decisions":[]}', '{"decisions":[{"id":0,"action":"new","evidence":"虚构"}]}'),fc.boolean(),async(raw,success)=>{
    requests.length=0;bad=raw;recover=success;
    let calls=0;
    const pending={pending_review:[{slug:'default:people/lisi',reason:'确认'}]};
    const outcome=await toolLoop({initialMessages:[{role:'user',content:source.body}],tools:[],
      toolHandlers:new Map([['brain_capture_entities',{idempotent:true,execute:async()=>++calls===1?JSON.stringify(pending):'ok'}]]),
      jsonToolCalls:true,jsonDirectTool:{name:'brain_capture_entities',prepare:m=>entityCaptureRequest(source,m)},
      maxTurns:5,allowFallback:false,maxRetries:0,disableReasoning:true,turnTimeoutMs:5000,
      completionFromTools:async()=>calls===1?null:'ok'}).catch(error=>String(error));
    if(success)expect(outcome).toHaveProperty('finalText','ok');
    else expect(String(outcome)).toContain('ingest_provider_parse: entity_identity');
    expect(calls).toBe(success?2:1);
    expect(requests.map(r=>r.response_format.json_schema.name)).toEqual(['entity_capture','entity_identity','entity_identity']);
  }),{numRuns:10,seed:469});
});

for(const provider of providers.slice(0,2))test(provider[0]+' 两种格式都不支持时，只移除被拒绝的选项并继续验证内容',async()=>{
  const requests=setup(provider,body=>body.response_format
    ?Response.json({error:{message:'response_format unsupported'}},{status:400})
    :completion('{"entities":[',false));
  await fc.assert(fc.asyncProperty(fc.integer({min:100,max:800}),async limit=>{
    const base=requests.length;
    let writes=0;
    const result=await toolLoop({initialMessages:[{role:'user',content:source.body}],tools:[],
      toolHandlers:new Map([['brain_capture_entities',{idempotent:true,execute:async()=>{writes++;return 'ok';}}]]),
      maxTokens:limit,jsonToolCalls:true,jsonDirectTool:{name:'brain_capture_entities',prepare:m=>entityCaptureRequest(source,m)},
      maxTurns:5,allowFallback:false,maxRetries:0,disableReasoning:true,turnTimeoutMs:5000}).catch(error=>String(error));
    expect(String(result)).toContain('ingest_provider_parse');
    expect(writes).toBe(0);
    expect(requests.slice(base).map(body=>body.response_format?.type)).toEqual(base?[undefined,undefined]:['json_schema','json_object',undefined,undefined]);
  }),{numRuns:5,seed:470});
});

test('第五阶段请求预先限定目录，MiMo 误报概念时只接受重新核实的实体',async()=>{
  const context={...source,quickEntitiesOnly:true};
  const prepare=(messages:Parameters<typeof entityCaptureRequest>[1])=>entityCaptureRequest(context,messages);
  const req=prepare([{role:'user',content:source.body}]);
  const pattern=(req.schema as any).properties.entities.items.properties.slug.pattern;
  expect(typeof pattern).toBe('string');
  expect(req.prompt).toContain('concepts/');
  fc.assert(fc.property(fc.boolean(),fc.constantFrom('people','companies','projects'),fc.nat(),(qualified,dir,n)=>{
    const prefix=qualified?'default:':'';
    expect(new RegExp(pattern).test(prefix+dir+'/'+n)).toBe(true);
    const slug=prefix+'concepts/'+n;
    expect(new RegExp(pattern).test(slug)).toBe(false);
    for(const entry of [{...JSON.parse(answer).entities[0],slug},{slug,content:'legacy'}]){
      expect(req.decode({entities:[entry],relations:[]})).toHaveProperty('error');
    }
    expect(entityCaptureRequest(source,req.messages).decode({entities:[{slug,content:'legacy'}],relations:[]})).toHaveProperty('input');
  }),{seed:28811,numRuns:48});
  let repeat=false;
  const requests=setup(providers[0],(_,i)=>completion(i===1||repeat?answer.replace('people/','concepts/'):answer,false));
  for(const invalid of [false,true]){
    repeat=invalid;
    requests.length=0;
    const writes:unknown[]=[];
    const result=await toolLoop({initialMessages:[{role:'user',content:source.body}],
      tools:[],toolHandlers:new Map([['brain_capture_entities',{idempotent:true,execute:async input=>{writes.push(input);return 'ok';}}]]),
      jsonToolCalls:true,jsonDirectTool:{name:'brain_capture_entities',prepare},
      maxTokens:512,maxTurns:2,allowFallback:false,maxRetries:0,disableReasoning:true,
      turnTimeoutMs:5000,completionFromTools:async()=> 'ok'}).catch(e=>String(e));
    expect(requests).toHaveLength(2);
    expect(writes).toHaveLength(invalid?0:1);
    if(invalid)expect(String(result)).toContain('ingest_provider_parse');
  }
});
