// Shared, mutable state for the scan-handler fakes (same module instance as the test file).
export const fakes = { vision: null, visionCalls: [], form: null, openaiClientOptions: null, keepImages: false, usage: null };
// One entry per scan() call, for the offline OpenAI / billable-request measurement (GV_OPENAI_MEASURE_FILE).
export const measurements = [];
