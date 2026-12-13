/**
 * Deterministic Prompt-Cache Cliff Autopsy engine.
 *
 * Inspects per-turn prompt-cache usage records across Claude Code, Codex CLI,
 * and Kiki wire logs, detects genuine cache-prefix collapses, tracks dual-TTL
 * (5m vs 1h) ephemeral cache writes, and attributes each cliff strictly from
 * observable evidence (compaction boundaries, model switches, 1h->5m silent TTL
 * downgrades, wall-clock TTL gaps, or unexplained prefix breaks).
 */

export const PRICING_NOTE =
  'Estimated at public reference list rates (USD per 1M tokens, including 5m 1.25x and 1h 2.0x cache-write tiers where applicable); unrecognized or custom models return null.';

export const GRANULARITY_NOTE =
  'T# indexes individual usage records (model calls); gap measures wall-clock elapsed time between consecutive usage records.';

/**
 * Public reference list rates (USD per 1M input / output / cache-read / cache-write tokens).
 * Ordered from most specific to broader public families. Never matches private/internal aliases.
 */
const REFERENCE_PRICE_RULES = [
  { pattern: /^claude-opus-4-7(?:$|-)/i, label: 'claude-opus-4.7', input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10.0 },
  { pattern: /^claude-opus-4-[56](?:$|-)/i, label: 'claude-opus-4.5/4.6', input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite5m: 6.25, cacheWrite1h: 10.0 },
  { pattern: /^claude-opus-4(?:-[01])?(?:$|-)/i, label: 'claude-opus-4', input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite5m: 18.75, cacheWrite1h: 30.0 },
  { pattern: /^claude-sonnet-4-6(?:$|-)/i, label: 'claude-sonnet-4.6', input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6.0 },
  { pattern: /^claude-sonnet-4-5(?:$|-)/i, label: 'claude-sonnet-4.5', input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6.0 },
  { pattern: /^claude-sonnet-4(?:-[0-9]+)?(?:$|-)/i, label: 'claude-sonnet-4', input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6.0 },
  { pattern: /^claude-3-7-sonnet/i, label: 'claude-3.7-sonnet', input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6.0 },
  { pattern: /^claude-3-5-sonnet/i, label: 'claude-3.5-sonnet', input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite5m: 3.75, cacheWrite1h: 6.0 },
  { pattern: /^claude-haiku-4-5/i, label: 'claude-haiku-4.5', input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite5m: 1.25, cacheWrite1h: 2.0 },
  { pattern: /^claude-3-5-haiku/i, label: 'claude-3.5-haiku', input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite5m: 1.0, cacheWrite1h: 1.6 },
  { pattern: /^gpt-5(?:\.[0-9]+)?-mini/i, label: 'gpt-5-mini', input: 0.25, output: 2.0, cacheRead: 0.025, cacheWrite5m: 0.25, cacheWrite1h: null },
  { pattern: /^gpt-5(?:\.[0-9]+)?-nano/i, label: 'gpt-5-nano', input: 0.05, output: 0.4, cacheRead: 0.005, cacheWrite5m: 0.05, cacheWrite1h: null },
  { pattern: /^gpt-5\.4(?:$|-)/i, label: 'gpt-5.4', input: 2.5, output: 15.0, cacheRead: 0.25, cacheWrite5m: 2.5, cacheWrite1h: null },
  { pattern: /^gpt-5(?:\.[0-9]+)?(?:-codex)?(?:$|-)/i, label: 'gpt-5', input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite5m: 1.25, cacheWrite1h: null },
  { pattern: /^gpt-4\.1-mini/i, label: 'gpt-4.1-mini', input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite5m: 0.4, cacheWrite1h: null },
  { pattern: /^gpt-4\.1-nano/i, label: 'gpt-4.1-nano', input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite5m: 0.1, cacheWrite1h: null },
  { pattern: /^gpt-4\.1(?:$|-)/i, label: 'gpt-4.1', input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite5m: 2.0, cacheWrite1h: null },
  { pattern: /^gpt-4o-mini/i, label: 'gpt-4o-mini', input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite5m: 0.15, cacheWrite1h: null },
  { pattern: /^gpt-4o(?:$|-)/i, label: 'gpt-4o', input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite5m: 2.5, cacheWrite1h: null },
  { pattern: /^o3(?:$|-)/i, label: 'o3', input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite5m: 2.0, cacheWrite1h: null },
  { pattern: /^o4-mini(?:$|-)/i, label: 'o4-mini', input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite5m: 1.1, cacheWrite1h: null },
  { pattern: /^gemini-2\.5-pro(?:$|-)/i, label: 'gemini-2.5-pro', input: 1.25, output: 10.0, cacheRead: 0.125, cacheWrite5m: 1.25, cacheWrite1h: null },
  { pattern: /^gemini-2\.5-flash(?:$|-)/i, label: 'gemini-2.5-flash', input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite5m: 0.3, cacheWrite1h: null }
];

