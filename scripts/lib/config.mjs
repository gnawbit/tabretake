import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import Ajv from "ajv";
import { expandStorySteps } from "./story-variables.mjs";
import { isUploadPath } from "./uploads.mjs";

const configSchema = JSON.parse(readFileSync(new URL("../../schemas/story.schema.json", import.meta.url), "utf8"));
const ajv = new Ajv({ allErrors: true, strictRequired: false });
ajv.addFormat("uri", (value) => {
  try { new URL(value); return true; } catch { return false; }
});
ajv.addSchema(configSchema);
const validators = Object.fromEntries(["story", "marks", "record"].map((kind) => [
  kind, ajv.getSchema(`${configSchema.$id}#/definitions/${kind}`),
]));
const pointer = (part) => String(part).replace(/~/g, "~0").replace(/\//g, "~1");

export function inspectConfig(config, { kind } = {}) {
  const detected = config && typeof config === "object" && !Array.isArray(config)
    ? ("marks" in config ? "marks" : "events" in config ? "record" : "story") : "story";
  kind ||= detected;
  const validate = validators[kind];
  if (!validate) throw new Error(`Unknown config kind: ${kind}`);
  const ok = validate(config);
  const errors = ok ? [] : validate.errors.filter((error) => error.keyword !== "if").map((error) => {
    const property = error.params.missingProperty ?? error.params.additionalProperty;
    return {
      code: "INVALID_CONFIG",
      path: (error.instancePath + (property === undefined ? "" : `/${pointer(property)}`)) || "/",
      message: error.message,
      hint: "Correct this field using schemas/story.schema.json, then run validate again.",
    };
  });
  if (ok) {
    const stepIds = new Set();
    function checkId(id, path) {
      if (id === undefined) return;
      if (stepIds.has(id)) errors.push({ code: "INVALID_CONFIG", path, message: "Step IDs must be unique." });
      stepIds.add(id);
    }
    const steps = kind === "record" ? config.config?.steps : config.steps;
    steps?.forEach((step, i) => checkId(step.id, `${kind === "record" ? "/config" : ""}/steps/${i}/id`));
    if (kind === "story") config.steps.forEach((step, index) => {
      if (step.action === "upload" && !isUploadPath(step.file)) {
        errors.push({ code: "INVALID_CONFIG", path: "/steps/" + index + "/file",
          message: "Use a relative upload path inside the story directory without dot segments." });
      }
    });
    if (kind === "story") {
      errors.push(...expandStorySteps(config).errors.map((error) => ({
        code: "INVALID_CONFIG", ...error, hint: "Declare the variable with a string default or correct the step text.",
      })));
    }
    const duration = config.duration;
    const settings = kind === "record" ? config.config : config;
    const poster = settings?.posterAt;
    if (duration !== undefined && poster !== undefined && poster >= duration) {
      errors.push({ code: "INVALID_CONFIG", path: kind === "record" ? "/config/posterAt" : "/posterAt",
        message: "must be less than duration", hint: "Choose a poster time inside the output timeline." });
    }
    if (kind === "record") {
      // IDs in the source story and the emitted timeline belong to separate namespaces.
      stepIds.clear();
      function checkAnchor(point, path) {
        if (!point.stepId) return;
        checkId(point.stepId, `${path}/stepId`);
        const key = point.tEnd === undefined ? "t" : "tEnd";
        if (duration !== undefined && point[key] / 1000 > duration) {
          errors.push({ code: "INVALID_CONFIG", path: `${path}/${key}`, message: "Step time exceeds timeline duration." });
        }
      }
      config.checkpoints?.forEach((point, i) => checkAnchor(point, `/checkpoints/${i}`));
      config.events.forEach((event, index) => {
        checkAnchor(event, `/events/${index}`);
        if (event.tEnd !== undefined && event.tEnd < event.t) errors.push({
          code: "INVALID_CONFIG", path: `/events/${index}/tEnd`, message: "must be at least t",
          hint: "Use milliseconds for both event timestamps.",
        });
      });
    }
  }
  return { ok: errors.length === 0, kind, errors };
}

export function assertConfig(config, options) {
  const result = inspectConfig(config, options);
  if (!result.ok) {
    const error = new Error(`Invalid config: ${result.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
    error.code = "INVALID_CONFIG";
    error.issues = result.errors;
    throw error;
  }
  return config;
}

export async function readConfig(file) {
  let source;
  try { source = await readFile(file, "utf8"); } catch {
    const error = new Error("Could not read config file; check --config and file permissions.");
    error.code = "CONFIG_READ_FAILED";
    throw error;
  }
  try { return JSON.parse(source); } catch {
    // Do not echo source snippets, which may include typed values or credentials.
    const error = new Error("Config is not valid JSON; check quotes, commas and brackets.");
    error.code = "INVALID_JSON";
    throw error;
  }
}
