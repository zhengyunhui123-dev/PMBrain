export function sourcePassages(content:string):string[] {
  const passages:string[]=[];
  for(const match of content.matchAll(/[^。！？!?\r\n]{1,199}[。！？!?]?/gu)) {
    const passage=match[0].trim();
    if(passage) passages.push(passage);
  }
  return passages;
}
