// Benchmark runner (simulation-ready). Cards and arms are interleaved card by card; each arm reads each card
// by itself (blind: a request carries only that card's photos and the fixed task, never another model's answer).
// Every request is reserved on the spend meter first; a refused reservation means the request is NOT sent and the
// arm stops (INCOMPLETE). At most 1 retry per request. Every request and outcome is logged.
import { MODELS, worstCaseMicroUsd, actualMicroUsd } from "./prices.mjs";
import { METER_FAULTS } from "./spend-meter.mjs";

export async function runBenchmark({ cards, arms, providers, meter, when = new Date(), log = [] }) {
  const stopped = new Map(); // arm id -> reason
  const results = [];
  // A meter fault (unreachable, wrong login, unexpected answer) or ANY refused settlement means the books can't be
  // trusted: stop EVERY arm, not just this one. Normal refusals ("cap", "disabled") stop only the arm.
  let halted = null;
  const haltAll = (reason) => { halted = reason; for (const a of arms) if (!stopped.has(a.id)) stopped.set(a.id, reason); };
  for (const card of cards) {
    for (const arm of arms) {
      if (stopped.has(arm.id)) continue;
      for (const call of arm.calls) {
        const model = call.model;
        const provider = MODELS[model]?.provider;
        let answer = null, sentAny = false;
        for (let attempt = 1; attempt <= 2 && answer == null; attempt++) {
          let worst;
          try { worst = worstCaseMicroUsd({ model, images: call.images, promptChars: call.prompt.length, maxOutputTokens: call.maxOutputTokens, reasoningAllowance: call.reasoningAllowance || 0, when }); }
          catch (e) { stopped.set(arm.id, e.code || "cost_unknown"); log.push({ card: card.id, arm: arm.id, model, attempt, sent: false, reason: e.code }); break; }
          const res = await meter.reserve(provider, worst);
          if (!res.ok) {
            log.push({ card: card.id, arm: arm.id, model, attempt, sent: false, reason: res.reason, worst });
            if (METER_FAULTS.includes(res.reason)) haltAll(res.reason); else stopped.set(arm.id, res.reason);
            break;
          }
          let reply = null, actual = null;
          sentAny = true;
          try {
            reply = await providers[provider]({ model, card: card.id, photos: card.photos.slice(0, call.images), task: call.prompt, maxOutputTokens: call.maxOutputTokens, reasoningAllowance: call.reasoningAllowance || 0, reasoning: call.reasoning });
            actual = actualMicroUsd(model, reply?.usage, when);
          } catch { actual = null; }
          const settled = await meter.settle(res, actual);
          log.push({ card: card.id, arm: arm.id, model, attempt, sent: true, worst, actual, charged: settled.charged, overage: settled.overage, ok: Boolean(reply?.answer), parseError: reply?.parseError ?? null, rawText: reply?.rawText ?? null, meta: reply?.meta ?? null, settle: settled.ok ? "ok" : settled.reason });
          // A settlement the meter does not accept means the books may be wrong: stop this arm at once.
          if (!settled.ok) { haltAll(`settle_${settled.reason}`); break; }
          answer = reply?.answer ?? null;
        }
        // Only requests that were actually SENT produce a result. A request the meter refused (never sent) is
        // "not run" for scoring, not a malformed answer (ChatGPT review follow-up, 2026-12-03).
        if (sentAny) results.push({ card: card.id, arm: arm.id, call: call.name, answer });
        if (stopped.has(arm.id)) break;
      }
    }
  }
  return { results, log, incomplete: Object.fromEntries(stopped), halted };
}
