/**
 * Shared type definitions used across client and server
 *
 * Task types are extensible: the 6 core types are always available,
 * and users can define custom types via router rules. Custom types
 * flow through the analysis pipeline and are matched during routing.
 */

export type Provider = 'gemini' | 'openai' | 'anthropic';

/** The 6 built-in task types. Custom types extend beyond this list. */
export const CORE_TASK_TYPES = [
  "coding", "math", "creative", "conversation", "analysis", "general",
] as const;

export type CoreTaskType = (typeof CORE_TASK_TYPES)[number];

export interface APIKeys {
  gemini: string;
  openai: string;
  anthropic: string;
}

export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ParameterTuning {
  temperature: number;
  top_p: number;
  max_tokens: number;
}

export interface AnalysisUpdate {
  jobId: string;
  phase: string;
  status: "pending" | "processing" | "completed" | "error";
  payload?: any;
  error?: string;
}

export interface PromptQuality {
  score: number;
  clarity: number;
  specificity: number;
  actionability: number;
  suggestions: string[];
}

export interface ConsolidatedAnalysisResult {
  intent: string;
  /** Short 2-4 word topic label for sidebar display (e.g., "Debug React Hook") */
  conversationTitle: string;
  sentiment: "positive" | "neutral" | "negative";
  sentimentDetail: string;
  style: "formal" | "casual" | "technical" | "concise" | "verbose" | "neutral";
  securityScore: number;
  securityExplanation: string;
  /** Catalog ID of the matched block reason (e.g., "prompt_injection"), set when intentOverride is active */
  blockReasonId?: string;
  taskType: string;
  complexity: "simple" | "moderate" | "complex";
  promptQuality: PromptQuality;
  /**
   * True when the consolidated LLM analysis failed and these fields are
   * conservative placeholders rather than model output. Consumers must not
   * treat degraded signals as evidence that a task is simple or cheap.
   */
  degraded?: boolean;

  // --- Model selection hints (LLM-assessed) ---

  /** Does the user explicitly want a fast, brief answer? */
  isSpeedCritical: boolean;
  /** Is this a trivial/routine task (translation, simple lookup, formatting)? */
  isSimpleTask: boolean;
  /** Does this need extended thinking, multi-step reasoning, or complex analysis? */
  requiresDeepReasoning: boolean;
  /** Does this require image/video/audio processing? */
  requiresMultimodal: boolean;
  /** Is this substantive creative writing (story, article, email, speech) — not just "tell me a joke"? */
  isSubstantiveCreative: boolean;
  /** Does this warrant deep, multi-source research taking several minutes? */
  useDeepResearch: boolean;
  /** Does this query require current/real-time information from the internet? */
  requiresWebSearch: boolean;
  /** How relevant is conversation history to interpreting this latest message? */
  contextRelevance: "none" | "low" | "high";
}

export interface RouterRule {
  id: string;
  name: string;
  enabled: boolean;
  conditions: {
    taskTypes?: string[];
    /** Descriptions for custom (non-core) task types — injected into LLM prompt */
    taskTypeDescriptions?: Record<string, string>;
    complexity?: string[];
    securityScoreMax?: number;
    promptLengthMin?: number;
    promptLengthMax?: number;
    customRegex?: string;
    /** When true, rule only matches queries that require web search */
    requiresWebSearch?: boolean;
  };
  modelPriority: string[];
  reasoning: string;
}

/** Status of demo mode, returned by GET /api/demo-status */
export interface DemoStatus {
  enabled: boolean;
  remainingMessages: number;
  maxMessages: number;
  budgetExhausted: boolean;
}

export interface RouterConfig {
  id: string;
  orgId: string;
  userId: string | null;
  version: number;
  rules: RouterRule[];
  catchAll: string[];
  createdBy: string;
  createdAt: Date;
  isActive: boolean;
}
