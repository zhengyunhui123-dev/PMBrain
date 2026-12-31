import { syncPhasePages } from '../../core/cycle.ts';
import type { MaintenanceCheckpoint } from './types';

type ChangedPage = { sourceId: string; slug: string };
type Scan = {
  paths: readonly string[];
  checked: number;
  unchanged: number;
  entries: readonly unknown[];
  nextRoundPaths?: readonly string[];
};

export class DeepTaskPlan {
  private readonly changes = new Map<string, Set<string>>();
  private recovered?: Promise<Map<string, Set<string>>>;
  readonly finalized = new Set<string>();
  readonly ocrChecked = new Set<string>();

  constructor(private checkpoint: MaintenanceCheckpoint, private recover: () => Promise<ChangedPage[]>) {}

  canSeal(scan: Scan) {
    return scan.checked === scan.paths.length && scan.unchanged === scan.checked &&
      !scan.entries.length && !scan.nextRoundPaths?.length;
  }

  private async recoverChanges() {
    const result = new Map<string, Set<string>>();
    for (const {sourceId, slug} of await this.recover()) {
      let items = result.get(sourceId);
      if (!items) result.set(sourceId, items = new Set());
      items.add(slug);
    }
    return result;
  }

  async priority(sourceId: string, includeKnowledge: boolean) {
    const phases = this.checkpoint.phases[sourceId] ?? [];
    let changed = this.changes.get(sourceId);
    if (!changed) {
      const saved = syncPhasePages(phases.find(phase => phase.phase === 'sync'));
      changed = saved === undefined
        ? (await (this.recovered ??= this.recoverChanges())).get(sourceId) ?? new Set<string>()
        : new Set(saved);
      this.changes.set(sourceId, changed);
    }
    if (!includeKnowledge) return [...changed];
    const priority = new Set(changed);
    for (const phase of phases) {
      const refs = phase.details.knowledge_created_refs;
      if (!Array.isArray(refs)) continue;
      for (const value of refs) {
        if (typeof value !== 'string') continue;
        let ref: unknown;
        try { ref = JSON.parse(value); } catch { continue; }
        if (Array.isArray(ref) && ref[0] === sourceId && typeof ref[1] === 'string') priority.add(ref[1]);
      }
    }
    return [...priority];
  }
}
