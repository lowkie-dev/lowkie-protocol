import { Connection, PublicKey } from "@solana/web3.js";
import {
  getArciumProgram,
  getCompDefAccAddress,
  getCompDefAccOffset,
} from "@arcium-hq/client";
import * as anchor from "@coral-xyz/anchor";
import dotenv from "dotenv";

dotenv.config();

async function main() {
  const programId = new PublicKey(
    process.env.LOWKIE_PROGRAM_ID ?? "8BQ1SwL7udKofSCAGgYXcRX7uMCvt33k6nbSEbXBkYNF",
  );
  const conn = new Connection(
    process.env.ANCHOR_PROVIDER_URL ??
      "https://devnet.helius-rpc.com/?api-key=b169f581-da19-402a-9266-1baf09f9ec51",
    "confirmed",
  );
  const wallet = new anchor.Wallet(anchor.web3.Keypair.generate());
  const provider = new anchor.AnchorProvider(conn, wallet, {});
  const arcium = getArciumProgram(provider);

  for (const [logicalName, circuitName] of [
    ["init_pool_balance", "init_pool_balance_v2"],
    ["deposit_to_pool", "deposit_to_pool_v2"],
    ["withdraw_from_pool", "withdraw_from_pool_v2"],
    ["compact_registry", "compact_registry_v2"],
  ]) {
    const offset = Buffer.from(getCompDefAccOffset(circuitName)).readUInt32LE();
    const addr = getCompDefAccAddress(programId, offset);
    try {
      const acct = await (
        arcium.account as any
      ).computationDefinitionAccount.fetch(addr);
      console.log(`\n${logicalName}:`);
      console.log("  addr:", addr.toBase58());
      console.log("  circuitSource:", JSON.stringify(acct.circuitSource));
    } catch (e) {
      console.log(`\n${logicalName}: ERROR - ${e}`);
    }
  }
}
main().catch(console.error);
