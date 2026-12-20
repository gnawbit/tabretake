#!/usr/bin/env node
import { main } from "../scripts/cli.mjs";
import { commandOptions } from "../scripts/lib/options.mjs";
import { errorReport } from "../scripts/lib/report.mjs";

main(process.argv.slice(2)).catch((err) => {
  const [command, ...args] = process.argv.slice(2);
  if (commandOptions[command]?.json && args.includes("--json")) {
    console.log(JSON.stringify(errorReport(command, err)));
  } else if (err?.code || err?.hint) {
    const message = err.message || String(err);
    console.error(`Error: ${message}`);
    if (Array.isArray(err.issues) && err.issues.length > 0) {
      for (const issue of err.issues) {
        const detail = [issue?.path, issue?.message].filter(Boolean).join(" ");
        if (detail && !message.includes(detail)) console.error(`  ${detail}`);
      }
    }
    if (err.hint) console.error(`Hint: ${err.hint}`);
  } else {
    console.error(err?.stack || err?.message || String(err));
  }
  if (err?.feedback) console.error(err.feedback);
  process.exitCode = 1;
});
