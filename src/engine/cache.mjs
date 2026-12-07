/**
 * Deterministic Prompt-Cache Cliff Autopsy engine.
 *
 * Inspects per-turn prompt-cache usage records across Claude Code, Codex CLI,
 * and Kiki wire logs, detects genuine cache-prefix collapses, and attributes
 * each cliff strictly from observable evidence (compaction boundaries, model
 * switches, wall-clock TTL gaps, or unexplained prefix breaks).
 */

export const PRICING_NOTE =
  'Estimated at public reference list rates (USD per 1M tokens); unrecognized or custom models return null.';

export const GRANULARITY_NOTE =
  'T# indexes individual usage records (model calls); gap measures wall-clock elapsed time between consecutive usage records.';

/**
 * Public reference list rates (USD per 1M input / cache-read / cache-write tokens).
 * Ordered from most specific to broader public families. Never matches private/internal aliases.
 */
const REFERENCE_PRICE_RULES = [
  { pattern: /^claude-opus-4-[56](?:$|-)/i, label: 'claude-opus-4.5/4.6', input: 5.0, cacheRead: 0.5, cacheWrite: 6.25 },
  { pattern: /^claude-opus-4(?:-[01])?(?:$|-)/i, label: 'claude-opus-4', input: 15.0, cacheRead: 1.5, cacheWrite: 18.75 },
  { pattern: /^claude-sonnet-4(?:-[0-9]+)?(?:$|-)/i, label: 'claude-sonnet-4', input: 3.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { pattern: /^claude-3-7-sonnet/i, label: 'claude-3.7-sonnet', input: 3.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { pattern: /^claude-3-5-sonnet/i, label: 'claude-3.5-sonnet', input: 3.0, cacheRead: 0.3, cacheWrite: 3.75 },
  { pattern: /^claude-haiku-4-5/i, label: 'claude-haiku-4.5', input: 1.0, cacheRead: 0.1, cacheWrite: 1.25 },
  { pattern: /^claude-3-5-haiku/i, label: 'claude-3.5-haiku', input: 0.8, cacheRead: 0.08, cacheWrite: 1.0 },
  { pattern: /^gpt-5-mini/i, label: 'gpt-5-mini', input: 0.25, cacheRead: 0.025, cacheWrite: 0.25 },
  { pattern: /^gpt-5-nano/i, label: 'gpt-5-nano', input: 0.05, cacheRead: 0.005, cacheWrite: 0.05 },
  { pattern: /^gpt-5(?:\.[0-9]+)?(?:-codex)?(?:$|-)/i, label: 'gpt-5', input: 1.25, cacheRead: 0.125, cacheWrite: 1.25 },
  { pattern: /^gpt-4\.1-mini/i, label: 'gpt-4.1-mini', input: 0.4, cacheRead: 0.1, cacheWrite: 0.4 },
  { pattern: /^gpt-4\.1-nano/i, label: 'gpt-4.1-nano', input: 0.1, cacheRead: 0.025, cacheWrite: 0.1 },
  { pattern: /^gpt-4\.1(?:$|-)/i, label: 'gpt-4.1', input: 2.0, cacheRead: 0.5, cacheWrite: 2.0 },
  { pattern: /^gpt-4o-mini/i, label: 'gpt-4o-mini', input: 0.15, cacheRead: 0.075, cacheWrite: 0.15 },
  { pattern: /^gpt-4o(?:$|-)/i, label: 'gpt-4o', input: 2.5, cacheRead: 1.25, cacheWrite: 2.5 },
  { pattern: /^o3(?:$|-)/i, label: 'o3', input: 2.0, cacheRead: 0.5, cacheWrite: 2.0 },
  { pattern: /^o4-mini(?:$|-)/i, label: 'o4-mini', input: 1.1, cacheRead: 0.275, cacheWrite: 1.1 },
  { pattern: /^gemini-2\.5-pro(?:$|-)/i, label: 'gemini-2.5-pro', input: 1.25, cacheRead: 0.125, cacheWrite: 1.25 },
  { pattern: /^gemini-2\.5-flash(?:$|-)/i, label: 'gemini-2.5-flash', input: 0.3, cacheRead: 0.03, cacheWrite: 0.3 }
];

export const CAUSE_LABELS = {
  COMPACTION_RESET: 'Compaction Reset',
  MODEL_SWITCH: 'Model Switch',
  TTL_GAP_1H: 'TTL Gap (>60m)',
  TTL_GAP_5M: 'TTL Gap (>5m)',
  UNEXPLAINED_PREFIX_BREAK: 'Unexplained Prefix Break'
};

/**
 * Resolve public reference rates for a model identifier, or null when unrecognized.
 * @param {string | null | undefined} modelName
 */
export function lookupReferencePricing(modelName) {
  if (!modelName || typeof modelName !== 'string') return null;
  const cleaned = modelName.trim().replace(/^[a-z0-9_-]+\//i, '');
  for (const rule of REFERENCE_PRICE_RULES) {
    if (rule.pattern.test(cleaned)) {
      return {
        label: rule.label,
        inputPerM: rule.input,
        cacheReadPerM: rule.cacheRead,
        cacheWritePerM: rule.cacheWrite
      };
    }
  }
  return null;
}

function parseTimestampMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts !== 'string' || !ts) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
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
 * Analyze per-turn prompt-cache efficiency and detect cache cliffs.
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

  let totalCacheRead = 0;
  let totalCacheCreation = 0;
  let totalUncachedInput = 0;
  let totalOutputTokens = 0;
  let peakCacheRead = 0;
  let hitRateSum = 0;
  let hitRateSamples = 0;

  let prevMs = null;

  for (let i = 0; i < rawTurns.length; i++) {
    const raw = rawTurns[i] || {};
    const uncachedInput = Math.max(0, Number(raw.uncachedInput) || 0);
    const cacheRead = Math.max(0, Number(raw.cacheRead) || 0);
    const cacheCreation = Math.max(0, Number(raw.cacheCreation) || 0);
    const output = Math.max(0, Number(raw.output) || 0);
    const totalInput = uncachedInput + cacheRead + cacheCreation;
    const hitRate = totalInput > 0 ? cacheRead / totalInput : 0;
    const hitRatePct = round1(hitRate * 100);
    const ts = raw.timestamp || null;
    const ms = parseTimestampMs(ts);
    const gapSec = (ms !== null && prevMs !== null) ? Math.max(0, (ms - prevMs) / 1000) : null;
    if (ms !== null) prevMs = ms;

    const model = raw.model || defaultModel || null;

    totalCacheRead += cacheRead;
    totalCacheCreation += cacheCreation;
    totalUncachedInput += uncachedInput;
    totalOutputTokens += output;
    if (cacheRead > peakCacheRead) peakCacheRead = cacheRead;
    if (totalInput > 0) {
      hitRateSum += hitRatePct;
      hitRateSamples++;
    }

    const turn = {
      turnIndex: Number(raw.turnIndex) || (i + 1),
      lineNumber: raw.lineNumber ?? null,
      timestamp: ts,
      gapSec: gapSec !== null ? round1(gapSec) : null,
      model,
      uncachedInput,
      cacheRead,
      cacheCreation,
      output,
      totalInput,
      hitRatePct,
      hadCompactionBefore: Boolean(raw.hadCompactionBefore),
      hasThinking: Boolean(raw.hasThinking),
      isCliff: false,
      cliffCause: null
    };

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
          const deltaUsd = (
            creationPart * Math.max(0, pricing.cacheWritePerM - pricing.cacheReadPerM) +
            uncachedPart * Math.max(0, pricing.inputPerM - pricing.cacheReadPerM)
          ) / 1_000_000;
          estimatedExtraUsd = round4(deltaUsd);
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
          prevModel: prev.model,
          model: turn.model,
          prevHitRatePct: prev.hitRatePct,
          hitRatePct: turn.hitRatePct,
          dropPctPoints: rateDropPct,
          prevCacheRead: prev.cacheRead,
          cacheRead: turn.cacheRead,
          cacheCreation: turn.cacheCreation,
          uncachedInput: turn.uncachedInput,
          extraUncachedTokens,
          estimatedExtraUsd,
          pricingModel: pricing ? pricing.label : null
        });
      }
    }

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

  return {
    hasUsageData: turns.length > 0,
    turnCount: turns.length,
    totals: {
      cacheRead: totalCacheRead,
      cacheCreation: totalCacheCreation,
      uncachedInput: totalUncachedInput,
      totalInput: totalInputTokens,
      output: totalOutputTokens,
      peakCacheRead,
      overallHitRatePct,
      avgTurnHitRatePct
    },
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
