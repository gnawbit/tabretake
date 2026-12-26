import { commandError } from "./report.mjs";

const VALID_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VALID_PLACEHOLDER_RE = /\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
const ANY_CURLY_PLACEHOLDER_RE = /\{\{([^{}\r\n]*)\}\}/g;
const STANDALONE_PLACEHOLDER_RE = /^\{\{([^{}\r\n]*)\}\}$/;

function hasUnquotedCurlyPlaceholder(selector) {
  const stripped = String(selector || "").replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  return /\{\{[^{}\r\n]*\}\}/.test(stripped);
}

function hasStandaloneQuotedPlaceholder(selector) {
  for (const m of String(selector || "").matchAll(/"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'/g)) {
    const content = (m[1] ?? m[2] ?? "").trim();
    if (STANDALONE_PLACEHOLDER_RE.test(content)) return true;
  }
  return false;
}

function firstNonDollarPlaceholderMatch(text) {
  const raw = String(text || "");
  ANY_CURLY_PLACEHOLDER_RE.lastIndex = 0;
  let m;
  while ((m = ANY_CURLY_PLACEHOLDER_RE.exec(raw)) !== null) {
    const inner = m[1];
    const isDollarExpr = m.index > 0 && raw[m.index - 1] === "$" && !VALID_VAR_NAME_RE.test(inner);
    if (!isDollarExpr) return m;
  }
  return null;
}

export function suggestVariableName(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "item";
  const prefixed = /^[A-Za-z_]/.test(cleaned) ? cleaned : `var_${cleaned}`;
  return prefixed.slice(0, 24);
}

function extractCapturedRowWithinTemplate(rawWithin) {
  const match = /^(.+?)(?::has\(>\s*[^()]+?:text-is\((?:"(\{\{[^{}\r\n]*\}\})"|'(\{\{[^{}\r\n]*\}\})')\)\)|:text-is\((?:"(\{\{[^{}\r\n]*\}\})"|'(\{\{[^{}\r\n]*\}\})')\))$/.exec(
    String(rawWithin || "").trim(),
  );
  if (!match) return null;
  const baseSelector = match[1].trim();
  if (!baseSelector || baseSelector.includes("{{")) return null;
  const rawToken = match[2] || match[3] || match[4] || match[5] || "";
  return { baseSelector, rawToken };
}

function extractSelectorMatchTextBase(rawSelector) {
  const match = /^(.+?)(?::has\([^()]*:text-is\((?:"\{\{[^{}\r\n]*\}\}"|'\{\{[^{}\r\n]*\}\}')\)\)|:text-is\((?:"\{\{[^{}\r\n]*\}\}"|'\{\{[^{}\r\n]*\}\}')\)|:has-text\((?:"\{\{[^{}\r\n]*\}\}"|'\{\{[^{}\r\n]*\}\}')\))$/.exec(
    String(rawSelector || "").trim(),
  );
  if (!match) return null;
  const baseSelector = match[1].trim();
  if (!baseSelector || baseSelector.includes("{{")) return null;
  return baseSelector;
}

function normalizedTokenFromMatch(inner) {
  const trimmed = String(inner || "").trim();
  const varName = VALID_VAR_NAME_RE.test(trimmed) ? trimmed : suggestVariableName(trimmed);
  return { varName, token: `{{${varName}}}` };
}

export function parseStoryOverrides(args = []) {
  const overrides = new Map();
  for (const [idx, arg] of args.entries()) {
    const separator = arg.indexOf("=");
    const name = separator >= 0 ? arg.slice(0, separator) : arg;
    if (separator < 0 || !VALID_VAR_NAME_RE.test(name)) {
      const suggested = suggestVariableName(name);
      const issue = {
        code: "INVALID_STORY_VARIABLE",
        path: `--var[${idx}]`,
        reason: "invalid_override_syntax",
        message: "Use --var NAME=VALUE with a valid variable name ([A-Za-z_][A-Za-z0-9_]*).",
        hint: `Pass --var "${suggested}=<value>" and declare "${suggested}" in /variables.`,
        fix: {
          action: "rewrite_cli_override",
          flag: "--var",
          suggestedName: suggested,
        },
      };
      throw commandError("INVALID_STORY_VARIABLE", "Use --var NAME=VALUE with a valid variable name.", {
        issues: [issue],
        hint: issue.hint,
      });
    }
    if (overrides.has(name)) {
      const issue = {
        code: "INVALID_STORY_VARIABLE",
        path: `/variables/${name}`,
        reason: "duplicate_override",
        message: `Story variable ${name} was overridden more than once.`,
        hint: `Pass --var "${name}=..." at most once per command.`,
        fix: {
          action: "deduplicate_cli_override",
          variable: name,
        },
      };
      throw commandError("INVALID_STORY_VARIABLE", issue.message, {
        issues: [issue],
        hint: issue.hint,
      });
    }
    overrides.set(name, arg.slice(separator + 1));
  }
  return overrides;
}

export function expandStorySteps(story, overrides = new Map()) {
  const { variables, steps = [] } = story || {};
  const errors = [];
  const warnings = [];
  const referencedVars = new Set();

  for (const name of overrides.keys()) {
    if (!variables || !Object.hasOwn(variables, name)) {
      errors.push({
        path: "/variables",
        reason: "undeclared_variable",
        message: `Story variable ${name} is not declared.`,
        hint: `Declare "${name}" under /variables with a string default, or remove --var "${name}=...".`,
        fix: {
          action: "declare_variable",
          path: `/variables/${name}`,
          value: "<default-value>",
        },
      });
    }
  }

  if (typeof story?.url === "string" && ANY_CURLY_PLACEHOLDER_RE.test(story.url)) {
    ANY_CURLY_PLACEHOLDER_RE.lastIndex = 0;
    errors.push({
      path: "/url",
      reason: "placeholder_in_url",
      message: "Story url does not expand {{...}} variable placeholders.",
      hint: "Use a concrete http:// or https:// URL in /url, or override the target origin with --url.",
      fix: {
        action: "replace",
        path: "/url",
        value: "http://localhost:3000",
      },
    });
  }
  ANY_CURLY_PLACEHOLDER_RE.lastIndex = 0;

  const hasExplicitMatchTextPlaceholder = Array.isArray(steps) && steps.some((s) =>
    (typeof s?.matchText === "string" && /\{\{[^{}\r\n]*\}\}/.test(s.matchText)) ||
    (typeof s?.within?.matchText === "string" && /\{\{[^{}\r\n]*\}\}/.test(s.within.matchText)),
  );
  const hasVariablesContext = Boolean(
    (variables && typeof variables === "object") ||
    overrides.size > 0 ||
    hasExplicitMatchTextPlaceholder,
  );

  const expanded = steps.map((step, index) => {
    if (!step || typeof step !== "object") return step;
    const result = { ...step };

    // 1. Check non-expandable selector, within, frame, role, name, action text, and url fields for misused {{...}} placeholders.
    if (typeof step.within === "string") {
      const withinMatch = firstNonDollarPlaceholderMatch(step.within);
      if (withinMatch) {
        const parsedWithin = extractCapturedRowWithinTemplate(step.within);
        const { varName, token } = normalizedTokenFromMatch(withinMatch[1]);
        const replacement = {
          selector: parsedWithin ? parsedWithin.baseSelector : "<static-row-selector>",
          matchText: token,
        };
        const missingDecl = !variables || !Object.hasOwn(variables, varName);
        if (hasVariablesContext || hasUnquotedCurlyPlaceholder(step.within)) {
          errors.push({
            path: `/steps/${index}/within`,
            reason: "placeholder_in_string_within",
            message: "String within selectors do not expand {{...}} variable placeholders.",
            hint: parsedWithin
              ? `Replace /steps/${index}/within with ${JSON.stringify(replacement)}${missingDecl ? ` and declare "${varName}" in /variables` : ""}.`
              : `Rewrite /steps/${index}/within as {"selector":"<static-row-selector>","matchText":${JSON.stringify(token)}} and keep CSS selectors static.`,
            fix: {
              action: "replace",
              path: `/steps/${index}/within`,
              value: replacement,
              ...(missingDecl ? { declareVariable: { path: `/variables/${varName}`, value: "<default-value>" } } : {}),
            },
          });
        } else if (hasStandaloneQuotedPlaceholder(step.within)) {
          warnings.push({
            code: "POTENTIAL_PLACEHOLDER_IN_STRING_WITHIN",
            path: `/steps/${index}/within`,
            reason: "potential_placeholder_in_string_within",
            message: "String within selector contains literal \"{{...}}\" text without /variables and will match that literal string.",
            hint: parsedWithin
              ? `Keep it unchanged for literal "{{...}}" DOM text, or declare "${varName}" in /variables and replace /steps/${index}/within with ${JSON.stringify(replacement)}.`
              : `Keep it unchanged for literal "{{...}}" DOM text, or declare "${varName}" in /variables and use {"selector":"<static-row-selector>","matchText":${JSON.stringify(token)}}.`,
            fix: {
              action: "replace",
              path: `/steps/${index}/within`,
              value: replacement,
              declareVariable: { path: `/variables/${varName}`, value: "<default-value>" },
            },
          });
        }
      }
    } else if (step.within && typeof step.within === "object" && typeof step.within.selector === "string") {
      const wsMatch = firstNonDollarPlaceholderMatch(step.within.selector);
      if (wsMatch && (hasVariablesContext || hasUnquotedCurlyPlaceholder(step.within.selector))) {
        const { token } = normalizedTokenFromMatch(wsMatch[1]);
        const base = extractSelectorMatchTextBase(step.within.selector) || "<static-row-selector>";
        errors.push({
          path: `/steps/${index}/within/selector`,
          reason: "placeholder_in_selector",
          message: "within.selector must be a static CSS selector and does not expand {{...}} placeholders.",
          hint: `Keep /steps/${index}/within/selector static (for example "${base}") and put ${token} in /steps/${index}/within/matchText.`,
          fix: {
            action: "replace",
            path: `/steps/${index}/within`,
            value: {
              selector: base,
              matchText: typeof step.within.matchText === "string" && step.within.matchText.trim()
                ? step.within.matchText
                : token,
            },
          },
        });
      }
    }

    if (typeof step.selector === "string") {
      const selMatch = firstNonDollarPlaceholderMatch(step.selector);
      if (selMatch && (hasVariablesContext || hasUnquotedCurlyPlaceholder(step.selector))) {
        const { varName, token } = normalizedTokenFromMatch(selMatch[1]);
        const base = extractSelectorMatchTextBase(step.selector);
        const missingDecl = !variables || !Object.hasOwn(variables, varName);
        if (["waitFor", "focus", "drag"].includes(step.action)) {
          const nextFields = { selector: base || "<static-selector>", matchText: token };
          errors.push({
            path: `/steps/${index}/selector`,
            reason: "placeholder_in_selector",
            message: "CSS selectors do not expand {{...}} variable placeholders.",
            hint: `Keep /steps/${index}/selector static and move ${token} to /steps/${index}/matchText${missingDecl ? ` (and declare "${varName}" in /variables)` : ""}.`,
            fix: {
              action: "replace_fields",
              path: `/steps/${index}`,
              value: nextFields,
              ...(missingDecl ? { declareVariable: { path: `/variables/${varName}`, value: "<default-value>" } } : {}),
            },
          });
        } else if (["click", "dblclick", "type", "select", "hover"].includes(step.action)) {
          errors.push({
            path: `/steps/${index}/selector`,
            reason: "placeholder_in_selector",
            message: "CSS selectors do not expand {{...}} variable placeholders.",
            hint: `Keep /steps/${index}/selector static and scope dynamic row text via /steps/${index}/within: {"selector":"<static-row-selector>","matchText":${JSON.stringify(token)}}.`,
            fix: {
              action: "replace_fields",
              path: `/steps/${index}`,
              value: {
                within: { selector: base || "<static-row-selector>", matchText: token },
                selector: "<static-control-selector>",
              },
              ...(missingDecl ? { declareVariable: { path: `/variables/${varName}`, value: "<default-value>" } } : {}),
            },
          });
        } else {
          errors.push({
            path: `/steps/${index}/selector`,
            reason: "placeholder_in_selector",
            message: "CSS selectors do not expand {{...}} variable placeholders.",
            hint: `Replace /steps/${index}/selector with a static CSS selector.`,
            fix: {
              action: "replace",
              path: `/steps/${index}/selector`,
              value: base || "<static-selector>",
            },
          });
        }
      } else if (selMatch && hasStandaloneQuotedPlaceholder(step.selector)) {
        const { varName, token } = normalizedTokenFromMatch(selMatch[1]);
        warnings.push({
          code: "POTENTIAL_PLACEHOLDER_IN_SELECTOR",
          path: `/steps/${index}/selector`,
          reason: "potential_placeholder_in_selector",
          message: "CSS selector contains literal \"{{...}}\" text without /variables and will match that literal string.",
          hint: `Keep it unchanged for literal "{{...}}" DOM text, or declare "${varName}" in /variables and move ${token} to matchText / within.matchText.`,
          fix: {
            action: "declare_variable",
            path: `/variables/${varName}`,
            value: "<default-value>",
          },
        });
      }
    }

    if (step.frame !== undefined) {
      const frames = Array.isArray(step.frame) ? step.frame : [step.frame];
      frames.forEach((frameSel, frameIdx) => {
        if (typeof frameSel !== "string") return;
        if (firstNonDollarPlaceholderMatch(frameSel) && (hasVariablesContext || hasUnquotedCurlyPlaceholder(frameSel))) {
          const framePath = Array.isArray(step.frame)
            ? `/steps/${index}/frame/${frameIdx}`
            : `/steps/${index}/frame`;
          errors.push({
            path: framePath,
            reason: "placeholder_in_frame_selector",
            message: "Frame selectors must be static and do not expand {{...}} variable placeholders.",
            hint: `Use a static iframe selector at ${framePath}.`,
            fix: {
              action: "replace",
              path: framePath,
              value: "<static-iframe-selector>",
            },
          });
        }
      });
    }

    if (typeof step.url === "string") {
      if (firstNonDollarPlaceholderMatch(step.url)) {
        errors.push({
          path: `/steps/${index}/url`,
          reason: "placeholder_in_url",
          message: "Step url does not expand {{...}} variable placeholders.",
          hint: `Use a literal URL or glob pattern at /steps/${index}/url, or wait for visible text via text / matchText.`,
          fix: {
            action: "replace",
            path: `/steps/${index}/url`,
            value: "<literal-url>",
          },
        });
      }
    }

    if (typeof step.role === "string") {
      if (firstNonDollarPlaceholderMatch(step.role)) {
        errors.push({
          path: `/steps/${index}/role`,
          reason: "placeholder_in_role",
          message: "ARIA role must be a static role name and does not expand {{...}} placeholders.",
          hint: `Set /steps/${index}/role to a static role such as "button", "link", "textbox", or "checkbox".`,
          fix: {
            action: "replace",
            path: `/steps/${index}/role`,
            value: "button",
          },
        });
      }
    }

    if (typeof step.name === "string" && hasVariablesContext) {
      const nameMatch = firstNonDollarPlaceholderMatch(step.name);
      if (nameMatch) {
        const { token } = normalizedTokenFromMatch(nameMatch[1]);
        const canUseText = step.action === "focus" || step.action === "waitFor";
        errors.push({
          path: `/steps/${index}/name`,
          reason: "placeholder_in_name",
          message: "Step name does not expand {{...}} variable placeholders.",
          hint: canUseText
            ? `Move the dynamic placeholder from /steps/${index}/name to /steps/${index}/text or /steps/${index}/matchText.`
            : `Keep /steps/${index}/name static for the control and scope the dynamic item via /steps/${index}/within: {"selector":"<static-row-selector>","matchText":${JSON.stringify(token)}}.`,
          fix: canUseText
            ? { action: "replace_fields", path: `/steps/${index}`, value: { text: token } }
            : {
                action: "replace_fields",
                path: `/steps/${index}`,
                value: {
                  within: { selector: "<static-row-selector>", matchText: token },
                  name: "<static-control-name>",
                },
              },
        });
      }
    }

    const expandsTextField = ["type", "select", "waitFor", "focus"].includes(step.action);
    if (!expandsTextField && typeof step.text === "string" && hasVariablesContext) {
      const textMatch = firstNonDollarPlaceholderMatch(step.text);
      if (textMatch) {
        const { token } = normalizedTokenFromMatch(textMatch[1]);
        errors.push({
          path: `/steps/${index}/text`,
          reason: "placeholder_in_text",
          message: `Step text on ${step.action || "this action"} does not expand {{...}} variable placeholders.`,
          hint: `Keep /steps/${index}/text static for the control and scope dynamic row text via /steps/${index}/within: {"selector":"<static-row-selector>","matchText":${JSON.stringify(token)}}.`,
          fix: {
            action: "replace_fields",
            path: `/steps/${index}`,
            value: {
              within: { selector: "<static-row-selector>", matchText: token },
              text: "<static-control-text>",
            },
          },
        });
      }
    }

    // 2. Check and expand expandable text fields.
    const fields = step.action === "type" || step.action === "select"
      ? ["value", "text", "caption"]
      : step.action === "waitFor" || step.action === "focus"
        ? ["text", "matchText", "caption"]
        : ["matchText", "caption"];

    function expand(value, field) {
      if (typeof value !== "string") return value;
      const path = `/steps/${index}/${field}`;
      let hasFieldPlaceholderError = false;
      const isMatchTextField = field === "matchText" || field === "within/matchText";

      ANY_CURLY_PLACEHOLDER_RE.lastIndex = 0;
      let match;
      while ((match = ANY_CURLY_PLACEHOLDER_RE.exec(value)) !== null) {
        const inner = match[1];
        const precededByDollar = match.index > 0 && value[match.index - 1] === "$";
        // Respect literal expressions such as ${{ secrets.TOKEN }} or ${{ env.NODE }}.
        if (precededByDollar && !VALID_VAR_NAME_RE.test(inner)) continue;

        // Without /variables (and without --var or matchText placeholders), preserve legacy & captured literals,
        // emitting a non-blocking advisory warning when a standalone "{{var}}" placeholder looks like an undeclared variable.
        if (!hasVariablesContext && !isMatchTextField) {
          if (STANDALONE_PLACEHOLDER_RE.test(value.trim()) && VALID_VAR_NAME_RE.test(inner)) {
            warnings.push({
              code: "POTENTIAL_UNDECLARED_VARIABLE",
              path,
              reason: "potential_undeclared_variable",
              message: `Literal "${value.trim()}" at ${path} has no /variables block and will be used as literal text.`,
              hint: `Keep it unchanged if typing literal "{{${inner}}}" syntax, or declare "${inner}" in /variables to expand it.`,
              fix: {
                action: "declare_variable",
                path: `/variables/${inner}`,
                value: "<default-value>",
              },
            });
          }
          continue;
        }

        if (!VALID_VAR_NAME_RE.test(inner)) {
          const suggested = suggestVariableName(inner);
          hasFieldPlaceholderError = true;
          errors.push({
            path,
            reason: "invalid_variable_placeholder",
            message: "Invalid variable placeholder syntax; variable names must match [A-Za-z_][A-Za-z0-9_]*.",
            hint: `Use {{${suggested}}} at ${path} and declare "${suggested}" in /variables.`,
            fix: {
              action: "rename_variable",
              path,
              suggestedVariable: suggested,
              suggestedPlaceholder: `{{${suggested}}}`,
              declarePath: `/variables/${suggested}`,
            },
          });
          continue;
        }

        if (!variables || !Object.hasOwn(variables, inner)) {
          hasFieldPlaceholderError = true;
          errors.push({
            path,
            reason: "undeclared_variable",
            message: `Story variable ${inner} is not declared.`,
            hint: `Declare "${inner}" in /variables with a string default (or store a literal "{{...}}" string in /variables if typing template syntax).`,
            fix: {
              action: "declare_variable",
              path: `/variables/${inner}`,
              value: "<default-value>",
            },
          });
        } else {
          referencedVars.add(inner);
        }
      }

      if (hasFieldPlaceholderError || !variables) return value;

      const text = value.replace(VALID_PLACEHOLDER_RE, (token, name) => {
        if (!Object.hasOwn(variables, name)) return token;
        return overrides.get(name) ?? variables[name];
      });
      if (field !== "value" && field !== "caption" && text !== value && !text.trim()) {
        errors.push({
          path,
          reason: "empty_expanded_locator_text",
          message: "Expanded text must contain a non-whitespace character.",
          hint: `Provide a non-empty string value for the variable used at ${path}.`,
          fix: {
            action: "provide_non_empty_variable",
            path,
          },
        });
      }
      return text;
    }

    for (const field of fields) {
      if (step[field] !== undefined) result[field] = expand(step[field], field);
    }
    if (step.within && typeof step.within === "object" && step.within.matchText !== undefined) {
      result.within = { ...step.within, matchText: expand(step.within.matchText, "within/matchText") };
    }
    return result;
  });

  // 3. Non-blocking advisory warnings for string `within` that still hardcodes an active variable's default value.
  // Never hard-reject: constant row associations can be intentional.
  if (variables && typeof variables === "object" && referencedVars.size > 0) {
    for (const [index, step] of steps.entries()) {
      if (!step || typeof step.within !== "string" || step.within.includes("{{")) continue;
      for (const varName of referencedVars) {
        const defVal = variables[varName];
        if (typeof defVal !== "string" || defVal.trim().length < 2) continue;
        const literalJson = JSON.stringify(defVal);
        const needle = `:text-is(${literalJson})`;
        if (!step.within.includes(needle)) continue;
        const suffixHasRe = new RegExp(
          `^(.+?)(?::has\\(>\\s*[^()]+?:text-is\\(${literalJson.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\)\\)|:text-is\\(${literalJson.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\))$`,
        );
        const m = suffixHasRe.exec(step.within.trim());
        const baseSelector = m?.[1]?.trim() || "<static-row-selector>";
        const replacement = { selector: baseSelector, matchText: `{{${varName}}}` };
        warnings.push({
          code: "CONSTANT_WITHIN_MATCHES_VARIABLE_DEFAULT",
          path: `/steps/${index}/within`,
          reason: "constant_within_matches_variable_default",
          message: `String within selector matches the default value of variable "${varName}" and will stay fixed when --var overrides "${varName}".`,
          hint: `Keep it unchanged if this step intentionally targets a constant row, or replace /steps/${index}/within with ${JSON.stringify(replacement)} to follow {{${varName}}}.`,
          fix: {
            action: "replace",
            path: `/steps/${index}/within`,
            value: replacement,
          },
        });
        break;
      }
    }
  }

  return { steps: expanded, errors, warnings };
}