export const CAUSE_LABELS = {
  COMPACTION_RESET: 'Compaction Reset',
  MODEL_SWITCH: 'Model Switch',
  TTL_SILENT_DOWNGRADE_1H_TO_5M: 'TTL Downgrade (1h -> 5m)',
  TTL_GAP_1H: 'TTL Gap (>60m)',
  TTL_GAP_5M: 'TTL Gap (>5m)',
  UNEXPLAINED_PREFIX_BREAK: 'Unexplained Prefix Break'
};

/**
 * Resolve public reference rates for a model identifier, or null when unrecognized.
 * Strips optional provider prefix (`anthropic/`) and context suffix (`[1m]`).
 * @param {string | null | undefined} modelName
 */
export function lookupReferencePricing(modelName) {
  if (!modelName || typeof modelName !== 'string') return null;
  const cleaned = modelName
    .trim()
    .replace(/^[a-z0-9_-]+\//i, '')
    .replace(/\[[^\]]+\]$/g, '')
    .trim();
  for (const rule of REFERENCE_PRICE_RULES) {
    if (rule.pattern.test(cleaned)) {
      return {
        label: rule.label,
        inputPerM: rule.input,
        outputPerM: rule.output,
        cacheReadPerM: rule.cacheRead,
        cacheWritePerM: rule.cacheWrite5m,
        cacheWrite5mPerM: rule.cacheWrite5m,
        cacheWrite1hPerM: rule.cacheWrite1h
      };
    }
  }
  return null;
}

/**
 * Estimate total reference USD cost for a single usage turn (input + cache read + 5m/1h cache write + output).
 * Returns null if the model is unrecognized.
 * @param {object} turn
 * @param {string | null} [defaultModel]
 * @returns {number | null}
 */
export function estimateTurnCostUsd(turn, defaultModel = null) {
  if (!turn || typeof turn !== 'object') return null;
  const pricing = lookupReferencePricing(turn.model || defaultModel);
  if (!pricing) return null;

  const uncachedInput = Math.max(0, Number(turn.uncachedInput) || 0);
  const cacheRead = Math.max(0, Number(turn.cacheRead) || 0);
  const cacheCreation = Math.max(0, Number(turn.cacheCreation) || 0);
  const output = Math.max(0, Number(turn.output) || 0);

  const e5m = turn.ephemeral5mInputTokens != null ? Math.max(0, Number(turn.ephemeral5mInputTokens) || 0) : null;
  const e1h = turn.ephemeral1hInputTokens != null ? Math.max(0, Number(turn.ephemeral1hInputTokens) || 0) : null;
  const rate5m = pricing.cacheWrite5mPerM ?? pricing.cacheWritePerM;
  const rate1h = pricing.cacheWrite1hPerM ?? rate5m;

  let writeCostPerMWeighted = 0;
  if (e5m !== null || e1h !== null) {
    const t5m = e5m ?? 0;
    const t1h = e1h ?? 0;
    const remainder = Math.max(0, cacheCreation - t5m - t1h);
    writeCostPerMWeighted = t5m * rate5m + t1h * rate1h + remainder * rate5m;
  } else {
    writeCostPerMWeighted = cacheCreation * rate5m;
  }

  const usd = (
    uncachedInput * pricing.inputPerM +
    cacheRead * pricing.cacheReadPerM +
    writeCostPerMWeighted +
    output * (pricing.outputPerM || 0)
  ) / 1_000_000;

  return round4(usd);
}

function parseTimestampMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts !== 'string' || !ts) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function parseOptionalCount(val) {
  if (val === null || val === undefined) return null;
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.round(n));
}

function round1(val) {
  return Number(val.toFixed(1));
}

function round4(val) {
  return Number(val.toFixed(4));
}

/**
 * Format a duration in seconds as a concise human string (e.g. "45s", "8.2m", "2.1h").
 * @param {number | null} gapSec
 */
