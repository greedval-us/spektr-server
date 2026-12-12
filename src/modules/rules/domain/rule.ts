export type Rule = {
  kind: 'phrase' | 'sender';
  value: string;
  priority: number;
  ruleId?: string | null;
  collectionId?: string | null;
  collectionName?: string | null;
  comment?: string | null;
};

export type RuleMatch = Rule & { matchedText: string };
export type MatchInput = { senderId?: string | null; text?: string; caption?: string };
export type MatchRules = (
  message: MatchInput, allowsRule?: (rule: Rule) => boolean, collectionId?: string | null, minPriority?: number,
) => RuleMatch[];
export type CompiledRule = { rule: Rule; key: string; stem: string | null; order: number };
export type MatchRange = { start: number; end: number } | null;
export type RuleHits = Map<CompiledRule, MatchRange>;
