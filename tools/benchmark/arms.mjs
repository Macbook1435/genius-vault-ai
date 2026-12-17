// Phase-1 arms (benchmark plan section 1 / 11b). Every call sends the same two photos (front, back) and the same
// fixed question. Output caps are identical for every model; reasoning models get the same reasoning allowance,
// which the meter reserves up front and the provider connection enforces as part of the output cap.
// To re-confirm on run day: model IDs on each provider's model page, and the settings in providers.mjs.
import { IDENTIFY_PROMPT } from "./prompt.mjs";

const call = (name, model, { reasoning = true } = {}) => ({
  name, model, images: 2, prompt: IDENTIFY_PROMPT, maxOutputTokens: 1200,
  reasoningAllowance: reasoning ? 2000 : 0, reasoning,
});

export const PHASE1_ARMS = Object.freeze([
  // A0 = today's scanner pair: two independent blind reads (no call sees the other's answer). Pair agreement is
  // judged afterwards from the log, at no extra cost.
  { id: "A0", calls: [call("fast_read", "gpt-4o-mini", { reasoning: false }), call("strong_read", "gpt-4o", { reasoning: false })] },
  { id: "A1", calls: [call("read", "gpt-6-luna")] },
  { id: "A2", calls: [call("read", "gpt-6.1-terra")] },
  { id: "A3", calls: [call("read", "gemini-3.8-flash")] },
  { id: "A4", calls: [call("read", "claude-sonnet-5-5")] },
]);
