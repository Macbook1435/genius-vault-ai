// Real provider connections for the benchmark (OpenAI, Google, Anthropic). Built and tested OFFLINE only: every
// test passes a fake `fetch`; nothing here has ever been sent to a provider. A paid run needs Gary's separate
// approvals (keys, meter switch-on) and happens on Gary's Mac (benchmark plan 11e).
//
// Each connection matches run.mjs: (request) -> { answer, rawText, usage: { inputTokens, outputTokens }, meta }.
// - BLIND: the request body is built ONLY from this card's photos and the fixed question (prompt.mjs). Nothing else
//   from the run (other models' answers, labels, earlier reads) can reach it.
// - OUTPUT CAP = maxOutputTokens + reasoningAllowance, the same total the meter reserved:
//     OpenAI max_output_tokens covers visible + reasoning tokens (OpenAI API reference);
//     Anthropic max_tokens includes thinking tokens (Anthropic API reference);
//     Google maxOutputTokens: whether it also caps "thinking" tokens is NOT confirmed (open question on Google's
//     own forum, checked 2026-12-03). Google's reported thoughtsTokenCount is therefore ALWAYS added to the cost,
//     and if a reply ever costs more than was reserved, the meter's overage rule charges it in full and switches
//     every provider OFF.
// - COST: from the provider's own usage report. Missing or malformed usage => thrown error => the runner settles
//   the FULL reservation (unknown cost = full reservation).
// - KEYS: passed in by the caller (read from the environment on Gary's Mac), never logged, never put in a URL
//   (Google's key goes in the x-goog-api-key header), and never included in an error message.
import { IDENTIFY_PROMPT, parseAnswer } from "./prompt.mjs";
import { MODELS } from "./prices.mjs";

const fail = (code) => Object.assign(new Error(code), { code });
const nonNegInt = (v) => Number.isSafeInteger(v) && v >= 0;

// Settings recorded with every result so ChatGPT can check they are comparable. Values to re-confirm on run day.
export const DEFAULT_SETTINGS = Object.freeze({
  openai: { endpoint: "https://api.openai.com/v1/responses", imageDetail: "high", reasoningEffort: "low" },
  google: { endpointBase: "https://generativelanguage.googleapis.com/v1beta/models", mediaResolution: "MEDIA_RESOLUTION_HIGH", thinkingLevel: "LOW" },
  anthropic: { endpoint: "https://api.anthropic.com/v1/messages", version: "2023-06-01" },
});

function checkRequest({ model, photos, task, maxOutputTokens, reasoningAllowance = 0 }, provider) {
  if (MODELS[model]?.provider !== provider) throw fail("model_provider_mismatch");
  if (task !== IDENTIFY_PROMPT) throw fail("not_the_fixed_question"); // only the reviewed question may be sent
  if (!Array.isArray(photos) || photos.length < 1 || photos.length > 4) throw fail("bad_photos");
  for (const p of photos) if (!p || p.mime !== "image/jpeg" || typeof p.base64 !== "string" || !p.base64) throw fail("bad_photo");
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens <= 0) throw fail("no_output_limit");
  if (!Number.isInteger(reasoningAllowance) || reasoningAllowance < 0) throw fail("bad_reasoning_allowance");
  return maxOutputTokens + reasoningAllowance;
}

async function post(fetchImpl, url, headers, body, timeoutMs) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  let res;
  try { res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body), signal: ctl.signal }); }
  catch { throw fail("network_or_timeout"); } // the error text is not kept: it could echo request details
  finally { clearTimeout(t); }
  if (!res || !res.ok) throw fail(`http_${res?.status ?? "none"}`);
  try { return await res.json(); } catch { throw fail("bad_response_json"); }
}

function result(provider, text, usage, meta) {
  const parsed = parseAnswer(text);
  return { answer: parsed.ok ? parsed.answer : null, rawText: typeof text === "string" ? text.slice(0, 4000) : null, parseError: parsed.ok ? null : parsed.error, usage, meta: { provider, ...meta } };
}

