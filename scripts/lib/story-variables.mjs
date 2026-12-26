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
  if (!variables && !steps.some(step => step.within?.matchText)) return { steps, errors };

  const expanded = steps.map((step, index) => {
    const fields = step.action === "type" ? ["value", "text", "caption"] :
      step.action === "waitFor" || step.action === "focus" ? ["text", "matchText", "caption"] : ["matchText", "caption"];
    const result = { ...step };
    function expand(value, field) {
      const path = `/steps/${index}/${field}`;
      const text = value.replace(placeholder, (token, name) => {
        if (!variables || !Object.hasOwn(variables, name)) {
          errors.push({ path, message: `Story variable ${name} is not declared.` });
          return token;
        }
        return overrides.get(name) ?? variables[name];
      });
      if (field !== "value" && field !== "caption" && text !== value && !text.trim()) {
        errors.push({ path, message: "Expanded text must contain a non-whitespace character." });
      }
      return text;
    }
    if (variables) {
      for (const field of fields) {
        if (step[field] !== undefined) result[field] = expand(step[field], field);
      }
    }
    if (step.within?.matchText) {
      result.within = { ...step.within, matchText: expand(step.within.matchText, "within/matchText") };
    }
    return result;
  });
  return { steps: expanded, errors };
}
