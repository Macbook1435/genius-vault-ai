// Offline stand-in for the OpenAI SDK. Answers come from the test scenario (fakes.vision).
import { fakes } from "./fake-state.mjs";
export default class OpenAI {
  constructor() {
    this.chat = { completions: { create: async (params) => {
      const name = params?.response_format?.json_schema?.name;
      fakes.visionCalls.push({ name, model: params?.model });
      if (!fakes.vision) throw new Error("fake vision not configured");
      const out = await fakes.vision(name, params);
      return { choices: [{ message: { content: out == null ? null : JSON.stringify(out) } }] };
    } } };
  }
}
