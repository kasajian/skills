/**
 * Purpose: Fallback session strategy for harnesses without a dedicated adapter.
 * Exports: genericStrategy.
 */

import type { SessionRecord, SessionStrategy, StrategyCapabilities } from './types.sub.ts';

export const genericStrategy: SessionStrategy = {
  name: 'generic',

  detect(): boolean {
    return true;
  },

  getCapabilities(): StrategyCapabilities {
    return {
      canListSessions: false,
      canFilterWorkspace: false,
      canRename: false
    };
  },

  async getCurrentSession(): Promise<SessionRecord | null> {
    return null;
  },

  async getSession(): Promise<SessionRecord | null> {
    return null;
  },

  async listSessions(): Promise<SessionRecord[]> {
    return [];
  },

  getRenameBlocker(): string | null {
    return null;
  },

  async renameSession(): Promise<void> {
    throw new Error(
      'Session renaming is not implemented for the generic strategy. Add a harness strategy under strategies/<agent>.sub.ts.'
    );
  }
};
