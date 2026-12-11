// Imported first by the entry point, before anything reads NAKHODA_*. Silent: hooks run this CLI on every agent event.
import { adoptLegacyEnv } from "@nakhoda/shared/paths";

adoptLegacyEnv();
