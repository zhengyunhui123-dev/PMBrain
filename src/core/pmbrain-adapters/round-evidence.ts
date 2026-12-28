type Identity = {sourceId:string; slug:string; pageId?:number|string; sourceIncarnation?:string; revision?:string};
type Evidence = {body:string; quotes:string[]; bytes:number};

function identity(page:Identity) {
  if(!page.pageId || !page.sourceIncarnation || !page.revision)return;
  return JSON.stringify([page.sourceId,page.sourceIncarnation,String(page.pageId),page.slug,String(page.revision)]);
}

export class RoundEvidence {
  private readonly entries=new Map<string,Evidence>();
  private used=0;

  remember(page:Identity,body:string,quotes:string[]){
    const key=identity(page);
    if(!key || !body || body.length>256*1024)return;
    const verified=[...new Set(quotes.filter(text=>text.trim() && text.length<=200 && body.includes(text)))].slice(0,12);
    const bytes=2*(body.length+key.length+verified.reduce((n,text)=>n+text.length,0));
    this.used-=this.entries.get(key)?.bytes??0;
    this.entries.delete(key);
    while(this.entries.size && (this.used+bytes>4*1024*1024 || this.entries.size>=512)){
      const oldest=this.entries.keys().next().value!;
      this.used-=this.entries.get(oldest)!.bytes;
      this.entries.delete(oldest);
    }
    this.entries.set(key,{body,quotes:verified,bytes});
    this.used+=bytes;
  }

  lookup(page:Identity){
    const key=identity(page);
    return key?this.entries.get(key):undefined;
  }

  clear(){
    this.entries.clear();
    this.used=0;
  }
}
