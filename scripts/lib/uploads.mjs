import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { stepReference } from "./story-preflight.mjs";
import { commandError } from "./report.mjs";

// Apply the same rules on every OS so a shared story stays portable.
export function isUploadPath(file) {
  return !file.includes(":") && file.split(/[\\/]/).every(part =>
    part.trim() && part !== "." && part !== ".." && !/[. ]$/.test(part));
}

export async function prepareUploads(steps, configPath, allowed = []) {
  const files = new Map();
  for (const [index, step] of steps.entries()) {
    if (step.action !== "upload" || files.has(step.file)) continue;
    const fail = (code, message, hint) => commandError(code, message, {
      step: stepReference(step, index), hint,
    });
    if (!isUploadPath(step.file) || !allowed.includes(step.file)) {
      throw fail("UPLOAD_NOT_ALLOWED", "The story requested an unapproved file.",
        "Review the destination and demo file, then pass --allow-upload with the exact story-relative file name.");
    }
    let file = await realpath(path.dirname(configPath));
    const parts = step.file.split(/[\\/]/);
    for (const [i, part] of parts.entries()) {
      file = path.join(file, part);
      const info = await lstat(file).catch(() => null);
      if (!info) throw fail("UPLOAD_FILE_MISSING", "Cannot access the upload file.",
        "Check that the file exists relative to the story.");
      // Never traverse symlinked directories or hand a folder to a directory picker.
      if (i === parts.length - 1 ? !info.isFile() : !info.isDirectory()) {
        throw fail("UPLOAD_NOT_ALLOWED", "Upload requires a regular file inside the story directory.",
          "Use a demo file without symbolic links or junctions.");
      }
    }
    files.set(step.file, file);
  }
  return files;
}
