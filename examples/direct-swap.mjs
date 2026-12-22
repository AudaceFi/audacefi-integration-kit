// One devnet league swap per command. The guide is docs/FIRST-SWAP.md, the logic is in direct-swap-command.mjs.
import { main } from "./direct-swap-command.mjs";

// Until the command has an answer, stopping here means "unknown", never "confirmed".
process.exitCode = 20;
process.exitCode = (await main(process.argv.slice(2))) ?? 20;
