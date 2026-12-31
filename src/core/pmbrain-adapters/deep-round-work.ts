import type { CyclePhase, PhaseResult } from '../cycle.ts';

export interface DeepRoundWork {
  evidence?: import('./round-evidence.ts').RoundEvidence;
  prioritySlugs: string[];
  deadlineAtMs?: number;
  relationPending?: number;
  entityPlan?: string[];
  saveEntityPlan?: (slugs: string[]) => Promise<void>;
  atomPlan?: string[];
  saveAtomPlan?: (slugs: string[]) => Promise<void>;
}

export function deferRoundPhase(phase: CyclePhase): PhaseResult {
  return { phase, status: 'warn', duration_ms: 0, summary: '本阶段时间额度已用完，待下轮整理', details: { round_time_reached: true } };
}

export function mixRoundWork<T>(fresh: T[], older: T[], limit: number, reservedOlder = Math.floor(limit / 5), freshStreak = 0): T[] {
  const newCount = Math.min(fresh.length, limit - Math.min(older.length, reservedOlder));
  const oldCount = Math.min(older.length, limit - newCount);
  const selected: T[] = [];
  let next = 0;
  let previous = 0;
  while (next < newCount || previous < oldCount) {
    const end = Math.min(newCount, next + 4 - freshStreak);
    freshStreak = 0;
    selected.push(...fresh.slice(next, end));
    next = end;
    if (previous < oldCount) selected.push(older[previous++]!);
  }
  return selected;
}

export function orderRoundWork<T>(items: T[], isFresh: (item: T) => boolean, limit: number, reservedOlder?: number): T[] {
  const fresh: T[] = [];
  const older: T[] = [];
  for (const item of items) (isFresh(item) ? fresh : older).push(item);
  return mixRoundWork(fresh, older, limit, reservedOlder);
}

export function planCaptureRound<T extends {slug:string;bodyBytes?:number}>(ordered:T[],priority:ReadonlySet<string>,saved?:string[]):T[]{
  if(saved){
    const bySlug=new Map(ordered.map(page=>[page.slug,page]));
    return saved.flatMap(slug=>bySlug.get(slug)??[]);
  }
  let older=0,bytes=0,full=false;
  return ordered.filter(page=>{
    if(priority.has(page.slug))return true;
    if(full)return false;
    const size=page.bodyBytes??0;
    if(older>=32||(older>0&&bytes+size>256000)){
      full=true;
      return false;
    }
    older++;
    bytes+=size;
    return true;
  });
}

type TurnPage = {slug:string; pageId?:number|string};
export function planEntityTurns<T extends TurnPage>(pages:T[], priority:ReadonlySet<string>, stored:string|null){
  let streak=0,lastOlder=0,lastFresh=0;
  if(stored){
    try {
      const state=JSON.parse(stored);
      if(Number.isInteger(state?.streak)&&state.streak>=0&&state.streak<=4)streak=state.streak;
      if(Number.isSafeInteger(state?.lastOlder)&&state.lastOlder>0)lastOlder=state.lastOlder;
      if(Number.isSafeInteger(state?.lastFresh)&&state.lastFresh>0)lastFresh=state.lastFresh;
    } catch {}
  }
  const rotate=(items:T[],after:number)=>{
    const next=items.findIndex(item=>Number(item.pageId)>after);
    return next>0?[...items.slice(next),...items.slice(0,next)]:items;
  };
  const fresh=rotate(pages.filter(page=>priority.has(page.slug)),lastFresh);
  const older=rotate(pages.filter(page=>!priority.has(page.slug)),lastOlder);
  const ordered=mixRoundWork(fresh,older,pages.length,older.length,streak);
  const advance=(submitted:ReadonlySet<T>)=>{
    for(const page of ordered){
      if(!submitted.has(page))continue;
      if(priority.has(page.slug)){
        lastFresh=Number(page.pageId);
        streak=older.length?Math.min(4,streak+1):0;
      }else{
        lastOlder=Number(page.pageId);
        streak=0;
      }
    }
    return JSON.stringify({streak,lastFresh,lastOlder});
  };
  return {ordered,advance};
}
