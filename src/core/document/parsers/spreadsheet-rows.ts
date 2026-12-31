import {posix} from 'node:path';
import {XMLParser,XMLValidator} from 'fast-xml-parser';
import {orderedText} from './ooxml.ts';
import {withWorkbook} from './spreadsheet-stream.ts';
import {DocumentZip,xmlElements} from '../zip-reader.ts';
import type {DocumentRuntime} from '../resource-policy.ts';

const parser=new XMLParser({preserveOrder:true,ignoreAttributes:false,attributeNamePrefix:'',parseTagValue:false,trimValues:false,removeNSPrefix:true});
const column=(ref:string)=>{
  let index=0;
  for(let i=0;i<ref.length;i++){
    const code=ref.charCodeAt(i)-64;
    if(code<1||code>26)break;
    index=index*26+code;
  }
  if(!index||index>16384)throw new Error('Excel 列号超出范围');
  return index-1;
};
const field=(value:string)=>/[\t\n\r"]/.test(value)?'"'+value.replaceAll('"','""')+'"':value;

function simpleRow(xml:string){
  const cells:string[]=[];
  const pattern=/<c r="([A-Z]+)\d+"(?: s="\d+")?(?: t="(?:inlineStr|n|str)")?>(?:<is><t>([^<&]*)<\/t><\/is>|<v>([^<&]*)<\/v>)?<\/c>/gy;
  let cursor=xml.indexOf('>')+1;
  while(cursor<xml.length-6){
    pattern.lastIndex=cursor;
    const found=pattern.exec(xml);
    if(!found)return;
    cells[column(found[1])]=field(found[2]??found[3]??'');
    cursor=pattern.lastIndex;
  }
  if(xml.slice(cursor)==='</row>')return cells.join('\t');
}

async function parseRow(xml:string,shared:(id:number)=>Promise<string>){
  const fast=xml.startsWith('<row ')?simpleRow(xml):undefined;
  if(fast!==undefined)return fast;
  if(XMLValidator.validate(xml)!==true)throw new Error('Excel 行结构无效');
  const cells:string[]=[];
  const row=parser.parse(xml)[0]?.row;
  if(!Array.isArray(row))throw new Error('Excel 行结构无效');
  for(const node of row){
    if(!node.c)continue;
    const attr=node[':@']??{};
    const index=attr.r?column(attr.r):cells.length;
    const value=node.c.find((v:any)=>v.v)?.v;
    let text=orderedText(value);
    if(attr.t==='s')text=await shared(Number(text));
    else if(attr.t==='inlineStr')text=orderedText(node.c.find((v:any)=>v.is)?.is);
    else if(!value&&node.c.some((v:any)=>v.f))text='='+orderedText(node.c.find((v:any)=>v.f).f);
    cells[index]=field(text);
  }
  return cells.join('\t');
}

export async function needsSpreadsheetBatches(path:string,runtime:DocumentRuntime){
  const zip=await DocumentZip.open(path,runtime,true);
  try{return zip.expandedBytes()>=Math.min(64*1024**2,runtime.plan.maxTextBytes);}
  finally{await zip.close();}
}

export interface SheetCursor {sheet:number;row:number;count:number;name:string}
export async function streamSpreadsheet(path:string,runtime:DocumentRuntime,resume:SheetCursor[],
  consume:(cursor:SheetCursor,line:string)=>Promise<void>){
  return withWorkbook(path,runtime,true,async({zip,sheets,targets,shared})=>{
    const stats:SheetCursor[]=[];
    for(const [sheetIndex,sheet] of sheets.entries()){
      const raw=targets.get(String(sheet.id))??'worksheets/sheet'+(sheetIndex+1)+'.xml';
      const name=posix.normalize(raw.startsWith('/')?raw.slice(1):posix.join('xl',raw));
      if(!name.startsWith('xl/')||!zip.has(name))throw new Error('Excel 工作表位置无效：'+raw);
      const cursor={sheet:sheetIndex,name:String(sheet.name),row:0,count:0};
      stats.push(cursor);
      if(sheetIndex<resume.length-1){Object.assign(cursor,resume[sheetIndex]);continue;}
      for await(const {xml} of xmlElements(zip,name,new Set(['row']),true,true)){
        const number=Number(/^[^>]*\sr=["'](\d+)["']/.exec(xml)?.[1]??cursor.row+1);
        if(!Number.isInteger(number)||number<=cursor.row||number>1048576)throw new Error('Excel 行号无效');
        cursor.row=number;
        cursor.count++;
        if(cursor.count<=(resume[sheetIndex]?.count??0))continue;
        await consume(cursor,await parseRow(xml,shared));
      }
      if(cursor.count<(resume[sheetIndex]?.count??0))throw new Error('Excel 断点超出工作表范围');
    }
    return stats;
  });
}
