import type { Membership } from '../../sessions/domain/membership.ts';

export type Selection = { accountName: string; userId: string; chatIds: string[] };
export type ChatState = { chatId: string; paused: boolean; scenarioId: string };
export type Assignment = Selection & {
  paused?: boolean; scenarioId?: string; expectedScenarioVersion?: string; expected?: ChatState[];
};
export type CheckedAssignment = Selection & {
  paused: boolean | undefined; scenarioId: string | undefined; expectedScenarioVersion: string;
  expected: ReadonlyMap<string, ChatState> | undefined;
};
export type SelectedChat = Membership & {
  paused?: boolean; scenarioId?: string; scenarioName?: string; scenarioVersion?: string;
};
export type Revision = { id: string; version: string };
export type ScenarioFields = { name: string; collectionId: string; minPriority: number };
export type Scenario = Revision & ScenarioFields & { usageCount: number };
export type Catalog = { scenarios: Scenario[]; collections: (Revision & { name: string })[] };
export type PolicyRow = {
  account: string; userId: string; chatId: string; paused: boolean;
  collectionId: string | null; minPriority: number | null;
};
