// Offline stand-in for the OpenAI SDK. Answers come from the test scenario (fakes.vision).
// Every request is recorded with what it would have cost to send: model, max_tokens, number of images,
// image detail and image data size (for the offline usage measurement; no request ever leaves the process).
// GV_FAKE_OPENAI_429=n makes each request fail with a 429 n times before it succeeds (worst-case retry measurement).
import { fakes } from "./fake-state.mjs";
export default class OpenAI {
  constructor(opts = {}) {
    fakes.openaiClientOptions = { ...opts, apiKey: opts.apiKey ? "(set)" : opts.apiKey };
    const attempts = new WeakMap(); // keyed by the request's content array, which askVision reuses on each retry
    this.chat = { completions: { create: async (params) => {
      const name = params?.response_format?.json_schema?.name;
      const parts = (params?.messages || []).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
      const images = parts.filter((p) => p?.type === "image_url");
      const prompt = parts.filter((p) => p?.type === "text").map((p) => p.text || "").join("");
      const key = params?.messages?.[0]?.content || params;
      const n = (attempts.get(key) || 0) + 1; attempts.set(key, n);
      const forced = Number(process.env.GV_FAKE_OPENAI_429 || 0);
      fakes.visionCalls.push({ name, model: params?.model, max_tokens: params?.max_tokens ?? null, max_completion_tokens: params?.max_completion_tokens ?? null, reasoning_effort: params?.reasoning_effort ?? null, images: images.length,
        imageChars: images.reduce((s, p) => s + String(p?.image_url?.url || "").length, 0),
        details: [...new Set(images.map((p) => p?.image_url?.detail || "auto"))], promptChars: prompt.length,
        schemaChars: JSON.stringify(params?.response_format || {}).length,
        ...(fakes.keepImages ? { imageUrls: images.map((p) => String(p?.image_url?.url || "")) } : {}),
        attempt: n, failed429: n <= forced });
      if (n <= forced) { const e = new Error("fake 429"); e.status = 429; e.headers = { "retry-after": "0.001" }; throw e; }
      attempts.delete(key);
      if (!fakes.vision) throw new Error("fake vision not configured");
      const out = await fakes.vision(name, params);
      // { __raw: "..." } sends that exact text back (e.g. a cut-off JSON answer); null sends an empty answer.
      const content = out == null ? null : (typeof out === "object" && "__raw" in out ? out.__raw : JSON.stringify(out));
      // fakes.usage (dollar-cap tests): an OpenAI-style usage report, or a function (name, params) returning one.
      const usage = typeof fakes.usage === "function" ? fakes.usage(name, params) : fakes.usage;
      return { choices: [{ message: { content } }], ...(usage ? { usage } : {}), ...(fakes.serviceTier ? { service_tier: fakes.serviceTier } : {}) };
    } } };
  }
}
