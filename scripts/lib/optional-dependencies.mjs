import { name, version } from "./metadata.mjs";
import { commandError } from "./report.mjs";

export const optionalInstallHint = `For a global npm install, run npm install --global --include=optional ${name}@${version}. For a local npm install, run npm install --include=optional in the project. Then run tabretake doctor.`;

export async function loadSharp(load = (specifier) => import(specifier)) {
  try {
    return (await load("sharp")).default;
  } catch (cause) {
    throw commandError("IMAGE_DEPENDENCY_MISSING", `Could not load Sharp for ${process.platform}-${process.arch}.`, {
      hint: optionalInstallHint, cause,
    });
  }
}
