import { beforeEach } from 'vitest';
import { createLogger } from '../src/utils/logger.js';
import { resetPcbCommandGroupsForTests } from '../src/tools/pcb-command-group.js';

createLogger({ LOG_LEVEL: 'silent' });

// PCB command-group / writer-admission state is process-global: a dangling marker left by
// one test's unknown outcome must not refuse the next test's write.
beforeEach(() => {
  resetPcbCommandGroupsForTests();
});
