// Offline stand-in for formidable: hands the handler the fields/files the test put on fakes.form.
import { fakes } from "./fake-state.mjs";
export default function formidable() {
  return { parse(_req, cb) { const f = fakes.form || { fields: {}, files: {} }; cb(null, f.fields, f.files); } };
}
