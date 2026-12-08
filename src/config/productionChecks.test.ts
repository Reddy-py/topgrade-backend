import test from "node:test";
import assert from "node:assert/strict";
import { validateProductionEnvironment } from "./productionChecks.js";

test("validateProductionEnvironment logs loud warnings when non-prod or SIMULATE_EMAILS=true", () => {
  const origNodeEnv = process.env.NODE_ENV;
  const origSim = process.env.SIMULATE_EMAILS;
  const origWarn = console.warn;
  const warnings: string[] = [];

  try {
    console.warn = (...args: any[]) => {
      warnings.push(args.map(String).join(" "));
    };

    process.env.NODE_ENV = "development";
    process.env.SIMULATE_EMAILS = "true";

    validateProductionEnvironment();

    const joined = warnings.join("\n");
    assert.match(joined, /SIMULATE_EMAILS=true/i);
    assert.match(joined, /non-production mode/i);
  } finally {
    console.warn = origWarn;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    if (origSim === undefined) delete process.env.SIMULATE_EMAILS;
    else process.env.SIMULATE_EMAILS = origSim;
  }
});
