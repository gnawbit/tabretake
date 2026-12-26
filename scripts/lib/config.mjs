import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import Ajv from "ajv";
import { BASELINE_ACTION_KINDS } from "./result-change.mjs";
import { expandStorySteps, suggestVariableName } from "./story-variables.mjs";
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

function formatSchemaError(error) {
  const property = error.params.missingProperty ?? error.params.additionalProperty ?? error.params.propertyName;
  const path = (error.instancePath + (property === undefined ? "" : `/${pointer(property)}`)) || "/";
  if (error.keyword === "propertyNames" && error.instancePath.endsWith("/variables") && error.params.propertyName !== undefined) {
    const suggested = suggestVariableName(error.params.propertyName);
    return {
      code: "INVALID_CONFIG",
      path,
      reason: "invalid_variable_name",
      message: "Variable names must match ^[A-Za-z_][A-Za-z0-9_]*$.",
      hint: `Rename this variable key to "${suggested}" and update any matching {{${suggested}}} references.`,
      fix: {
        action: "rename_variable_key",
        path,
        suggestedName: suggested,
      },
    };
  }
  if (error.instancePath.startsWith("/variables/") && error.keyword === "type") {
    return {
      code: "INVALID_CONFIG",
      path,
      reason: "invalid_variable_default_type",
      message: "Variable default values must be strings.",
      hint: `Change ${path} to a JSON string value (for example "demo").`,
      fix: {
        action: "coerce_to_string",
        path,
      },
    };
  }
  return {
    code: "INVALID_CONFIG",
    path,
    message: error.message,
    hint: "Correct this field using schemas/story.schema.json, then run validate again.",
  };
}

