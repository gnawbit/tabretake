import { commandError } from "./report.mjs";

const placeholder = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g;

export function parseStoryOverrides(args = []) {
  const overrides = new Map();
  for (const arg of args) {
    const separator = arg.indexOf("=");
    const name = arg.slice(0, separator);
    if (separator < 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw commandError("INVALID_STORY_VARIABLE", "Use --var NAME=VALUE with a valid variable name.");
    }
    if (overrides.has(name)) {
      throw commandError("INVALID_STORY_VARIABLE", `Story variable ${name} was overridden more than once.`);
    }
    overrides.set(name, arg.slice(separator + 1));
  }
  return overrides;
}

export function expandStorySteps(story, overrides = new Map()) {
  const { variables, steps } = story;
  const errors = [];
  for (const name of overrides.keys()) {
    if (!variables || !Object.hasOwn(variables, name)) {
      errors.push({ path: "/variables", message: `Story variable ${name} is not declared.` });
    }
  }
  if (!variables) return { steps, errors };

  const expanded = steps.map((step, index) => {
    const fields = step.action === "type" ? ["value", "text"] :
      step.action === "waitFor" || step.action === "focus" ? ["text", "matchText"] : ["matchText"];
    const result = { ...step };
    for (const field of fields) {
      if (step[field] === undefined) continue;
      const path = `/steps/${index}/${field}`;
      result[field] = step[field].replace(placeholder, (token, name) => {
        if (!Object.hasOwn(variables, name)) {
          errors.push({ path, message: `Story variable ${name} is not declared.` });
          return token;
        }
        return overrides.get(name) ?? variables[name];
      });
      if (field !== "value" && result[field] !== step[field] && !result[field].trim()) {
        errors.push({ path, message: "Expanded text must contain a non-whitespace character." });
      }
    }
    return result;
  });
  return { steps: expanded, errors };
}
