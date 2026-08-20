
## 2026-08-20 15:20 — Router returns gemini-2.5-flash-lite for every non-premium prompt
Reproduction: npx tsx against the real shared/model-selection.ts, all three providers available
  gemini-2.5-flash-lite   <- coding,       moderate
  gemini-2.5-flash-lite   <- math,         moderate
  gemini-2.5-flash-lite   <- analysis,     moderate
  gemini-2.5-flash-lite   <- conversation, moderate
  gemini-2.5-flash-lite   <- requiresWebSearch: true
  claude-sonnet-4-6       <- coding,   COMPLEX
  claude-opus-4-6         <- creative, substantive
Hypothesis: STEP 3 (model-selection.ts:231) returns before STEP 5 (:275), the only
reader of taskType. CONFIRMED: `taskType` occurs exactly twice in selectOptimalModel
(declaration + line 275); `isSimpleTask` occurs once (declaration only, :165).

## 2026-08-20 15:22 — Discovery desynchronises MODEL_CATALOG from resolveAlias
Reproduction: call updateResolvedModel() as runDiscovery does, then dynamic-router's
resolveModel() lookup:
  claude-sonnet  -> NULL   <-- rule cannot resolve
  claude-opus    -> NULL   <-- rule cannot resolve
  gemini-pro     -> NULL   <-- rule cannot resolve
  gpt-nano       -> NULL   <-- rule cannot resolve
Hypothesis: MODEL_CATALOG is an import-time snapshot and refreshCatalog() has zero
callers (grep, whole repo). CONFIRMED: calling refreshCatalog() restores all nine.

## 2026-08-20 15:41 — New regression tests fail against the pre-fix STEP 3 condition
Reproduction: revert STEP 3 to `if (!needsPremiumModel && !isSpeedCritical)`, run vitest
  × routes a moderate coding task away from the ultra-low tier
  × routes a moderate math task away from the ultra-low tier
  × routes a moderate analysis task away from the ultra-low tier
  × routes a moderate creative task away from the ultra-low tier
  × routes a moderate conversation task away from the ultra-low tier
  × routes distinct task types to distinct models
  × does not fall to the ultra-low tier on degraded signals
  × is not silently equivalent to a genuinely simple task
  Tests  8 failed | 40 passed (48)
Hypothesis: the tests are a real oracle for this defect, not a rubber stamp. CONFIRMED —
restoring the fix returns 48 passed.

## 2026-08-20 — NOT observed (no provider keys on this machine)
The gpt-5-nano 400 on max_tokens/temperature is HYPOTHESIZED, grounded only in the
installed openai@6 typings ("not compatible with o-series models"). Settle with
`npm run check:providers` plus a live chat.completions call once keys are present.

## 2026-08-20 15:54 — Live production (post-deploy b7b371b): fallback path hardcodes taskType
Reproduction: sent the operator's novel prompt on ai-helm-production.up.railway.app
Process log (verbatim):
  15:53:59 Intent detected: User wants to create a science fiction novel about an AI...
  15:53:59 Security score: 0/10
  15:53:59 Prompt quality: -1/100                     <- fallback sentinel
  15:53:59 Selection: No rule matched. Using catch-all: Gemini Flash
Hypothesis: consolidated call still fails on this deployment, but the individual
fallback calls now succeed (real intent + security). taskType is hardcoded
"general" in runFallbackAnalysis, so no rule can match while degraded. CONFIRMED
by code read: fallback had no task-classification call at all.

## 2026-08-20 16:28 — LIVE 400 from Anthropic on claude-opus-5 generation
Reproduction: novel prompt on production; Creative writing rule matched -> Claude Opus
Verbatim (production process log):
  Anthropic failed (400 {"type":"error","error":{"type":"invalid_request_error",
  "message":"`temperature` is deprecated for this model."},
  "request_id":"req_011CeEnmi9vUEAv58Ki5pp1j"}). Rerouting to GPT...
Hypothesis: Claude 4.7+/5 removed sampling params; generation path sends
temperature unconditionally. CONFIRMED by the provider's own error. Same class
as the OpenAI max_tokens fix; missed on the Anthropic side.

## 2026-08-20 16:33 — RESOLVED: full pipeline verified live on production (3cc43be)
Reproduction: novel prompt on ai-helm-production.up.railway.app
  16:33:47 Prompt quality: 72/100 (clarity 70 / specificity 60 / actionability 85, real suggestions)
  16:33:47 Sentiment: positive · Style: verbose (real classifications, not defaults)
  16:33:48 Model: Claude Opus — Selection: Creative writing rule
  16:34:xx Opus STREAMING long-form output; zero failure/reroute lines
Confirms: (a) reasoning-headroom hypothesis for the consolidated call — now PROVEN
by behavior change; (b) anthropic sampling gate — no more temperature 400.
