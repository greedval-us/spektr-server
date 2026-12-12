import type {
  Catalog, CheckedAssignment, PolicyRow, Revision, Scenario, ScenarioFields, SelectedChat, Selection,
} from '../domain/capture.ts';

export type Mutation<T> = { result: T; accounts: string[] };
type Empty = Record<string, never>;
export type CatalogQuery = { supportsPaging?: boolean };
export type SendCatalog = (frame: Partial<Catalog>) => Promise<void>;

export interface PolicyReader {
  revisions(scope?: string[]): Promise<Map<string, string>>;
  policies(accounts: string[]): Promise<Map<string, PolicyRow[]>>;
}

// Reads in a write transaction must see that write. Publication waits for commit.
export interface CaptureTransaction extends PolicyReader {
  save(input: ScenarioFields & Revision): Promise<Mutation<Scenario>>;
  remove(input: Revision): Promise<Mutation<Empty>>;
  assign(input: CheckedAssignment): Promise<Mutation<Empty>>;
}

export interface CaptureRepository extends PolicyReader {
  list(query?: CatalogQuery): Promise<Catalog>;
  stream(send: SendCatalog): Promise<void>;
  selected(selection: Selection): Promise<{ memberships: SelectedChat[] }>;
  transaction<T>(run: (writer: CaptureTransaction) => Promise<T>): Promise<T>;
}
