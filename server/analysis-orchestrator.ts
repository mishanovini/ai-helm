import { WebSocket } from "ws";
import { runConsolidatedAnalysis, buildDegradedAnalysis } from "./consolidated-analysis";
import { anthropicRejectsSampling } from "./anthropic-params";
import { isReasoningModel } from "./openai-params";
import {
  optimizePrompt,
  tuneParameters,
  validateResponse
} from "./universal-analysis";
import { generateDeepResearchResponse } from "./response-generator";
import { scanForSensitiveData } from "./dlp-scanner";
import {
  selectOptimalModel,
  selectAnalysisModel,
  estimateCost,
  MODEL_CATALOG,
  AvailableProviders,
  ModelOption,
  type CostTier,
  type Provider,
} from "../shared/model-selection";
import { evaluateRules, extractCustomTaskTypes } from "./dynamic-router";
import { generateResponse, generateResponseStream } from "./response-generator";
import { buildSystemContext } from "./system-context";
import { storage } from "./storage";
import type { APIKeys, ConversationMessage, AnalysisUpdate, ConsolidatedAnalysisResult, RouterRule } from "../shared/types";

export type { APIKeys, ConversationMessage, AnalysisUpdate };

export interface AnalysisJob {
  jobId: string;
  message: string;
  conversationHistory: ConversationMessage[];
  apiKeys: APIKeys;
  userId?: string | null;
  orgId?: string | null;
  conversationId?: string | null;
  signal?: AbortSignal;
  /** System prompt from an active AI assistant preset (Phase D) */
  systemPrompt?: string | null;
  /**
   * Callback to request deep research confirmation from the client.
   * Returns true if the user confirms, false if they decline.
   * Undefined if no confirmation mechanism is available.
   */
  requestDeepResearchConfirmation?: () => Promise<boolean>;
}

// Default security threshold if org settings not available
const DEFAULT_SECURITY_THRESHOLD = 8;

/** Result returned after a job completes, used for demo cost tracking */
export interface AnalysisJobResult {
  estimatedCost?: number;
}