export function formatGapDuration(gapSec) {
  if (gapSec === null || gapSec === undefined || !Number.isFinite(gapSec)) return '-';
  if (gapSec < 60) return `${Math.round(gapSec)}s`;
  if (gapSec < 3600) return `${(gapSec / 60).toFixed(1)}m`;
  return `${(gapSec / 3600).toFixed(1)}h`;
}

/**
 * Analyze per-turn prompt-cache efficiency, dual-TTL (5m vs 1h) writes, and cache cliffs.
 *
 * @param {Array<object> | { usageTurns?: Array<object>, model?: string | null }} sessionOrTurns
 * @param {{
 *   warmCacheThreshold?: number,
 *   dropThresholdPct?: number,
 *   prefixLossRatio?: number,
 *   defaultModel?: string | null
 * }} [options]
 */
export function analyzeCacheCliffs(sessionOrTurns, options = {}) {
  const rawTurns = Array.isArray(sessionOrTurns)
    ? sessionOrTurns
    : (Array.isArray(sessionOrTurns?.usageTurns) ? sessionOrTurns.usageTurns : []);

  const defaultModel = options.defaultModel ?? (!Array.isArray(sessionOrTurns) ? (sessionOrTurns?.model || null) : null);
  const warmCacheThreshold = Number.isFinite(options.warmCacheThreshold) ? options.warmCacheThreshold : 5_000;
  const dropThresholdPct = Number.isFinite(options.dropThresholdPct) ? options.dropThresholdPct : 40;
  const prefixLossRatio = Number.isFinite(options.prefixLossRatio) ? options.prefixLossRatio : 0.75;

  const turns = [];
  const cliffs = [];
  const ttlTransitions = [];
  const serviceTiers = new Set();
  const speeds = new Set();

  let totalCacheRead = 0;
  let totalCacheCreation = 0;
  let totalUncachedInput = 0;
  let totalOutputTokens = 0;
  let total5mWriteTokens = 0;
  let total1hWriteTokens = 0;
  let hasDualTtlData = false;
  let estimated1hWriteCostUsd = 0;
  let estimated5mWriteCostUsd = 0;
  let estimated1hPremiumVs5mUsd = 0;
  let hasPricedDualTtl = false;

  let peakCacheRead = 0;
  let hitRateSum = 0;
  let hitRateSamples = 0;
  let prevMs = null;

  // Dual-TTL tracking state across session turns
  let last1hTurnIndex = null;
  let lastTtlTier = null; // '1h' | '5m' | 'mixed'
  let downgradedTo5mTurnIndex = null;

  for (let i = 0; i < rawTurns.length; i++) {
    const raw = rawTurns[i] || {};
    const uncachedInput = Math.max(0, Number(raw.uncachedInput) || 0);
    const cacheRead = Math.max(0, Number(raw.cacheRead) || 0);
    const cc = raw.cache_creation && typeof raw.cache_creation === 'object' ? raw.cache_creation : null;
    const ephemeral5mInputTokens = parseOptionalCount(
      raw.ephemeral5mInputTokens ?? raw.ephemeral_5m_input_tokens ?? cc?.ephemeral_5m_input_tokens
    );
    const ephemeral1hInputTokens = parseOptionalCount(
      raw.ephemeral1hInputTokens ?? raw.ephemeral_1h_input_tokens ?? cc?.ephemeral_1h_input_tokens
    );
    const rawCacheCreation = Math.max(0, Number(raw.cacheCreation) || 0);
    const ephemeralSum = (ephemeral5mInputTokens ?? 0) + (ephemeral1hInputTokens ?? 0);
    const cacheCreation = rawCacheCreation > 0 ? rawCacheCreation : ephemeralSum;

    const output = Math.max(0, Number(raw.output) || 0);
    const totalInput = uncachedInput + cacheRead + cacheCreation;
    const hitRate = totalInput > 0 ? cacheRead / totalInput : 0;
    const hitRatePct = round1(hitRate * 100);
    const ts = raw.timestamp || null;
    const ms = parseTimestampMs(ts);
    const gapSec = (ms !== null && prevMs !== null) ? Math.max(0, (ms - prevMs) / 1000) : null;
    if (ms !== null) prevMs = ms;

    const model = raw.model || defaultModel || null;
    const serviceTier = raw.serviceTier ?? raw.service_tier ?? null;
    const speed = raw.speed ?? null;
    if (serviceTier) serviceTiers.add(String(serviceTier));
    if (speed) speeds.add(String(speed));

    const has5m = (ephemeral5mInputTokens ?? 0) > 0;
    const has1h = (ephemeral1hInputTokens ?? 0) > 0;
    const turnTtlTier = has1h && has5m ? 'mixed' : (has1h ? '1h' : (has5m ? '5m' : null));

    if (ephemeral5mInputTokens !== null || ephemeral1hInputTokens !== null) {
      hasDualTtlData = true;
      total5mWriteTokens += ephemeral5mInputTokens ?? 0;
      total1hWriteTokens += ephemeral1hInputTokens ?? 0;
      const pricing = lookupReferencePricing(model);
      if (pricing) {
        const rate5m = pricing.cacheWrite5mPerM ?? pricing.cacheWritePerM;
        const rate1h = pricing.cacheWrite1hPerM ?? rate5m;
        hasPricedDualTtl = true;
        estimated5mWriteCostUsd += ((ephemeral5mInputTokens ?? 0) * rate5m) / 1_000_000;
        estimated1hWriteCostUsd += ((ephemeral1hInputTokens ?? 0) * rate1h) / 1_000_000;
        estimated1hPremiumVs5mUsd += ((ephemeral1hInputTokens ?? 0) * Math.max(0, rate1h - rate5m)) / 1_000_000;
      }
    }

    totalCacheRead += cacheRead;
    totalCacheCreation += cacheCreation;
    totalUncachedInput += uncachedInput;
    totalOutputTokens += output;
    if (cacheRead > peakCacheRead) peakCacheRead = cacheRead;
    if (totalInput > 0) {
      hitRateSum += hitRatePct;
      hitRateSamples++;
    }

    const turnIndex = Number(raw.turnIndex) || (i + 1);
    const prior1hTurnForCheck = last1hTurnIndex;
    const priorDowngradeTurnForCheck = downgradedTo5mTurnIndex;

    const turn = {
      turnIndex,
      lineNumber: raw.lineNumber ?? null,
      timestamp: ts,
      gapSec: gapSec !== null ? round1(gapSec) : null,
      model,
      uncachedInput,
      cacheRead,
      cacheCreation,
      ephemeral5mInputTokens,
      ephemeral1hInputTokens,
      ttlTier: turnTtlTier,
      serviceTier: serviceTier ? String(serviceTier) : null,
      speed: speed ? String(speed) : null,
      output,
      totalInput,
      hitRatePct,
      hadCompactionBefore: Boolean(raw.hadCompactionBefore),
      hasThinking: Boolean(raw.hasThinking),
      isCliff: false,
      cliffCause: null
    };

    if (turnTtlTier && lastTtlTier && turnTtlTier !== lastTtlTier) {
      ttlTransitions.push({
        fromTier: lastTtlTier,
        toTier: turnTtlTier,
        turnIndex,
        lineNumber: turn.lineNumber,
        timestamp: ts
      });
    }

    if (turns.length > 0) {
      const prev = turns[turns.length - 1];
      const wasWarm = prev.cacheRead >= warmCacheThreshold;
      // Guard against false positives when a huge new tool output is appended
      // while the previously cached prefix itself still hits cleanly.
      const prefixActuallyLost = turn.cacheRead === 0 || turn.cacheRead < prev.cacheRead * prefixLossRatio;
      const rateDropPct = round1(prev.hitRatePct - turn.hitRatePct);
      const nonCachedPrompt = turn.uncachedInput + turn.cacheCreation;
      const zeroedWarmCache = turn.cacheRead === 0 && nonCachedPrompt >= warmCacheThreshold;
      const severeRateDrop = rateDropPct >= dropThresholdPct;

      if (wasWarm && prefixActuallyLost && (severeRateDrop || zeroedWarmCache)) {
        const modelSwitched = Boolean(prev.model && turn.model && prev.model !== turn.model);
        const switchedTo5mHere = has5m && !has1h;
        const isSilentDowngrade1hTo5m = Boolean(
          prior1hTurnForCheck !== null &&
          gapSec !== null &&
          gapSec > 300 &&
          gapSec <= 3600 &&
          (switchedTo5mHere || priorDowngradeTurnForCheck !== null)
        );

        let cause = 'UNEXPLAINED_PREFIX_BREAK';
        let evidence = '';

        if (turn.hadCompactionBefore) {
          cause = 'COMPACTION_RESET';
          evidence = 'Compaction boundary occurred before this turn, replacing prior cached prefix.';
        } else if (modelSwitched) {
          cause = 'MODEL_SWITCH';
          evidence = `Model changed from ${prev.model} to ${turn.model}.`;
        } else if (gapSec !== null && gapSec > 3600) {
          cause = 'TTL_GAP_1H';
          evidence = `Wall-clock idle gap of ${formatGapDuration(gapSec)} exceeded 1h cache TTL.`;
        } else if (isSilentDowngrade1hTo5m) {
          cause = 'TTL_SILENT_DOWNGRADE_1H_TO_5M';
          const downTurn = priorDowngradeTurnForCheck ?? turn.turnIndex;
          evidence = `Session wrote 1h ephemeral cache (T${prior1hTurnForCheck}) then switched to 5m writes (T${downTurn}); ${formatGapDuration(gapSec)} idle gap expired prefix before 1h TTL.`;
        } else if (gapSec !== null && gapSec > 300) {
          cause = 'TTL_GAP_5M';
          evidence = `Wall-clock idle gap of ${formatGapDuration(gapSec)} exceeded 5m cache TTL.`;
        } else {
          cause = 'UNEXPLAINED_PREFIX_BREAK';
          const gapPart = gapSec !== null ? `idle gap ${formatGapDuration(gapSec)} <= 5m` : 'no TTL gap recorded';
          evidence = `Warm prefix collapsed (${prev.cacheRead.toLocaleString()}t -> ${turn.cacheRead.toLocaleString()}t) with same model, no compaction, and ${gapPart}.`;
        }

        const lostPrefixTokens = Math.max(0, prev.cacheRead - turn.cacheRead);
        const extraUncachedTokens = Math.min(nonCachedPrompt, lostPrefixTokens);

        const pricing = lookupReferencePricing(turn.model || prev.model);
        let estimatedExtraUsd = null;
        if (pricing && extraUncachedTokens > 0) {
          const creationPart = Math.min(extraUncachedTokens, turn.cacheCreation);
          const uncachedPart = Math.max(0, extraUncachedTokens - creationPart);
          const rate5m = pricing.cacheWrite5mPerM ?? pricing.cacheWritePerM;
          const rate1h = pricing.cacheWrite1hPerM ?? rate5m;
          let creationDelta = 0;
          if (ephemeral1hInputTokens !== null || ephemeral5mInputTokens !== null) {
            const c1h = Math.min(creationPart, ephemeral1hInputTokens ?? 0);
            const c5m = Math.max(0, creationPart - c1h);
            creationDelta =
              c1h * Math.max(0, rate1h - pricing.cacheReadPerM) +
              c5m * Math.max(0, rate5m - pricing.cacheReadPerM);
          } else {
            creationDelta = creationPart * Math.max(0, rate5m - pricing.cacheReadPerM);
          }
          const deltaUsd = (
            creationDelta +
            uncachedPart * Math.max(0, pricing.inputPerM - pricing.cacheReadPerM)
          ) / 1_000_000;
          estimatedExtraUsd = round4(deltaUsd);
        }

        let ttlEvidence = null;
        if (cause === 'TTL_SILENT_DOWNGRADE_1H_TO_5M') {
          const rate5m = pricing ? (pricing.cacheWrite5mPerM ?? pricing.cacheWritePerM) : null;
          const rate1h = pricing ? (pricing.cacheWrite1hPerM ?? rate5m) : null;
          const writeRateDeltaPerM = (rate1h !== null && rate5m !== null) ? round4(rate1h - rate5m) : null;
          const writeRateDiffUsd = (writeRateDeltaPerM !== null && turn.cacheCreation > 0)
            ? round4((turn.cacheCreation * writeRateDeltaPerM) / 1_000_000)
            : null;
          ttlEvidence = {
            prior1hTurnIndex: prior1hTurnForCheck,
            downgradeTurnIndex: priorDowngradeTurnForCheck ?? turn.turnIndex,
            gapSec: turn.gapSec,
            ephemeral5mTokens: ephemeral5mInputTokens ?? 0,
            ephemeral1hTokens: ephemeral1hInputTokens ?? 0,
            writeRate5mPerM: rate5m,
            writeRate1hPerM: rate1h,
            writeRateDeltaPerM,
            writeRateDiffUsd,
            estimatedDowngradeWasteUsd: estimatedExtraUsd
          };
        }

        turn.isCliff = true;
        turn.cliffCause = cause;

        cliffs.push({
          id: `CC${cliffs.length + 1}`,
          turnIndex: turn.turnIndex,
          prevTurnIndex: prev.turnIndex,
          lineNumber: turn.lineNumber,
          timestamp: turn.timestamp,
          gapSec: turn.gapSec,
          cause,
          causeLabel: CAUSE_LABELS[cause],
          evidence,
          ttlEvidence,
          prevModel: prev.model,
          model: turn.model,
          prevHitRatePct: prev.hitRatePct,
          hitRatePct: turn.hitRatePct,
          dropPctPoints: rateDropPct,
          prevCacheRead: prev.cacheRead,
          cacheRead: turn.cacheRead,
          cacheCreation: turn.cacheCreation,
          ephemeral5mInputTokens,
          ephemeral1hInputTokens,
          uncachedInput: turn.uncachedInput,
          extraUncachedTokens,
          estimatedExtraUsd,
          pricingModel: pricing ? pricing.label : null
        });
      }
    }

    // Update dual-TTL state after evaluating this turn
    if (has1h) {
      last1hTurnIndex = turnIndex;
      downgradedTo5mTurnIndex = null;
    } else if (has5m && last1hTurnIndex !== null && downgradedTo5mTurnIndex === null) {
      downgradedTo5mTurnIndex = turnIndex;
    }
    if (turnTtlTier) lastTtlTier = turnTtlTier;

    turns.push(turn);
  }

  const totalInputTokens = totalCacheRead + totalCacheCreation + totalUncachedInput;
  const overallHitRatePct = totalInputTokens > 0 ? round1((totalCacheRead / totalInputTokens) * 100) : null;
  const avgTurnHitRatePct = hitRateSamples > 0 ? round1(hitRateSum / hitRateSamples) : null;

  const totalExtraTokens = cliffs.reduce((s, c) => s + c.extraUncachedTokens, 0);
  const pricedCliffs = cliffs.filter((c) => typeof c.estimatedExtraUsd === 'number');
  const totalEstimatedExtraUsd = pricedCliffs.length > 0
    ? round4(pricedCliffs.reduce((s, c) => s + c.estimatedExtraUsd, 0))
    : null;

  const causeBreakdown = {};
  for (const c of cliffs) {
    causeBreakdown[c.cause] = (causeBreakdown[c.cause] || 0) + 1;
  }

  const downgradeCliffs = cliffs.filter((c) => c.cause === 'TTL_SILENT_DOWNGRADE_1H_TO_5M');
  const pricedDowngrades = downgradeCliffs.filter((c) => typeof c.estimatedExtraUsd === 'number');
  const totalDualWriteTokens = total5mWriteTokens + total1hWriteTokens;

  const dualTtl = {
    hasDualTtlData,
    total5mWriteTokens,
    total1hWriteTokens,
    share1hPct: totalDualWriteTokens > 0 ? round1((total1hWriteTokens / totalDualWriteTokens) * 100) : null,
    transitions: ttlTransitions,
    downgradeCount: downgradeCliffs.length,
    estimated5mWriteCostUsd: hasPricedDualTtl ? round4(estimated5mWriteCostUsd) : null,
    estimated1hWriteCostUsd: hasPricedDualTtl ? round4(estimated1hWriteCostUsd) : null,
    estimated1hPremiumVs5mUsd: hasPricedDualTtl ? round4(estimated1hPremiumVs5mUsd) : null,
    estimatedDowngradeWasteUsd: pricedDowngrades.length > 0
      ? round4(pricedDowngrades.reduce((s, c) => s + c.estimatedExtraUsd, 0))
      : null,
    serviceTiers: [...serviceTiers],
    speeds: [...speeds]
  };

  return {
    hasUsageData: turns.length > 0,
    turnCount: turns.length,
    totals: {
      cacheRead: totalCacheRead,
      cacheCreation: totalCacheCreation,
      ephemeral5mWrite: total5mWriteTokens,
      ephemeral1hWrite: total1hWriteTokens,
      uncachedInput: totalUncachedInput,
      totalInput: totalInputTokens,
      output: totalOutputTokens,
      peakCacheRead,
      overallHitRatePct,
      avgTurnHitRatePct
    },
    dualTtl,
    cliffs,
    summary: {
      cliffCount: cliffs.length,
      totalExtraTokens,
      totalEstimatedExtraUsd,
      usdPartial: pricedCliffs.length > 0 && pricedCliffs.length < cliffs.length,
      causeBreakdown,
      pricingNote: PRICING_NOTE,
      granularityNote: GRANULARITY_NOTE
    },
    turns
  };
}
