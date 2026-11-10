import type {
  VirtualCard,
  MarketOrder,
  TaxLot,
  TaxDisposalEvent,
  UserAiConfig
} from '../../../../packages/shared/src/types/index.ts';
import { resetTestDatabase } from './kysely.ts';

/**
 * Ephemeral state store reserved exclusively for Labs-gated simulated modules
 * and unit-test helpers. Core users, device keys, lockouts, ledger entries,
 * action plans, sagas, webhooks, payees, and outbox live in PostgreSQL via Kysely.
 */
export class MemoryStore {
  virtualCards = new Map<string, VirtualCard>();
  userCards = new Map<string, Set<string>>();
  marketOrders = new Map<string, MarketOrder>();
  taxLots = new Map<string, TaxLot>();
  taxDisposals: TaxDisposalEvent[] = [];
  userAiConfigs = new Map<string, UserAiConfig>();

  async clear(): Promise<void> {
    this.virtualCards.clear();
    this.userCards.clear();
    this.marketOrders.clear();
    this.taxLots.clear();
    this.taxDisposals = [];
    this.userAiConfigs.clear();
    await resetTestDatabase();
  }
}

export const db = new MemoryStore();
