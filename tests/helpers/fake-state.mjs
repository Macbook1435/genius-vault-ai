// Shared, mutable state for the scan-handler fakes (same module instance as the test file).
export const fakes = { vision: null, visionCalls: [], form: null, openaiClientOptions: null, keepImages: false, usage: null, serviceTier: null };
// One entry per scan() call, for the offline OpenAI / billable-request measurement (GV_OPENAI_MEASURE_FILE).
export const measurements = [];
// Fill a JSON schema with "nothing seen" answers: null where allowed, false, "", [], "unknown" enums.
export function schemaFill(schema) {
  if (!schema) return null;
  const types = [].concat(schema.type || []);
  if (types.includes("null")) return null;
  if (schema.enum) return schema.enum.includes("unknown") ? "unknown" : schema.enum[0];
  if (types.includes("object")) {
    const o = {};
    for (const [k, v] of Object.entries(schema.properties || {})) o[k] = schemaFill(v);
    return o;
  }
  if (types.includes("array")) return Array.from({ length: schema.minItems || 0 }, () => schemaFill(schema.items));
  if (types.includes("boolean")) return false;
  if (types.includes("number") || types.includes("integer")) return 0;
  return "";
}
