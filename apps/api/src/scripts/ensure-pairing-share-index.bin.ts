// Unconditional entrypoint for PairingToken.share_short_code unique index rollout.

import process from "node:process";
import { main } from "./ensure-pairing-share-index.js";

main().catch((err: unknown) => {
  console.error("[pairing-share-index] failed:", err);
  process.exit(1);
});
