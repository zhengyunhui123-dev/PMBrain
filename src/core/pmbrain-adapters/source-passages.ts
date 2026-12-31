export function sourcePassages(content:string):string[] {
  return sourcePassageRanges(content).map(range=>range.text);
}

export function sourcePassageRanges(content:string) {
  const passages:{text:string;start:number;end:number}[]=[];
  for(const match of content.matchAll(/[^。！？!?\r\n]{1,199}[。！？!?]?/gu)) {
    const passage=match[0].trim();
    if(!passage) continue;
    const start=match.index+match[0].length-match[0].trimStart().length;
    passages.push({text:passage,start,end:start+passage.length});
  }
  return passages;
}
