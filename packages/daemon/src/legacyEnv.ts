// Imported first by the entry point: modules read NAKHODA_* at load, so the 0.2 names must be adopted before them.
import { adoptLegacyEnv } from "@nakhoda/shared/paths";
import { logEvent } from "./log.js";

const { adopted, shadowed } = adoptLegacyEnv();
if (adopted.length > 0) {
  logEvent("warn", "daemon", "legacy_env_adopted", {
    vars: adopted,
    hint: "JIDOKA_* variables are deprecated; rename them to NAKHODA_*",
  });
}
if (shadowed.length > 0) {
  logEvent("warn", "daemon", "legacy_env_ignored", { vars: shadowed, reason: "the NAKHODA_* name is also set and wins" });
}
