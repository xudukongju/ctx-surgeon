import fs from 'node:fs';
import path from 'node:path';
import { parseSession } from '../adapters/index.mjs';
import { analyzeCacheCliffs, estimateTurnCostUsd, lookupReferencePricing } from './cache.mjs';

export const SUBAGENT_ALERT_CODES = Object.freeze({
  SUBAGENT_MODEL_DRIFT: 'SUBAGENT_MODEL_DRIFT',
  SUBAGENT_FANOUT_SPIKE: 'SUBAGENT_FANOUT_SPIKE',
  SUBAGENT_COLD_CACHE: 'SUBAGENT_COLD_CACHE'
});

export const SUBAGENT_ALERT_LABELS = Object.freeze({
  SUBAGENT_MODEL_DRIFT: 'Subagent Model Drift',
  SUBAGENT_FANOUT_SPIKE: 'Subagent Fanout Spike',
  SUBAGENT_COLD_CACHE: 'Subagent Cold Cache'
});

function round1(val) {
  return Number(val.toFixed(1));
}

function round4(val) {
  return Number(val.toFixed(4));
}

function parseMs(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return ts;
  if (typeof ts !== 'string' || !ts) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Coarse model cost tier fallback when a model is not in the public reference table.
 * Higher integer = heavier/more expensive tier.
 * @param {string | null | undefined} modelName
 * @returns {number | null}
 */
function inferModelTier(modelName) {
  if (!modelName || typeof modelName !== 'string') return null;
  const m = modelName.toLowerCase();
  if (/haiku|mini|nano|flash/.test(m)) return 1;
  if (/sonnet|gpt-4\.1|gpt-4o|o4-mini/.test(m)) return 2;
  if (/opus|o3\b|pro\b|gpt-5(?!-(?:mini|nano))/.test(m)) return 3;
  return null;
}

/**
 * Normalize model family name for comparison (strip provider prefix, date suffix, and [1m]).
 * @param {string | null | undefined} modelName
 */
function normalizeModelBase(modelName) {
  if (!modelName || typeof modelName !== 'string') return '';
  return modelName
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9_-]+\//, '')
    .replace(/\[[^\]]+\]$/, '')
    .replace(/-\d{8}$/, '');
}

/**
 * Summarize a single session (root or subagent) into a uniform tree node.
 * @param {object} session
 * @param {'root' | 'subagent'} role
 * @param {object | null} [precomputedCacheAutopsy]
 */
function summarizeTreeNode(session, role, precomputedCacheAutopsy = null) {
  const cacheAutopsy = precomputedCacheAutopsy || analyzeCacheCliffs(session);
  const turns = Array.isArray(cacheAutopsy.turns) ? cacheAutopsy.turns : [];
  const events = Array.isArray(session.events) ? session.events : [];
  const estimatedEventTokens = events.reduce((s, e) => s + (Number(e.tokens) || 0), 0);

  const hasUsage = cacheAutopsy.hasUsageData && turns.length > 0;
  const inputTokens = hasUsage ? cacheAutopsy.totals.uncachedInput : 0;
  const cacheReadTokens = hasUsage ? cacheAutopsy.totals.cacheRead : 0;
  const cacheWriteTokens = hasUsage ? cacheAutopsy.totals.cacheCreation : 0;
  const outputTokens = hasUsage ? cacheAutopsy.totals.output : 0;
  const totalInputTokens = hasUsage ? cacheAutopsy.totals.totalInput : estimatedEventTokens;
  const totalTokens = hasUsage ? (totalInputTokens + outputTokens) : estimatedEventTokens;

  let peakContextTokens = 0;
  const modelsObserved = new Set();
  if (session.model) modelsObserved.add(session.model);

  let costSum = 0;
  let pricedTurns = 0;
  for (const t of turns) {
    if (t.totalInput > peakContextTokens) peakContextTokens = t.totalInput;
    if (t.model) modelsObserved.add(t.model);
    const turnUsd = estimateTurnCostUsd(t, session.model);
    if (typeof turnUsd === 'number') {
      costSum += turnUsd;
      pricedTurns++;
    }
  }
  if (!peakContextTokens) {
    peakContextTokens = session.reportedUsage?.lastContextTokens || estimatedEventTokens;
  }

  const primaryModel = session.model || [...modelsObserved][0] || null;
  const pricing = lookupReferencePricing(primaryModel);
  const estimatedCostUsd = pricedTurns > 0 ? round4(costSum) : null;

  const startMs = parseMs(session.startedAt);
  const endMs = parseMs(session.endedAt);
  const durationSec = (startMs !== null && endMs !== null && endMs >= startMs)
    ? round1((endMs - startMs) / 1000)
    : null;

  const fallbackAgentId = session.filePath
    ? path.basename(session.filePath, '.jsonl').replace(/^agent-/, '')
    : (session.sessionId || 'subagent');

  return {
    role,
    id: role === 'root' ? (session.sessionId || 'root') : (session.agentId || fallbackAgentId),
    sessionId: session.sessionId || null,
    agentId: role === 'root' ? null : (session.agentId || fallbackAgentId),
    agent: session.agent || 'claude',
    filePath: session.filePath || null,
    model: primaryModel,
    modelsObserved: [...modelsObserved],
    pricingModel: pricing ? pricing.label : null,
    turnCount: turns.length,
    eventCount: events.length,
    contextWindow: session.contextWindow || 200_000,
    peakContextTokens,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalInputTokens,
    totalTokens,
    estimatedEventTokens,
    overallHitRatePct: cacheAutopsy.totals.overallHitRatePct,
    cliffCount: cacheAutopsy.summary.cliffCount,
    downgradeCount: cacheAutopsy.dualTtl?.downgradeCount || 0,
    estimatedCostUsd,
    costPartial: pricedTurns > 0 && pricedTurns < turns.length,
    startedAt: session.startedAt || null,
    endedAt: session.endedAt || null,
    durationSec,
    alerts: []
  };
}

