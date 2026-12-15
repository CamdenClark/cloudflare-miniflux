import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import type { Env } from '../types';
import { refreshFeed } from './service';

export { scheduled } from './service';

export class RefreshWorkflow extends WorkflowEntrypoint<Env, { feedId: number }> {
  async run(event: WorkflowEvent<{ feedId: number }>, step: WorkflowStep) {
    // Each failed poll is counted once. Subsequent attempts follow next_check_at.
    await step.do(
      'Refresh feed',
      { retries: { limit: 0, delay: '1 second' }, timeout: '10 minutes' },
      async () => {
        await refreshFeed(this.env, event.payload.feedId);
      },
    );
  }
}
