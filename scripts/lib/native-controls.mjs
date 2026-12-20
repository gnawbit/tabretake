// Native HTML <input> types whose browser picker UI cannot be driven reliably
// with character-by-character typing during story replay.
export const UNSUPPORTED_NATIVE_INPUT_TYPES = new Set([
  "color",
  "date",
  "time",
  "datetime-local",
  "month",
  "week",
]);

export function normalizeInputType(type) {
  return String(type || "").trim().toLowerCase();
}

export function isUnsupportedNativeInputType(type) {
  return UNSUPPORTED_NATIVE_INPUT_TYPES.has(normalizeInputType(type));
}

export function isUnsupportedNativeInput(el) {
  return String(el?.tag || "").toLowerCase() === "input" && isUnsupportedNativeInputType(el?.type);
}