export function inspectConfig(config, { kind } = {}) {
  const detected = config && typeof config === "object" && !Array.isArray(config)
    ? ("marks" in config ? "marks" : "events" in config ? "record" : "story") : "story";
  kind ||= detected;
  const validate = validators[kind];
  if (!validate) throw new Error(`Unknown config kind: ${kind}`);
  const ok = validate(config);
  const errors = [];
  const warnings = [];

  if (!ok) {
    errors.push(...validate.errors.filter((error) => error.keyword !== "if").map(formatSchemaError));
    // Even if schema reported an error on another field, also surface variable placeholder diagnostics on story steps
    // when steps is an array so validate gives complete repair guidance in one pass.
    if (kind === "story" && Array.isArray(config?.steps)) {
      const seenPaths = new Set(errors.map((e) => `${e.path}:${e.message}`));
      const varCheck = expandStorySteps(config);
      for (const issue of varCheck.errors) {
        const key = `${issue.path}:${issue.message}`;
        if (!seenPaths.has(key)) {
          seenPaths.add(key);
          errors.push({
            code: "INVALID_CONFIG",
            hint: "Declare the variable with a string default or correct the step text.",
            ...issue,
          });
        }
      }
    }
  } else {
    const stepIds = new Set();
    function checkId(id, path) {
      if (id === undefined) return;
      if (stepIds.has(id)) {
        errors.push({
          code: "INVALID_CONFIG",
          path,
          reason: "duplicate_step_id",
          message: "Step IDs must be unique.",
          hint: `Choose a distinct id at ${path} while keeping existing step IDs unchanged.`,
          fix: { action: "deduplicate_step_id", path },
        });
      }
      stepIds.add(id);
    }
    const steps = kind === "record" ? config.config?.steps : config.steps;
    steps?.forEach((step, i) => checkId(step.id, `${kind === "record" ? "/config" : ""}/steps/${i}/id`));
    if (kind === "story") config.steps.forEach((step, index) => {
      if (step.action === "upload" && !isUploadPath(step.file)) {
        errors.push({
          code: "INVALID_CONFIG",
          path: "/steps/" + index + "/file",
          message: "Use a relative upload path inside the story directory without dot segments.",
          hint: "Place a disposable demo file inside the story directory and reference its relative path.",
        });
      }
    });
    if (kind === "story" || (kind === "record" && config.config?.steps)) {
      const storyTarget = kind === "record" ? config.config : config;
      const prefix = kind === "record" ? "/config" : "";
      storyTarget.steps.forEach((step, index) => {
        if (step?.action !== "waitFor" || !step.changed) return;
        if (step.after !== undefined) {
          const baselineIdx = storyTarget.steps.findIndex((s, i) => i < index && s?.id === step.after);
          if (baselineIdx < 0) {
            errors.push({
              code: "INVALID_CONFIG",
              path: `${prefix}/steps/${index}/after`,
              reason: "invalid_after_baseline",
              message: `Step ID "${step.after}" must refer to an earlier step before this waitFor.`,
              hint: `Point ${prefix}/steps/${index}/after at an earlier action step's id, or omit "after" to use the preceding browser action.`,
              fix: {
                action: "remove_or_update_after",
                path: `${prefix}/steps/${index}/after`,
              },
            });
          }
        } else {
          const hasPriorAction = storyTarget.steps
            .slice(0, index)
            .some((s) => BASELINE_ACTION_KINDS.has(s?.action));
          if (!hasPriorAction) {
            errors.push({
              code: "INVALID_CONFIG",
              path: `${prefix}/steps/${index}/changed`,
              reason: "missing_preceding_action_for_changed_wait",
              message: "waitFor with changed: true requires an earlier browser action step to establish a pre-action baseline.",
              hint: `Place this waitFor after an action such as click, type, select, press, or goto, or omit "changed" for an initial visibility wait.`,
              fix: {
                action: "replace",
                path: `${prefix}/steps/${index}/changed`,
                value: false,
              },
            });
          }
        }
      });
      const varResult = expandStorySteps(storyTarget);
      errors.push(...varResult.errors.map((error) => ({
        code: "INVALID_CONFIG",
        hint: "Declare the variable with a string default or correct the step text.",
        ...error,
        path: `${prefix}${error.path}`,
      })));
      if (kind === "story" && varResult.warnings.length > 0) {
        warnings.push(...varResult.warnings);
      }
    }
    const duration = config.duration;
    const settings = kind === "record" ? config.config : config;
    const poster = settings?.posterAt;
    if (duration !== undefined && poster !== undefined && poster >= duration) {
      errors.push({
        code: "INVALID_CONFIG",
        path: kind === "record" ? "/config/posterAt" : "/posterAt",
        message: "must be less than duration",
        hint: "Choose a poster time inside the output timeline.",
      });
    }
    if (kind === "record") {
      // IDs in the source story and the emitted timeline belong to separate namespaces.
      stepIds.clear();
      function checkAnchor(point, path) {
        if (point.stepId) checkId(point.stepId, `${path}/stepId`);
        const key = point.tEnd === undefined ? "t" : "tEnd";
        if (duration !== undefined && point[key] / 1000 > duration) {
          errors.push({
            code: "INVALID_CONFIG",
            path: `${path}/${key}`,
            message: "Step time exceeds timeline duration.",
            hint: "Re-record the story or keep checkpoint and event timestamps within record.duration.",
          });
        }
        if (point.sinceT !== undefined && point.sinceT > point.t) {
          errors.push({
            code: "INVALID_CONFIG",
            path: `${path}/sinceT`,
            message: "must be at most t",
            hint: "Ensure pre-action baseline sinceT does not exceed observed checkpoint time t.",
          });
        }
      }
      config.checkpoints?.forEach((point, i) => checkAnchor(point, `/checkpoints/${i}`));
      config.events.forEach((event, index) => {
        checkAnchor(event, `/events/${index}`);
        if (event.tEnd !== undefined && event.tEnd < event.t) errors.push({
          code: "INVALID_CONFIG",
          path: `/events/${index}/tEnd`,
          message: "must be at least t",
          hint: "Use milliseconds for both event timestamps.",
        });
      });
    }
  }
  return {
    ok: errors.length === 0,
    kind,
    errors,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function assertConfig(config, options) {
  const result = inspectConfig(config, options);
  if (!result.ok) {
    const error = new Error(`Invalid config: ${result.errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
    error.code = "INVALID_CONFIG";
    error.issues = result.errors;
    if (result.errors[0]?.hint) error.hint = result.errors[0].hint;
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
