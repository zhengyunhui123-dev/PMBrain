import type { CliRuntime } from '../cli-runner.js';
import { preflightCliRuntime } from '../cli-runner.js';
import type { DesktopLogger } from '../logs.js';

export class RuntimePreflightController {
  private pending: Promise<void> | null = null;

  constructor(
    private readonly runtime: () => CliRuntime,
    private readonly getLogger: () => DesktopLogger | null,
    private readonly verify = preflightCliRuntime,
  ) {}

  warmup(): void {
    if (this.pending || !this.runtime().packaged) return;
    this.pending = this.verifyRuntime();
    void this.pending.catch(() => {});
  }

  async ensureReady(): Promise<void> {
    this.warmup();
    const pending = this.pending;
    try {
      await pending;
    } catch (error) {
      if (this.pending === pending) this.pending = null;
      throw error;
    }
  }

  private async verifyRuntime(): Promise<void> {
    try {
      const result = await this.verify(this.runtime());
      if (!result) return;
      this.getLogger()?.write(
        'runtime',
        `Verified ${result.arch}-${result.flavor} Bun ${result.bunRevision} on Windows ${result.windowsRelease}`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.getLogger()?.write('runtime', `Runtime preflight failed: ${message}`);
      throw error;
    }
  }
}