export function makeProviders({ keys = {}, fetchImpl = globalThis.fetch, settings = DEFAULT_SETTINGS, timeoutMs = 120000 } = {}) {
  const need = (p) => { const k = keys[p]; if (typeof k !== "string" || k.length < 10) throw fail(`no_key_${p}`); return k; };
  return {
    async openai(req) {
      const cap = checkRequest(req, "openai");
      const s = settings.openai;
      const body = {
        model: req.model,
        input: [{ role: "user", content: [
          ...req.photos.map((p) => ({ type: "input_image", image_url: `data:image/jpeg;base64,${p.base64}`, detail: s.imageDetail })),
          { type: "input_text", text: req.task },
        ] }],
        max_output_tokens: cap,
        store: false,
        ...(s.reasoningEffort && req.reasoning !== false ? { reasoning: { effort: s.reasoningEffort } } : {}),
      };
      const r = await post(fetchImpl, s.endpoint, { "content-type": "application/json", authorization: `Bearer ${need("openai")}` }, body, timeoutMs);
      const u = r?.usage;
      if (!nonNegInt(u?.input_tokens) || !nonNegInt(u?.output_tokens)) throw fail("usage_missing");
      const text = (r.output || []).filter((o) => o?.type === "message").flatMap((o) => o.content || []).filter((c) => c?.type === "output_text").map((c) => c.text).join("");
      return result("openai", text, { inputTokens: u.input_tokens, outputTokens: u.output_tokens }, { status: r.status ?? null, incomplete: r.incomplete_details?.reason ?? null, reasoningTokens: u.output_tokens_details?.reasoning_tokens ?? null, cap });
    },

    async google(req) {
      const cap = checkRequest(req, "google");
      const s = settings.google;
      const body = {
        contents: [{ role: "user", parts: [...req.photos.map((p) => ({ inlineData: { mimeType: "image/jpeg", data: p.base64 } })), { text: req.task }] }],
        generationConfig: { maxOutputTokens: cap, candidateCount: 1, mediaResolution: s.mediaResolution, thinkingConfig: { thinkingLevel: s.thinkingLevel } },
      };
      const url = `${s.endpointBase}/${encodeURIComponent(req.model)}:generateContent`;
      const r = await post(fetchImpl, url, { "content-type": "application/json", "x-goog-api-key": need("google") }, body, timeoutMs);
      const u = r?.usageMetadata;
      const cand = u?.candidatesTokenCount ?? 0, thoughts = u?.thoughtsTokenCount ?? 0;
      if (!nonNegInt(u?.promptTokenCount) || !nonNegInt(cand) || !nonNegInt(thoughts)) throw fail("usage_missing");
      const c0 = r.candidates?.[0];
      const text = (c0?.content?.parts || []).filter((p) => typeof p?.text === "string" && !p.thought).map((p) => p.text).join("");
      // Thinking tokens are billed as output, so they are always added here.
      return result("google", text, { inputTokens: u.promptTokenCount, outputTokens: cand + thoughts }, { finishReason: c0?.finishReason ?? null, thoughtsTokens: thoughts, cap });
    },

    async anthropic(req) {
      const cap = checkRequest(req, "anthropic");
      const s = settings.anthropic;
      const body = {
        model: req.model,
        max_tokens: cap,
        messages: [{ role: "user", content: [...req.photos.map((p) => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: p.base64 } })), { type: "text", text: req.task }] }],
      };
      const r = await post(fetchImpl, s.endpoint, { "content-type": "application/json", "x-api-key": need("anthropic"), "anthropic-version": s.version }, body, timeoutMs);
      const u = r?.usage;
      if (!nonNegInt(u?.input_tokens) || !nonNegInt(u?.output_tokens)) throw fail("usage_missing");
      // Cache fields, if ever present, are added to input so the cost is never under-counted.
      const extraIn = (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
      const text = (r.content || []).filter((b) => b?.type === "text").map((b) => b.text).join("");
      return result("anthropic", text, { inputTokens: u.input_tokens + extraIn, outputTokens: u.output_tokens }, { stopReason: r.stop_reason ?? null, cap });
    },
  };
}
