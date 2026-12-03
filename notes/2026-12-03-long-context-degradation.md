# Long-context degradation: does model quality fall with context length, and do smaller models fall sooner?

Research note for the `router.ts` hypothesis that past some context size a stronger model
beats a cheaper one on the same task because the cheaper model handles large context worse.
Date: 2026-12-03. Sources are primary (papers' own tables, vendor pages); each claim cites the
table or figure it comes from.

## Summary (the five answers)

1. Yes. Holding the task fixed, accuracy falls as input grows, on every model measured. On
   NoLiMa's associative retrieval, GPT-4o goes 99.3% (base) -> 69.7% at 32K; Llama 3.1 8B goes
   76.7% -> 14.2% (NoLiMa Table 3). On RULER, averaged over 13 tasks, almost all models drop
   large amounts from 4K to 128K (RULER Table 3).
2. Yes, within a family smaller models degrade sooner and more steeply. NoLiMa: Llama 3.1
   405B/70B keep effective length 2K vs 8B at 1K, and at 32K the 8B retains 14.2% vs 70B 43.2%
   (NoLiMa Table 3). GPT-4o mini (<1K effective) collapses faster than GPT-4o (8K) (same table).
3. "Effective context" is far below advertised: RULER finds only ~half of models hold up at 32K
   despite >=32K claims; NoLiMa effective lengths are 1K-8K against 128K-2M claims. Anthropic and
   Google both charge ~2x input/output above 200K tokens — a vendor signal that the >200K regime
   is treated differently. OpenAI has no length-based price tier.
4. Yes, indirectly: Chroma's LongMemEval shows full-context (irrelevant context added) degrades
   vs focused input; Anthropic's own engineering post names "context rot" and recommends
   compaction, warning that over-aggressive compaction loses critical detail. No paper isolates
   repeated-summarisation decay with a clean number.
5. The evidence supports no single universal token threshold. It supports a *relative* rule:
   degradation is already measurable by 8K-32K and is steeper for smaller models, so stepping up
   the model as context grows is defensible, but pick the step point per model class (see
   Thresholds). The vendors' own 200K pricing boundary is the only vendor-blessed number.

## Findings per question

### Q1. Does accuracy fall as input length grows? By how much, at what lengths?

- NoLiMa (associative one/two-hop retrieval, minimal lexical overlap). Base score is the mean of
  250/500/1K results. GPT-4o: 99.3 base -> 98.1 (1K) -> 95.7 (4K) -> 89.2 (8K) -> 81.6 (16K) ->
  69.7 (32K). Gemini 1.5 Pro: 92.6 -> 48.2 at 32K. Claude 3.5 Sonnet: 87.5 -> 29.8 at 32K.
  Source: arXiv 2502.05167, Table 3 (https://arxiv.org/html/2502.05167). "At 32K, 11 of 13
  models drop below 50% of their strong short-length baselines" (abstract).
- RULER (13 synthetic tasks, mean accuracy). Even strong models fall from 4K to 128K:
  GPT-4 96.6 (4K) -> 81.2 (128K); Llama 3.1 70B 96.5 -> 66.6; Qwen2 72B 96.9 -> 53.7; Mistral
  v0.2 7B 93.6 -> 13.8. Source: arXiv 2404.06654, Table 3 (https://arxiv.org/html/2404.06654).
- Lost in the Middle: accuracy is a U-curve in the *position* of the relevant info, not just the
  length — highest when the answer is at the start or end, lowest in the middle, "even for
  explicitly long-context models." Source: arXiv 2307.03172, abstract and Fig. 1
  (https://arxiv.org/abs/2307.03172). This is a second degradation axis the router cannot see.
- Chroma Context Rot: across 18 models (GPT-4.1, Claude 4, Gemini 2.5, Qwen3), "performance grows
  increasingly unreliable as input length grows" even on trivial tasks (semantic NIAH, repeated-
  word replication). LongMemEval: models verified to succeed on "focused" inputs show "consistent
  performance degradation" on the full 113k-token input. Source:
  https://research.trychroma.com/context-rot, Conclusion and LongMemEval sections.
- LongBench v2 (realistic 8k-2M-word MCQ): best direct-answer model 50.1%, human experts 53.7%,
  o1-preview 57.7% — long realistic context is hard and reasoning/inference-time compute helps.
  Source: arXiv 2412.15204, abstract (https://arxiv.org/abs/2412.15204).

### Q2. Do smaller/cheaper models degrade sooner or more steeply within a family?

Yes, and the within-family gap widens with length.

- NoLiMa Table 3 (effective length = max length scoring >=85% of base; score at 32K):
  - Llama 3.1 family: 405B eff 2K / 38.0 at 32K; 70B eff 2K / 43.2; 8B eff 1K / 14.2.
    The 8B both has a lower effective length and the steepest collapse by 32K.
  - OpenAI: GPT-4o eff 8K / 69.7 at 32K; GPT-4o mini eff <1K / 13.7 at 32K.
  - Gemini: 1.5 Pro eff 2K / 48.2; 1.5 Flash eff <1K / 28.6.
  Source: arXiv 2502.05167, Table 3.
- RULER Table 3 (effective length = max length still beating Llama2-7B's 4K score of 85.6):
  Llama 3.1 70B eff 64K vs Llama 3.1 8B eff 32K; GLM4 9B eff 64K is an exception (small but strong).
  RULER's own finding: "Large training context window is not always necessary" — architecture and
  RoPE base frequency matter, so size is a strong but not perfect predictor. Source: arXiv 2404.06654, Table 3.
- Caveat: cheaper != always worse. GLM4 9B (RULER) and Gemini 2.0 Flash (NoLiMa eff 4K, beating
  Claude 3.5 Sonnet's 4K at 32K: 41.0 vs 29.8) show a small/cheap model can beat a larger one from
  another family. The within-family comparison is the reliable one; cross-family is not.

### Q3. Effective vs advertised context, and long-context pricing tiers

- Effective << advertised, per the benchmarks above:
  - RULER: "while these models all claim context sizes of 32K or greater, only half can maintain
    satisfactory performance at 32K" (abstract). Examples: Gemini 1.5 Pro claims 1M, eff >128K;
    GPT-4 claims 128K, eff 64K; Llama 3.1 8B claims 128K, eff 32K (Table 3).
  - NoLiMa: effective lengths 1K-8K against claims of 128K-2M (Table 3).
- Vendor pricing tiers (a tier signals the vendor treats the long regime differently):
  - Anthropic Claude Sonnet 4 with the 1M context window: prompts <=200K are $3/$15 per MTok
    (in/out); prompts >200K are $6/$22.50 — input and output ~double past 200K.
    Source: https://www.anthropic.com/news/1m-context, "API pricing" section.
  - Google Gemini 2.5/3 Pro: input $2.00 (<=200K) vs $4.00 (>200K); output $12 vs $18; cache
    $0.20 vs $0.40 — same 200K boundary, ~double.
    Source: https://ai.google.dev/gemini-api/docs/pricing (Gemini Pro "Standard" table).
  - OpenAI: no length-based price tier; per-token price is flat and prompt caching discounts the
    cached prefix only. Source: https://platform.openai.com/docs/guides/prompt-caching.
  - Google's own long-context doc concedes the single-needle ~99% does not hold for multiple
    needles: "the model does not perform with the same accuracy ... performance can vary to a wide
    degree." Source: https://ai.google.dev/gemini-api/docs/long-context, "Long context limitations."

### Q4. Repeated summarisation (compaction) and vendor guidance on when to compact

- Anthropic engineering post "Effective context engineering for AI agents": defines **context rot**
  ("as the number of tokens in the context window increases, the model's ability to accurately
  recall information from that context decreases ... emerges across all models") and an **attention
  budget** that every token depletes, grounded in the transformer's n^2 pairwise attention.
  Recommends **compaction**: summarise a conversation nearing the limit and reinitialise with the
  summary; in Claude Code they preserve "architectural decisions, unresolved bugs, implementation
  details" plus the five most recently accessed files, and warn "overly aggressive compaction can
  result in the loss of subtle but critical context." No numeric decay-per-compaction figure.
  Source: https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents.
- Chroma LongMemEval is the closest published evidence that *adding* context (vs a focused prompt)
  degrades behaviour — directly relevant to whether keeping a long history hurts vs compacting to
  the relevant slice. Source: https://research.trychroma.com/context-rot, LongMemEval section.
- No source found isolates "N rounds of summarisation" with a clean metric. Treat compaction-decay
  as supported in direction (compaction trades recall for focus) but unquantified.

### Q5. Thresholds the evidence supports

See the dedicated section below. Short version: no universal token number; a relative, per-class
step-up is supported, and 200K is the only vendor-blessed boundary.

## Effective context by model

Effective length = longest input where the model still clears the paper's bar. The two papers use
different bars, so compare *within* a paper, not across.

| Model | Claimed | Effective | Bar (paper) | Source |
|---|---|---|---|---|
| Gemini 1.5 Pro | 1M | >128K | >=Llama2-7B@4K (85.6%), RULER | 2404.06654 Table 3 |
| GPT-4 | 128K | 64K | RULER | 2404.06654 Table 3 |
| Llama 3.1 70B | 128K | 64K | RULER | 2404.06654 Table 3 |
| GLM4 9B | 1M | 64K | RULER | 2404.06654 Table 3 |
| Qwen2 72B | 128K | 32K | RULER | 2404.06654 Table 3 |
| Llama 3.1 8B | 128K | 32K | RULER | 2404.06654 Table 3 |
| Yi 34B | 200K | 32K | RULER | 2404.06654 Table 3 |
| Mistral v0.2 7B | 32K | 16K | RULER | 2404.06654 Table 3 |
| GPT-4o | 128K | 8K | >=85% of base, NoLiMa | 2502.05167 Table 3 |
| Claude 3.5 Sonnet | 200K | 4K | NoLiMa | 2502.05167 Table 3 |
| Gemini 2.0 Flash | 1M | 4K | NoLiMa | 2502.05167 Table 3 |
| Llama 3.1 405B | 128K | 2K | NoLiMa | 2502.05167 Table 3 |
| Llama 3.3 70B | 128K | 2K | NoLiMa | 2502.05167 Table 3 |
| Llama 3.1 70B | 128K | 2K | NoLiMa | 2502.05167 Table 3 |
| Gemini 1.5 Pro | 2M | 2K | NoLiMa | 2502.05167 Table 3 |
| Llama 3.1 8B | 128K | 1K | NoLiMa | 2502.05167 Table 3 |
| GPT-4o mini | 128K | <1K | NoLiMa | 2502.05167 Table 3 |
| Gemini 1.5 Flash | 1M | <1K | NoLiMa | 2502.05167 Table 3 |

Newer/larger note: NoLiMa (Feb 2025) is newer and harder (no lexical overlap) than RULER (Apr 2024),
which is why its effective lengths are far lower for the same models. Both agree on the *ordering*
within a family and on effective << advertised. Where they disagree on an absolute number (e.g.
Llama 3.1 8B 32K in RULER vs 1K in NoLiMa), the task difficulty differs; use the one that matches
the router's real workload (associative reasoning over retrieval -> prefer NoLiMa's lower numbers).

## Thresholds the evidence supports

- No universal token threshold. Effective lengths span <1K to >128K across models and across the
  two benchmarks, so a single "step up at N tokens" is not supported for all models.
- A per-class step-up IS supported by the shape of the curves:
  - For a cheap/small model (8B-class, GPT-4o-mini-class, Flash-class): degradation is already
    material by ~8K-16K and severe by 32K (NoLiMa Table 3). If the router is on such a model and
    context crosses roughly 8K-16K tokens, stepping up to a larger same-family or stronger model is
    defensible.
  - For a flagship (GPT-4o, 70B+, Pro-class): the knee is later; meaningful loss by ~32K, and the
    vendors' own 200K pricing boundary marks where they treat the regime as different.
- The only vendor-blessed number is 200K: Anthropic and Google both change pricing there. It is a
  cost signal, not an accuracy cliff, but it coincides with where effective-context evidence says
  flagship reliability is already strained.
- Practical reading for router.ts: tell the classifier the context size *and* a per-model-class
  hint, e.g. "cheap model, context >~16K: prefer stepping up." Do not hard-code one global N.

## What the evidence does not show

- No clean number for repeated-summarisation (compaction) decay — direction only (Q4).
- No published head-to-head proving a *stronger* model beats a *cheaper* one *on the identical
  simple task at a given length* with a crossover point; the router hypothesis is supported by
  composition (cheaper models degrade sooner, Q2) but not by one experiment designed to find the
  crossover token count. Treat the step-up rule as inference, not a measured threshold.
- Fiction.LiveBench per-model/per-length numbers could not be extracted: the page
  (https://fiction.live/stories/Fiction-liveBench-Mar-25-2025/oQdzQvKHw8JyXbN87) is a
  JavaScript-rendered SPA; `curl` returns only an 8KB app shell with no benchmark data (instrument:
  `curl -sL ... | python tag-strip`, control: the same pipeline extracted full tables from the
  arXiv HTML and Chroma pages, so the empty result is the page, not the tool). BLOCKED for that
  source only; the arXiv + Chroma + vendor data answers all five questions.
- Latest Claude model-card long-context eval sections (Opus 4.5 / Sonnet 4.5 / Haiku 4.5) were not
  separately fetched; the context-windows doc confirms only Sonnet 4.5 and Haiku 4.5 have "context
  awareness" (the model tracks remaining budget via an injected `<budget>` tag), which is a
  mitigation, not an eval number. Source: https://docs.anthropic.com/en/docs/build-with-claude/context-windows.

## Sources

- Liu et al., "Lost in the Middle," arXiv 2307.03172 — https://arxiv.org/abs/2307.03172
- Hsieh et al., "RULER," arXiv 2404.06654 — https://arxiv.org/html/2404.06654 (Table 3)
- Modarressi et al., "NoLiMa," arXiv 2502.05167 — https://arxiv.org/html/2502.05167 (Table 3)
- Bai et al., "LongBench v2," arXiv 2412.15204 — https://arxiv.org/abs/2412.15204
- Hong, Troynikov, Huber, "Context Rot," Chroma, 2025-07-14 — https://research.trychroma.com/context-rot
- Anthropic, "Effective context engineering for AI agents" — https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- Anthropic, 1M context announcement (pricing tier) — https://www.anthropic.com/news/1m-context
- Anthropic, "Context windows" — https://docs.anthropic.com/en/docs/build-with-claude/context-windows
- Google, Gemini long-context limitations — https://ai.google.dev/gemini-api/docs/long-context
- Google, Gemini API pricing (200K tier) — https://ai.google.dev/gemini-api/docs/pricing
- OpenAI, prompt caching (no length tier) — https://platform.openai.com/docs/guides/prompt-caching
- Fiction.LiveBench (BLOCKED, JS SPA) — https://fiction.live/stories/Fiction-liveBench-Mar-25-2025/oQdzQvKHw8JyXbN87