/**
 * Build a parent-child Subagent Cost / Context / Cache attribution tree, compute
 * Hidden Subagent Tax %, and detect deterministic subagent alerts:
 * - SUBAGENT_MODEL_DRIFT
 * - SUBAGENT_FANOUT_SPIKE
 * - SUBAGENT_COLD_CACHE
 *
 * @param {object} parentSession - Parsed parent session object
 * @param {Array<string | object>} [subagentSources=[]] - File paths or pre-parsed subagent sessions
 * @param {{
 *   parentCacheAutopsy?: object,
 *   fanoutCountThreshold?: number,
 *   fanoutTaxPctThreshold?: number,
 *   fanoutTurnsThreshold?: number,
 *   coldCacheHitRateThreshold?: number,
 *   coldCacheMinInputTokens?: number
 * }} [options]
 */
export async function analyzeSubagentTree(parentSession, subagentSources = [], options = {}) {
  const fanoutCountThreshold = Number.isFinite(options.fanoutCountThreshold) ? options.fanoutCountThreshold : 5;
  const fanoutTaxPctThreshold = Number.isFinite(options.fanoutTaxPctThreshold) ? options.fanoutTaxPctThreshold : 35;
  const fanoutTurnsThreshold = Number.isFinite(options.fanoutTurnsThreshold) ? options.fanoutTurnsThreshold : 16;
  const coldCacheHitRateThreshold = Number.isFinite(options.coldCacheHitRateThreshold) ? options.coldCacheHitRateThreshold : 30;
  const coldCacheMinInputTokens = Number.isFinite(options.coldCacheMinInputTokens) ? options.coldCacheMinInputTokens : 5_000;

  const root = summarizeTreeNode(parentSession, 'root', options.parentCacheAutopsy || null);

  const maxSubagentFileBytes = Number(options.maxSubagentFileBytes) > 0
    ? Number(options.maxSubagentFileBytes)
    : 0;
  const subagentSessions = [];
  const parseErrors = [];
  const hintedAgent = (parentSession?.agent === 'claude' || parentSession?.agent === 'kiki')
    ? parentSession.agent
    : undefined;

  for (const src of subagentSources || []) {
    if (!src) continue;
    if (typeof src === 'string') {
      try {
        if (maxSubagentFileBytes > 0) {
          const st = await fs.promises.stat(src);
          if (st.size > maxSubagentFileBytes) {
            parseErrors.push({ filePath: src, error: `exceeds ${Math.round(maxSubagentFileBytes / (1024 * 1024))} MiB cap` });
            continue;
          }
        }
        const parsed = await parseSession(src, hintedAgent);
        subagentSessions.push(parsed);
      } catch (err) {
        parseErrors.push({ filePath: src, error: err?.message || 'parse failed' });
      }
    } else if (typeof src === 'object') {
      subagentSessions.push(src);
    }
  }

  const children = subagentSessions.map((s) => summarizeTreeNode(s, 'subagent'));
  children.sort((a, b) => b.totalTokens - a.totalTokens);

  const subagentTokens = children.reduce((s, c) => s + c.totalTokens, 0);
  const totalTreeTokens = root.totalTokens + subagentTokens;
  const hiddenSubagentTaxTokensPct = totalTreeTokens > 0
    ? round1((subagentTokens / totalTreeTokens) * 100)
    : 0;

  const totalSubagentTurns = children.reduce((s, c) => s + c.turnCount, 0);
  const totalSubagentCacheRead = children.reduce((s, c) => s + c.cacheReadTokens, 0);
  const totalSubagentInput = children.reduce((s, c) => s + c.totalInputTokens, 0);
  const subagentCacheHitRatePct = totalSubagentInput > 0
    ? round1((totalSubagentCacheRead / totalSubagentInput) * 100)
    : null;

  const totalTreeCacheRead = root.cacheReadTokens + totalSubagentCacheRead;
  const totalTreeInput = root.totalInputTokens + totalSubagentInput;
  const treeCacheHitRatePct = totalTreeInput > 0
    ? round1((totalTreeCacheRead / totalTreeInput) * 100)
    : null;

  const pricedChildren = children.filter((c) => typeof c.estimatedCostUsd === 'number');
  const rootCostUsd = typeof root.estimatedCostUsd === 'number' ? root.estimatedCostUsd : null;
  const subagentCostUsd = pricedChildren.length > 0
    ? round4(pricedChildren.reduce((s, c) => s + c.estimatedCostUsd, 0))
    : (children.length === 0 ? 0 : null);

  let totalTreeCostUsd = null;
  let hiddenSubagentTaxCostPct = null;
  if (rootCostUsd !== null && subagentCostUsd !== null) {
    totalTreeCostUsd = round4(rootCostUsd + subagentCostUsd);
    hiddenSubagentTaxCostPct = totalTreeCostUsd > 0
      ? round1((subagentCostUsd / totalTreeCostUsd) * 100)
      : 0;
  } else if (rootCostUsd !== null && children.length === 0) {
    totalTreeCostUsd = rootCostUsd;
    hiddenSubagentTaxCostPct = 0;
  } else if (subagentCostUsd !== null && root.totalTokens === 0) {
    totalTreeCostUsd = subagentCostUsd;
    hiddenSubagentTaxCostPct = subagentCostUsd > 0 ? 100 : 0;
  }

  const alerts = [];

  if (children.length > 0) {
    const parentPricing = lookupReferencePricing(root.model);
    const parentTier = inferModelTier(root.model);
    const parentBase = normalizeModelBase(root.model);

    // 1. SUBAGENT_MODEL_DRIFT: child silently escalates to a more expensive model tier than root
    for (const child of children) {
      if (!child.model || !root.model) continue;
      const childBase = normalizeModelBase(child.model);
      if (childBase === parentBase) continue;

      const childPricing = lookupReferencePricing(child.model);
      const childTier = inferModelTier(child.model);

      let isUpgradeDrift = false;
      let rateRatio = null;
      if (parentPricing && childPricing) {
        if (childPricing.inputPerM > parentPricing.inputPerM * 1.1) {
          isUpgradeDrift = true;
          rateRatio = round1(childPricing.inputPerM / Math.max(0.01, parentPricing.inputPerM));
        }
      } else if (parentTier !== null && childTier !== null && childTier > parentTier) {
        isUpgradeDrift = true;
      }

      if (isUpgradeDrift) {
        const alert = {
          code: SUBAGENT_ALERT_CODES.SUBAGENT_MODEL_DRIFT,
          label: SUBAGENT_ALERT_LABELS.SUBAGENT_MODEL_DRIFT,
          severity: 'high',
          agentId: child.agentId,
          parentModel: root.model,
          childModel: child.model,
          rateRatio,
          tokens: child.totalTokens,
          estimatedCostUsd: child.estimatedCostUsd,
          message: `Subagent ${child.agentId} drifted from ${root.model} to higher-cost ${child.model}${rateRatio ? ` (${rateRatio}x input rate)` : ''}, burning ${child.totalTokens.toLocaleString()}t${child.estimatedCostUsd !== null ? ` (~$${child.estimatedCostUsd.toFixed(4)})` : ''}.`
        };
        alerts.push(alert);
        child.alerts.push(alert.code);
      }
    }

    // 2. SUBAGENT_COLD_CACHE: child has significant input volume with very low cache hit rate
    for (const child of children) {
      const hasColdSample = child.totalInputTokens >= coldCacheMinInputTokens || child.turnCount >= 2;
      if (!hasColdSample || child.overallHitRatePct === null) continue;
      const severeCold = child.overallHitRatePct < coldCacheHitRateThreshold &&
        (root.overallHitRatePct === null || child.overallHitRatePct <= root.overallHitRatePct - 15 || child.overallHitRatePct < 25);

      if (severeCold) {
        const alert = {
          code: SUBAGENT_ALERT_CODES.SUBAGENT_COLD_CACHE,
          label: SUBAGENT_ALERT_LABELS.SUBAGENT_COLD_CACHE,
          severity: child.overallHitRatePct < 15 ? 'high' : 'warn',
          agentId: child.agentId,
          hitRatePct: child.overallHitRatePct,
          parentHitRatePct: root.overallHitRatePct,
          coldInputTokens: child.inputTokens + child.cacheWriteTokens,
          estimatedCostUsd: child.estimatedCostUsd,
          message: `Subagent ${child.agentId} averaged only ${child.overallHitRatePct}% cache hit rate across ${child.turnCount} turns (${(child.inputTokens + child.cacheWriteTokens).toLocaleString()} cold input tokens).`
        };
        alerts.push(alert);
        child.alerts.push(alert.code);
      }
    }

    // 3. SUBAGENT_FANOUT_SPIKE: high subagent count, high hidden subagent token tax, or heavy turn burn
    const hitCountSpike = children.length >= fanoutCountThreshold;
    const hitTaxSpike = hiddenSubagentTaxTokensPct >= fanoutTaxPctThreshold && subagentTokens >= 10_000;
    const hitTurnBurnSpike = children.length >= 3 && totalSubagentTurns >= fanoutTurnsThreshold;

    if (hitCountSpike || hitTaxSpike || hitTurnBurnSpike) {
      const reasons = [];
      if (hitCountSpike) reasons.push(`${children.length} subagents spawned (threshold >= ${fanoutCountThreshold})`);
      if (hitTaxSpike) reasons.push(`subagents consumed ${hiddenSubagentTaxTokensPct}% of total tree tokens (threshold >= ${fanoutTaxPctThreshold}%)`);
      if (hitTurnBurnSpike) reasons.push(`${totalSubagentTurns} cumulative subagent turns across ${children.length} workers`);

      const alert = {
        code: SUBAGENT_ALERT_CODES.SUBAGENT_FANOUT_SPIKE,
        label: SUBAGENT_ALERT_LABELS.SUBAGENT_FANOUT_SPIKE,
        severity: (hitCountSpike && hitTaxSpike) || hiddenSubagentTaxTokensPct >= 50 ? 'high' : 'warn',
        agentId: null,
        subagentCount: children.length,
        totalSubagentTurns,
        hiddenSubagentTaxTokensPct,
        hiddenSubagentTaxCostPct,
        message: `Subagent fanout spike detected: ${reasons.join('; ')}.`
      };
      alerts.push(alert);
    }
  }

  return {
    hasSubagents: children.length > 0,
    subagentCount: children.length,
    root,
    children,
    totals: {
      rootTokens: root.totalTokens,
      subagentTokens,
      totalTreeTokens,
      hiddenSubagentTaxTokensPct,
      rootCostUsd,
      subagentCostUsd,
      totalTreeCostUsd,
      hiddenSubagentTaxCostPct,
      costPartial: pricedChildren.length > 0 && (pricedChildren.length < children.length || rootCostUsd === null),
      totalSubagentTurns,
      subagentCacheHitRatePct,
      treeCacheHitRatePct
    },
    alerts,
    parseErrors
  };
}