export async function runAnalysisJob(
  job: AnalysisJob,
  ws: WebSocket
): Promise<AnalysisJobResult | undefined> {
  const { jobId, message, conversationHistory, apiKeys } = job;

  const results: any = {};
  let hasError = false;
  const startTime = Date.now();

  /** Per-phase timing tracker (persisted in analysisLogs.parameters) */
  const phaseTimings: Record<string, number> = {};
  let phaseStart = startTime;

  const sendUpdate = (phase: string, status: AnalysisUpdate["status"], payload?: any, error?: string) => {
    const update: AnalysisUpdate = { jobId, phase, status, payload, error };
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(update));
    }
  };

  try {
    // Determine available providers and select cheapest model for analysis
    const providers: AvailableProviders = {
      gemini: !!apiKeys.gemini,
      openai: !!apiKeys.openai,
      anthropic: !!apiKeys.anthropic
    };

    // Build list of models available with the user's API keys (used for retry upgrades)
    const availableModels = MODEL_CATALOG.filter(m => providers[m.provider]);

    // Analysis NEVER runs on a reasoning model (operator directive 2026-08-20):
    // it is a serial, latency-critical role, and price-only selection had put
    // gpt-5-nano's hidden thinking phase in front of every request (10-30s).
    // selectAnalysisModel returns null rather than a reasoning model; in that
    // case LLM analysis is skipped entirely and generation continues degraded.
    const analysisModel = selectAnalysisModel(providers);

    if (availableModels.length === 0) {
      sendUpdate("complete", "error", undefined, "No API keys available");
      return;
    }

    if (!analysisModel) {
      console.warn(
        "[analysis] Providers are configured but none offers a non-reasoning " +
        "model for the analysis role — skipping LLM analysis (policy: analysis " +
        "never runs on a reasoning model). Responses will use degraded routing."
      );
    }

    let analysisApiKey = analysisModel ? (apiKeys[analysisModel.provider] || '') : '';

    // Fallback analysis models from other providers in case the primary has a
    // broken key. Same invariant: reasoning models are never eligible.
    const analysisFallbacks = MODEL_CATALOG
      .filter(m =>
        providers[m.provider]
        && !isReasoningModel(m.model)
        && (!analysisModel || m.provider !== analysisModel.provider))
      .sort((a, b) => (a.costTier === "ultra-low" ? -1 : a.costTier === "low" ? 0 : 1));

    // ========================================================================
    // Phase 0: DLP Scan — detect sensitive data before sending to LLMs
    // ========================================================================

    const dlpResult = scanForSensitiveData(message);
    if (dlpResult.hasSensitiveData) {
      sendUpdate("dlp_warning", "completed", {
        findings: dlpResult.findings,
        summary: dlpResult.summary,
        redacted: true,
      });
      console.warn(`DLP: ${dlpResult.summary} — redacting before LLM calls`);
    }

    // Use redacted message for ALL LLM calls — sensitive data never leaves AI Helm
    const safeMessage = dlpResult.hasSensitiveData
      ? dlpResult.redactedMessage
      : message;

    // Also redact any PII in conversation history (prior messages may contain sensitive data)
    const safeHistory = conversationHistory.map(msg => {
      const scan = scanForSensitiveData(msg.content);
      return scan.hasSensitiveData
        ? { ...msg, content: scan.redactedMessage }
        : msg;
    });

    phaseTimings.dlpScanMs = Date.now() - phaseStart;
    phaseStart = Date.now();

    // ========================================================================
    // Phase 0.5: Load custom task types from router config
    // ========================================================================

    // Custom types from router rules are injected into the analysis prompt
    // so the LLM can classify messages into custom categories.
    let customTaskTypes: { type: string; description: string }[] = [];
    try {
      const orgId = job.orgId || "";
      const routerConfig = orgId
        ? (await storage.getActiveRouterConfig(orgId, job.userId)
          || await storage.getActiveRouterConfig(orgId))
        : undefined;
      if (routerConfig) {
        const rules = (routerConfig.rules as RouterRule[]) || [];
        customTaskTypes = extractCustomTaskTypes(rules);
      }
    } catch {
      // Non-critical — proceed with core types only
    }

    // ========================================================================
    // Phase 1: Consolidated Analysis (single LLM call replaces 4 separate calls)
    // ========================================================================

    // Send processing updates for all phases at once
    sendUpdate("intent", "processing");
    sendUpdate("sentiment", "processing");
    sendUpdate("style", "processing");
    sendUpdate("security", "processing");

    let analysis: ConsolidatedAnalysisResult | undefined;
    if (!analysisModel) {
      // Policy: no reasoning model may serve the analysis role, and no
      // non-reasoning model is configured — skip LLM analysis, keep answering.
      analysis = buildDegradedAnalysis(safeMessage);
    } else try {
      analysis = await runConsolidatedAnalysis(safeMessage, analysisModel, analysisApiKey, customTaskTypes, safeHistory);
    } catch (firstError: any) {
      console.warn(`Consolidated analysis failed with ${analysisModel.provider}: ${firstError.message}`);
      // Primary analysis model failed — try fallback providers before giving up
      for (const fallbackModel of analysisFallbacks) {
        const fallbackKey = apiKeys[fallbackModel.provider] || '';
        try {
          console.warn(
            `Analysis failed with ${analysisModel.provider}, retrying with ${fallbackModel.provider}`
          );
          analysis = await runConsolidatedAnalysis(safeMessage, fallbackModel, fallbackKey, customTaskTypes, safeHistory);
          // Update analysis model/key for subsequent phases (prompt opt, param tuning, validation)
          Object.assign(analysisModel, fallbackModel);
          analysisApiKey = fallbackKey;
          break;
        } catch {
          // This fallback also failed — try next
        }
      }

      if (!analysis) {
        // Every provider failed. Degrade and CONTINUE — do not abort the request.
        //
        // Aborting here would be a regression: before 400/404/429 were rethrown,
        // those errors degraded silently inside runConsolidatedAnalysis and the
        // user still got an answer. Rethrowing is right (it lets the
        // cross-provider retry above actually run), but the end state must still
        // be "answer with reduced intelligence", not "no answer at all".
        console.error(
          `[analysis] All providers failed — continuing with degraded analysis. ` +
          `Last error: ${firstError?.message ?? firstError}`
        );
        analysis = buildDegradedAnalysis(safeMessage);
      }
    }

    // When the consolidated call failed and we are running on placeholder values,
    // say so. Reporting these phases as plainly "completed" is what made a dead
    // analysis pipeline look like a healthy one.
    if (analysis.degraded) {
      console.warn(
        "[analysis] DEGRADED — consolidated analysis did not return LLM output; " +
        "routing signals are placeholders, prompt quality is unavailable."
      );
      sendUpdate("analysis_degraded", "completed", {
        degraded: true,
        message:
          "AI analysis was unavailable for this message, so classification fell back " +
          "to safe defaults. Model choice and prompt quality are not AI-derived.",
      });
    }

    // Emit individual phase completions from the consolidated result (for UI compatibility)
    results.intent = analysis.intent;
    sendUpdate("intent", "completed", { intent: analysis.intent, degraded: analysis.degraded });

    results.sentiment = analysis.sentiment;
    results.sentimentDetail = analysis.sentimentDetail;
    sendUpdate("sentiment", "completed", {
      sentiment: analysis.sentiment,
      sentimentDetail: analysis.sentimentDetail
    });

    results.style = analysis.style;
    sendUpdate("style", "completed", { style: analysis.style });

    results.securityScore = analysis.securityScore;
    // When DLP has already redacted sensitive data, override the LLM's explanation
    // which often incorrectly claims the request was "blocked". The request was NOT
    // blocked — the sensitive data was masked and the prompt was processed normally.
    if (dlpResult.hasSensitiveData) {
      results.securityExplanation =
        `Sensitive data detected (${dlpResult.summary}) and automatically redacted before processing. ` +
        "Your prompt was still answered — no sensitive data was sent to any AI provider.";
    } else {
      results.securityExplanation = analysis.securityExplanation;
    }
    sendUpdate("security", "completed", {
      securityScore: analysis.securityScore,
      securityExplanation: results.securityExplanation,
      // A degraded score is 0 by construction, which can never trip the halt
      // threshold below. Flag it so "no risk detected" is not confused with
      // "risk was never assessed".
      degraded: analysis.degraded,
    });
    if (analysis.degraded) {
      console.warn(
        "[security] Screening did NOT run for this message — score defaulted to 0 " +
        "and the halt threshold cannot fire."
      );
    }

    // Send prompt quality data
    results.promptQuality = analysis.promptQuality;
    sendUpdate("promptQuality", "completed", {
      promptQuality: analysis.promptQuality
    });

    // Store task type and complexity for model selection and logging
    results.taskType = analysis.taskType;
    results.complexity = analysis.complexity;

    phaseTimings.analysisMs = Date.now() - phaseStart;
    phaseStart = Date.now();

    // ========================================================================
    // Security Threshold Halt
    // ========================================================================

    let securityThreshold = DEFAULT_SECURITY_THRESHOLD;
    if (job.orgId) {
      try {
        const org = await storage.getOrganization(job.orgId);
        if (org?.settings?.securityThreshold != null) {
          securityThreshold = org.settings.securityThreshold;
        }
      } catch {
        // Use default threshold on error
      }
    }

    if (analysis.securityScore >= securityThreshold) {
      sendUpdate("security_halt", "error", {
        score: analysis.securityScore,
        threshold: securityThreshold,
        explanation: analysis.securityExplanation
      });

      // Log the halted request
      if (job.userId) {
        try {
          await storage.createAnalysisLog({
            userId: job.userId,
            intent: analysis.intent,
            sentiment: analysis.sentiment,
            style: analysis.style,
            securityScore: analysis.securityScore,
            securityHalted: true,
            taskType: analysis.taskType,
            complexity: analysis.complexity,
            promptQualityScore: analysis.promptQuality.score,
            promptClarity: analysis.promptQuality.clarity,
            promptSpecificity: analysis.promptQuality.specificity,
            promptActionability: analysis.promptQuality.actionability,
            responseTimeMs: Date.now() - startTime,
            parameters: {
              ...(analysis.blockReasonId ? { blockReasonId: analysis.blockReasonId } : {}),
            } as any,
          });
        } catch {
          // Non-critical: log failure doesn't block the pipeline
        }
      }

      // Persist the security block as a system message so it's visible when
      // the user revisits this conversation later.
      // Use the analysis explanation (which has been regex-overridden for confirmed
      // threats, so it won't contain fabricated LLM output).
      const blockMessage = `Request blocked: security score ${analysis.securityScore}/10 exceeds threshold ${securityThreshold}. ${analysis.securityExplanation || "Contact your admin if you believe this is an error."}`;

      if (job.userId && job.conversationId) {
        try {
          await storage.createMessage({
            conversationId: job.conversationId,
            role: "system",
            content: blockMessage,
          });

          // Set conversation title so it doesn't appear as "New conversation"
          const conv = await storage.getConversation(job.conversationId);
          if (conv && !conv.title) {
            const title = analysis.conversationTitle || analysis.intent.substring(0, 40);
            await storage.updateConversationTitle(job.conversationId, title);
          }

          // Persist analysis snapshot so the panel is populated on revisit
          await storage.updateConversationAnalysis(job.conversationId, {
            intent: analysis.intent,
            sentiment: analysis.sentiment,
            sentimentDetail: analysis.sentimentDetail,
            style: analysis.style,
            securityScore: analysis.securityScore,
            securityExplanation: analysis.securityExplanation,
            securityHalted: true,
            securityThreshold,
            promptQuality: analysis.promptQuality,
          });
        } catch {
          // Non-critical: persistence failure doesn't block the pipeline
        }
      }

      sendUpdate("complete", "error", undefined, blockMessage);
      return;
    }

    // ========================================================================
    // Phase 1.5: Deep Research Confirmation (mid-pipeline)
    // ========================================================================
    // If the LLM analysis recommends deep research, pause and ask the client
    // for confirmation before proceeding to model selection.

    let useDeepResearch = false;
    if (analysis.useDeepResearch && job.requestDeepResearchConfirmation) {
      sendUpdate("deep_research_confirm", "processing", {
        reasoning: "The analysis pipeline determined this request would benefit from deep, multi-source research.",
      });

      useDeepResearch = await job.requestDeepResearchConfirmation();

      sendUpdate("deep_research_confirm", "completed", { confirmed: useDeepResearch });

      // Sync analysis value with user's choice so downstream logic
      // (model selection, logging) reflects the confirmed decision
      analysis.useDeepResearch = useDeepResearch;
    }

    // ========================================================================
    // Phase 2: Model Selection
    // ========================================================================

    sendUpdate("model", "processing");
    try {
      const availableProviders: AvailableProviders = {
        gemini: !!apiKeys.gemini,
        openai: !!apiKeys.openai,
        anthropic: !!apiKeys.anthropic
      };

      const fullContext = safeHistory.length > 0
        ? `${safeHistory.map(msg => `${msg.role}: ${msg.content}`).join('\n')}\nuser: ${safeMessage}`
        : safeMessage;

      // Try dynamic router first, fall back to intelligent selection
      const routerResult = await evaluateRules(
        { message: safeMessage, analysis, availableProviders },
        job.orgId,
        job.userId
      );

      if (routerResult) {
        results.selectedModel = routerResult.model;
        results.modelReasoning = routerResult.reasoning;
        results.fallbackModel = routerResult.fallback;
        results.routerRuleMatched = routerResult.matchedRuleId;
      } else {
        // Pass LLM-derived classification for model selection.
        // Use safeMessage (current message only) — the LLM analysis already
        // considers conversation history separately.
        const selection = selectOptimalModel(safeMessage, availableProviders, {
          taskType: analysis.taskType,
          complexity: analysis.complexity,
          isSpeedCritical: analysis.isSpeedCritical,
          isSimpleTask: analysis.isSimpleTask,
          requiresDeepReasoning: analysis.requiresDeepReasoning,
          requiresMultimodal: analysis.requiresMultimodal,
          isSubstantiveCreative: analysis.isSubstantiveCreative,
          useDeepResearch: analysis.useDeepResearch,
          requiresWebSearch: analysis.requiresWebSearch,
          degraded: analysis.degraded,
        });
        results.selectedModel = selection.primary;
        results.modelReasoning = selection.reasoning;
        results.fallbackModel = selection.fallback;
      }

      const estimatedInputTokens = Math.ceil(fullContext.length / 4);
      const costEstimate = estimateCost(results.selectedModel, estimatedInputTokens, 500);
      results.estimatedCost = costEstimate;

      // Notify the client when web search is active so the UI can surface an indicator
      if (analysis.requiresWebSearch) {
        sendUpdate("web_search", "processing", { active: true });
      }

      sendUpdate("model", "completed", {
        selectedModel: results.selectedModel.model,
        modelDisplayName: results.selectedModel.displayName,
        modelProvider: results.selectedModel.provider,
        reasoning: results.modelReasoning,
        fallbackModel: results.fallbackModel?.displayName || null,
        estimatedCost: costEstimate.displayText,
        routerRuleMatched: results.routerRuleMatched || null,
        webSearch: analysis.requiresWebSearch,
        costBreakdown: {
          input: estimatedInputTokens,
          output: 500,
          total: costEstimate.displayText
        }
      });
    } catch (error: any) {
      sendUpdate("model", "error", undefined, error.message);
      hasError = true;
    }

    if (hasError) {
      sendUpdate("complete", "error", undefined, "Model selection failed");
      return;
    }

    phaseTimings.modelSelectionMs = Date.now() - phaseStart;
    phaseStart = Date.now();

    // ========================================================================
    // Phase 3: Prompt Optimization
    // ========================================================================

    sendUpdate("prompt", "processing");
    if (!analysisModel) {
      results.optimizedPrompt = safeMessage;
      sendUpdate("prompt", "completed", { optimizedPrompt: safeMessage, fallback: true });
    } else try {
      const result = await optimizePrompt(
        safeMessage, // Redacted — PII never leaves AI Helm
        safeHistory,
        analysis.intent,
        analysis.sentiment,
        analysis.style,
        analysisModel,
        analysisApiKey
      );
      results.optimizedPrompt = result.optimizedPrompt;
      sendUpdate("prompt", "completed", { optimizedPrompt: result.optimizedPrompt });
    } catch (error: any) {
      console.warn(`Prompt optimization failed: ${error.message}`);
      results.optimizedPrompt = safeMessage; // Fallback to redacted message
      sendUpdate("prompt", "completed", { optimizedPrompt: safeMessage, fallback: true });
    }

    phaseTimings.promptOptMs = Date.now() - phaseStart;
    phaseStart = Date.now();

    // ========================================================================
    // Phase 4: Parameter Tuning
    // ========================================================================

    sendUpdate("parameters", "processing");

    // Modern reasoning-era models (Claude 4.7+/5, gpt-5 family) reject explicit
    // temperature/top_p — the provider param gates strip them from the request.
    // Spending an LLM round-trip (~5-10s, observed live) computing values that
    // are then discarded was pure latency; only max_tokens survives, and a
    // generous static ceiling serves that. Sampling-capable models (Gemini,
    // Haiku, the 4.6 generation) still get real tuning.
    const targetModel = results.selectedModel.model;
    const samplingIgnored =
      results.selectedModel.provider === "anthropic"
        ? anthropicRejectsSampling(targetModel)
        : results.selectedModel.provider === "openai"
          ? isReasoningModel(targetModel)
          : false;

    if (samplingIgnored) {
      results.parameters = { temperature: 0.7, top_p: 1.0, max_tokens: 8192 };
      sendUpdate("parameters", "completed", {
        parameters: results.parameters,
        skipped: true,
        reason: `${results.selectedModel.displayName} ignores sampling parameters — tuning skipped`,
      });
    } else if (!analysisModel) {
      results.parameters = { temperature: 0.7, top_p: 1.0, max_tokens: 8192 };
      sendUpdate("parameters", "completed", { parameters: results.parameters, fallback: true });
    } else {
      try {
        const parametersResult = await tuneParameters(
          results.intent,
          results.sentiment,
          results.selectedModel.model,
          results.optimizedPrompt,
          analysisModel,
          analysisApiKey
        );
        results.parameters = parametersResult;
        sendUpdate("parameters", "completed", { parameters: parametersResult });
      } catch (error: any) {
        console.warn(`Parameter tuning failed: ${error.message}`);
        results.parameters = { temperature: 0.7, top_p: 1.0, max_tokens: 1000 };
        sendUpdate("parameters", "completed", { parameters: results.parameters, fallback: true });
      }
    }

    phaseTimings.paramTuningMs = Date.now() - phaseStart;
    phaseStart = Date.now();

    // ========================================================================
    // Phase 4.5: Build System Context
    // ========================================================================
    // Constructs the system prompt from base context, user history, and
    // any active AI assistant preset. Injected per-provider in generation.

    let resolvedSystemPrompt: string | undefined;
    try {
      resolvedSystemPrompt = await buildSystemContext(job.userId, job.systemPrompt);
    } catch {
      // Non-critical: proceed without system context
    }

    phaseTimings.systemContextMs = Date.now() - phaseStart;
    phaseStart = Date.now();

    // ========================================================================
    // Phase 5+6: Generate AI Response
    // ========================================================================

    let aiResponse = "";
    let currentModel: ModelOption = results.selectedModel;
    let retryCount = 0;
    let totalGenerationMs = 0;
    let totalValidationMs = 0;
    const providerFailures: ProviderFailure[] = [];
    const retryAttempts: RetryAttempt[] = [];

    // ---- Deep Research path: Gemini Interactions API (long-running) ----
    if (useDeepResearch && apiKeys.gemini) {
      sendUpdate("generating", "processing", { deepResearch: true });
      const genStart = Date.now();
      try {
        aiResponse = await generateDeepResearchResponse(
          results.optimizedPrompt,
          apiKeys.gemini,
          (status) => sendUpdate("deep_research_progress", "processing", { message: status }),
          job.signal,
        );
        phaseTimings.generationMs = Date.now() - genStart;

        sendUpdate("generating", "completed", {
          message: `Deep research completed using Gemini Deep Research`
        });

        // Send final response
        sendUpdate("response", "completed", { response: aiResponse });

        // Run validation once for analytics (non-blocking)
        try {
          if (!analysisModel) throw new Error("validation skipped: no analysis model");
          const validation = await validateResponse(
            safeMessage, results.intent, aiResponse, analysisModel, analysisApiKey
          );
          sendUpdate("validating", "completed", {
            userSummary: validation.userSummary,
            validation: validation.validation,
            passed: validation.passed,
          });
          sendUpdate("complete", "completed", {
            userSummary: validation.userSummary,
            validation: validation.validation,
          });
        } catch {
          sendUpdate("complete", "completed");
        }
      // Track model for analytics
      results.finalModel = results.selectedModel;
      results.retryCount = 0;

      } catch (error: any) {
        phaseTimings.generationMs = Date.now() - genStart;
        if (error.name === "AbortError") {
          // Cancelled by user
          sendUpdate("cancelled", "completed");
        } else {
          console.error(`Deep research failed: ${error.message}`);
          sendUpdate("generating", "error", undefined, `Deep research failed: ${error.message}`);
          sendUpdate("complete", "error", undefined, error.message);
        }
        hasError = true;
      }
    } else {
    // ---- Standard streaming generation with retry loop ----

    // If generation fails (provider down, rate limit, auth error), reroute to
    // an alternative provider. If validation detects a poor response, retry
    // with a more capable model.

    const MAX_RETRIES = 2;
    let currentParameters = { ...results.parameters };
    const failedProviders = new Set<Provider>();

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      // --- Phase 5: Generate ---
      aiResponse = "";
      sendUpdate("generating", "processing");
      const genStart = Date.now();
      try {
        aiResponse = await generateResponseStream(
          results.optimizedPrompt,
          safeHistory,
          currentModel.provider,
          currentModel.model,
          currentParameters,
          apiKeys,
          (token: string) => {
            sendUpdate("response_chunk", "processing", { token });
          },
          job.signal,
          resolvedSystemPrompt,
          analysis.requiresWebSearch
        );
        totalGenerationMs += Date.now() - genStart;

        const costLabel = results.estimatedCost?.displayText ?? "~$0.001";
        sendUpdate("generating", "completed", {
          message: `Response generated using ${currentModel.displayName} (${costLabel})`
        });
      } catch (generationError: any) {
        totalGenerationMs += Date.now() - genStart;
        // Track this provider failure
        failedProviders.add(currentModel.provider);
        providerFailures.push({
          provider: currentModel.provider,
          model: currentModel.model,
          error: generationError.message,
          timestamp: new Date().toISOString(),
        });

        console.warn(
          `Generation failed with ${currentModel.provider}/${currentModel.model}: ${generationError.message}`
        );

        // Try to find an alternative model from a different provider
        const alternative = selectAlternativeModel(
          currentModel,
          availableModels,
          failedProviders
        );

        if (!alternative) {
          // No alternatives — break with error
          sendUpdate("generating", "error", undefined, generationError.message);
          sendUpdate("response", "error", undefined, generationError.message);
          hasError = true;
          break;
        }

        // Notify client about provider failure and rerouting (include status page URL)
        sendUpdate("provider_error", "processing", {
          failedProvider: currentModel.provider,
          failedModel: currentModel.displayName,
          error: generationError.message,
          nextProvider: alternative.provider,
          nextModel: alternative.displayName,
          statusPageUrl: PROVIDER_STATUS_URLS[currentModel.provider],
        });

        // Clear any partial streamed response
        sendUpdate("response_clear", "processing");

        // Record retry attempt details for analytics
        retryCount++;
        retryAttempts.push({
          attempt: retryCount,
          type: "provider_failure",
          fromModel: currentModel.model,
          fromProvider: currentModel.provider,
          toModel: alternative.model,
          toProvider: alternative.provider,
          reason: generationError.message,
        });

        // Switch to alternative model
        currentModel = alternative;

        // Recalculate cost estimate
        const estimatedInputTokens = Math.ceil(
          (results.optimizedPrompt.length +
            safeHistory.reduce((sum, m) => sum + m.content.length, 0)) / 4
        );
        results.estimatedCost = estimateCost(currentModel, estimatedInputTokens, 500);

        continue; // Retry with the alternative model
      }

      // --- Phase 6: Validate ---
      sendUpdate("validating", "processing");
      const valStart = Date.now();

      if (!analysisModel) {
        // No analysis model -> no LLM validation. Accept the response rather
        // than burning retries on a check we cannot run.
        sendUpdate("validating", "completed", {
          userSummary: "Validation unavailable (no non-reasoning analysis model configured)",
          validation: "skipped",
          passed: true,
        });
        sendUpdate("response", "completed", { response: aiResponse });
        sendUpdate("complete", "completed", {
          userSummary: "Validation unavailable (no non-reasoning analysis model configured)",
          validation: "skipped",
        });
        break;
      }

      try {
        const validation = await validateResponse(
          safeMessage,
          results.intent,
          aiResponse,
          analysisModel,
          analysisApiKey
        );

        totalValidationMs += Date.now() - valStart;

        if (validation.passed || attempt === MAX_RETRIES) {
          // Accept this response — either it passed or we've exhausted retries
          sendUpdate("validating", "completed", {
            userSummary: validation.userSummary,
            validation: validation.validation,
            passed: validation.passed,
            failReason: validation.failReason,
          });

          // Send final response
          sendUpdate("response", "completed", { response: aiResponse });
          sendUpdate("complete", "completed", {
            userSummary: validation.userSummary,
            validation: validation.validation,
          });
          break;
        }

        // Response failed validation — try to upgrade model
        const upgradeModel = selectUpgradeModel(currentModel, availableModels);
        if (!upgradeModel || upgradeModel.model === currentModel.model) {
          // No better model available — accept current response
          sendUpdate("validating", "completed", {
            userSummary: validation.userSummary,
            validation: validation.validation,
            passed: false,
            failReason: validation.failReason,
          });
          sendUpdate("response", "completed", { response: aiResponse });
          sendUpdate("complete", "completed", {
            userSummary: validation.userSummary,
            validation: validation.validation,
          });
          break;
        }

        // Record retry attempt details for analytics
        retryCount++;
        const prevTemperature = currentParameters.temperature;
        const nextTemperature = Math.min(prevTemperature + 0.2, 1.0);
        retryAttempts.push({
          attempt: retryCount,
          type: "validation_failure",
          fromModel: currentModel.model,
          fromProvider: currentModel.provider,
          toModel: upgradeModel.model,
          toProvider: upgradeModel.provider,
          reason: validation.failReason || validation.validation || "Validation failed",
          temperatureChange: { from: prevTemperature, to: nextTemperature },
        });

        // Notify client of retry and clear streamed response
        sendUpdate("retrying", "processing", {
          reason: validation.validation,
          failReason: validation.failReason,
          previousModel: currentModel.displayName,
          nextModel: upgradeModel.displayName,
        });
        sendUpdate("response_clear", "processing");

        // Upgrade model and bump temperature slightly for diversity
        currentModel = upgradeModel;
        currentParameters = {
          ...currentParameters,
          temperature: nextTemperature,
        };

        // Recalculate cost estimate for the new model
        const estimatedInputTokens = Math.ceil(
          (results.optimizedPrompt.length + safeHistory.reduce((sum, m) => sum + m.content.length, 0)) / 4
        );
        results.estimatedCost = estimateCost(currentModel, estimatedInputTokens, 500);

      } catch (error: any) {
        totalValidationMs += Date.now() - valStart;
        // Validation failed to run — accept the response as-is (non-fatal)
        console.warn(`Validation call failed: ${error.message}`);
        sendUpdate("validating", "completed", {
          passed: true,
          validation: "Validation skipped due to error",
          userSummary: "Response delivered without validation",
          skipped: true,
          skipReason: error.message,
        });
        sendUpdate("response", "completed", { response: aiResponse });
        sendUpdate("complete", "completed");
        break;
      }
    }

    // Track which model actually generated the final response
    results.finalModel = currentModel;
    results.retryCount = retryCount;

    } // end standard generation else block

    // Save assistant response to DB if authenticated
    if (!hasError && aiResponse && job.userId && job.conversationId) {
      try {
        await storage.createMessage({
          conversationId: job.conversationId,
          role: "assistant",
          content: aiResponse,
        });
        // Update conversation title if it's still null
        const conv = await storage.getConversation(job.conversationId);
        if (conv && !conv.title) {
          const title = analysis.conversationTitle || analysis.intent.substring(0, 40);
          await storage.updateConversationTitle(job.conversationId, title);
        }

        // Persist full analysis snapshot so the panel is populated on revisit
        await storage.updateConversationAnalysis(job.conversationId, {
          intent: analysis.intent,
          sentiment: analysis.sentiment,
          sentimentDetail: analysis.sentimentDetail,
          style: analysis.style,
          securityScore: analysis.securityScore,
          securityExplanation: analysis.securityExplanation,
          selectedModel: results.finalModel?.model ?? results.selectedModel?.model,
          modelDisplayName: results.finalModel?.displayName ?? results.selectedModel?.displayName,
          modelProvider: results.finalModel?.provider ?? results.selectedModel?.provider,
          reasoning: results.modelReasoning,
          fallbackModel: results.fallbackModel?.displayName || null,
          estimatedCost: results.estimatedCost?.displayText,
          costBreakdown: results.estimatedCost
            ? { input: Math.ceil(results.optimizedPrompt.length / 4), output: 500, total: results.estimatedCost.displayText }
            : undefined,
          optimizedPrompt: results.optimizedPrompt,
          parameters: results.parameters,
          promptQuality: analysis.promptQuality,
          webSearch: analysis.requiresWebSearch,
        });
      } catch {
        // Non-critical
      }
    }

    if (hasError) {
      sendUpdate("complete", "error", undefined, "Analysis completed with errors");
    }

    // ========================================================================
    // Analytics Logging (fire-and-forget)
    // ========================================================================

    // Record split timings: generation-only vs validation-only
    // (Previously this was a single monolithic timer covering the entire retry loop)
    phaseTimings.generationMs = totalGenerationMs;
    phaseTimings.validationMs = totalValidationMs;

    if (job.userId) {
      const responseTimeMs = Date.now() - startTime;
      try {
        await storage.createAnalysisLog({
          userId: job.userId,
          intent: analysis.intent,
          sentiment: analysis.sentiment,
          style: analysis.style,
          securityScore: analysis.securityScore,
          securityHalted: false,
          taskType: analysis.taskType,
          complexity: analysis.complexity,
          // Log the model that ACTUALLY generated the response (after any
          // validation retries / provider failovers), not the originally selected one
          selectedModel: results.finalModel?.model ?? results.selectedModel?.model,
          modelProvider: results.finalModel?.provider ?? results.selectedModel?.provider,
          routerRuleMatched: results.routerRuleMatched || null,
          estimatedCost: results.estimatedCost?.totalCost,
          promptQualityScore: analysis.promptQuality.score,
          promptClarity: analysis.promptQuality.clarity,
          promptSpecificity: analysis.promptQuality.specificity,
          promptActionability: analysis.promptQuality.actionability,
          parameters: {
            ...results.parameters,
            ...(providerFailures.length > 0 ? { providerFailures } : {}),
            ...(retryAttempts.length > 0 ? { retryAttempts, retryCount } : {}),
            phaseTimings,
          } as any,
          responseTimeMs,
        });

        // Update user progress
        const progress = await storage.getUserProgress(job.userId);
        if (progress) {
          const newTotal = (progress.totalMessages ?? 0) + 1;
          const qualityHistory = [...(progress.promptQualityHistory ?? []), analysis.promptQuality.score];
          const avgQuality = qualityHistory.reduce((a, b) => a + b, 0) / qualityHistory.length;
          const modelStats = { ...(progress.modelUsageStats ?? {}) };
          const modelKey = results.finalModel?.model ?? results.selectedModel?.model ?? "unknown";
          modelStats[modelKey] = (modelStats[modelKey] || 0) + 1;

          await storage.updateUserProgress(job.userId, {
            totalMessages: newTotal,
            averagePromptQuality: Math.round(avgQuality),
            promptQualityHistory: qualityHistory.slice(-100), // Keep last 100
            modelUsageStats: modelStats,
            lastActiveAt: new Date(),
          });
        }
      } catch {
        // Non-critical: analytics failure doesn't affect user experience
      }
    }

    return { estimatedCost: results.estimatedCost?.totalCost };
  } catch (error: any) {
    sendUpdate("complete", "error", undefined, "Analysis job failed");
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Cost tier ordering for model upgrades */
const COST_TIER_ORDER: Record<CostTier, number> = {
  "ultra-low": 0,
  low: 1,
  medium: 2,
  high: 3,
  premium: 4,
};

/**
 * Select a more capable model from available models by upgrading to the next
 * cost tier. Returns null if no upgrade is available.
 */
export function selectUpgradeModel(
  currentModel: ModelOption,
  availableModels: ModelOption[]
): ModelOption | null {
  const currentTier = COST_TIER_ORDER[currentModel.costTier] ?? 0;

  const upgrades = availableModels
    .filter(m => (COST_TIER_ORDER[m.costTier] ?? 0) > currentTier)
    .sort((a, b) => (COST_TIER_ORDER[a.costTier] ?? 0) - (COST_TIER_ORDER[b.costTier] ?? 0));

  return upgrades[0] || null;
}

/** Tracks a provider failure during the generation phase for analytics */
export interface ProviderFailure {
  provider: string;
  model: string;
  error: string;
  timestamp: string;
}

/**
 * Captures one retry attempt with full context for analytics.
 * Stored in the analysisLogs parameters jsonb alongside providerFailures.
 */
export interface RetryAttempt {
  /** 1-based retry number */
  attempt: number;
  /** What triggered this retry */
  type: "provider_failure" | "validation_failure";
  /** Model that failed */
  fromModel: string;
  fromProvider: string;
  /** Model retried with */
  toModel: string;
  toProvider: string;
  /** Error message (provider) or validation fail reason */
  reason: string;
  /** Temperature change applied during validation retries */
  temperatureChange?: { from: number; to: number };
}

/** Status page URLs for each provider — used in failure notifications */
export const PROVIDER_STATUS_URLS: Record<Provider, string> = {
  openai: "https://status.openai.com",
  anthropic: "https://status.claude.com",
  gemini: "https://status.cloud.google.com",
};

/**
 * Select the best alternative model from a different provider than any that
 * have already failed. Used when generateResponseStream throws due to provider
 * issues (rate limit, auth error, outage).
 *
 * Scores candidates by cost-tier similarity and strength overlap with the
 * failed model, preferring the closest capability match at a similar price.
 */
export function selectAlternativeModel(
  failedModel: ModelOption,
  availableModels: ModelOption[],
  excludeProviders: Set<Provider>
): ModelOption | null {
  const candidates = availableModels.filter(
    m => !excludeProviders.has(m.provider)
  );

  if (candidates.length === 0) return null;

  const failedTier = COST_TIER_ORDER[failedModel.costTier] ?? 0;
  const failedStrengths = new Set(failedModel.strengths);

  const scored = candidates.map(m => {
    const tierDiff = Math.abs((COST_TIER_ORDER[m.costTier] ?? 0) - failedTier);
    const strengthOverlap = m.strengths.filter(s => failedStrengths.has(s)).length;
    // Lower score = better match. Tier distance weighted more than strength overlap.
    const score = tierDiff * 10 - strengthOverlap * 3;
    return { model: m, score };
  });

  scored.sort((a, b) => a.score - b.score);
  return scored[0].model;
}
