// Loader hooks for the scan-handler tests: third-party packages the scanner imports are replaced by
// offline fakes, so no real AI, upload parser or image library runs (and none needs installing).
// GV_TEST_REAL_JIMP=1 (2026-12-12): keep the real image library, for tests that check real crops end to end.
const FAKES = { openai: "./fake-openai.mjs", formidable: "./fake-formidable.mjs",
  ...(process.env.GV_TEST_REAL_JIMP === "1" ? {} : { jimp: "./fake-jimp.mjs" }) };
export async function resolve(specifier, context, next) {
  if (Object.hasOwn(FAKES, specifier)) return { url: new URL(FAKES[specifier], import.meta.url).href, shortCircuit: true };
  return next(specifier, context);
}
