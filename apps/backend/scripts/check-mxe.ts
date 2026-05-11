import { Connection, PublicKey } from "@solana/web3.js";
import {
  getArciumProgram,
  getMXEAccAddress,
  getClusterAccAddress,
  getMempoolAccAddress,
} from "@arcium-hq/client";
import * as anchor from "@coral-xyz/anchor";
import dotenv from "dotenv";

dotenv.config();

async function main() {
  const programId = new PublicKey(
    process.env.LOWKIE_PROGRAM_ID ??
      "8BQ1SwL7udKofSCAGgYXcRX7uMCvt33k6nbSEbXBkYNF",
  );
  const clusterOffset = Number.parseInt(
    process.env.ARCIUM_CLUSTER_OFFSET ?? "456",
    10,
  );
  const conn = new Connection(
    process.env.ANCHOR_PROVIDER_URL ??
      "https://devnet.helius-rpc.com/?api-key=b169f581-da19-402a-9266-1baf09f9ec51",
    "confirmed",
  );
  const wallet = new anchor.Wallet(anchor.web3.Keypair.generate());
  const provider = new anchor.AnchorProvider(conn, wallet, {});
  const arcium = getArciumProgram(provider);

  const mxeAddr = getMXEAccAddress(programId);
  const clusterAddr = getClusterAccAddress(clusterOffset);
  const mempoolAddr = getMempoolAccAddress(clusterOffset);

  console.log("MXE account:     ", mxeAddr.toBase58());
  console.log("Cluster account: ", clusterAddr.toBase58());
  console.log("Mempool account: ", mempoolAddr.toBase58());

  const mxeInfo = await conn.getAccountInfo(mxeAddr);
  console.log("\nMXE account exists:", !!mxeInfo, "owner:", mxeInfo?.owner?.toBase58());

  const clusterInfo = await conn.getAccountInfo(clusterAddr);
  console.log("Cluster account exists:", !!clusterInfo);

  const mempoolInfo = await conn.getAccountInfo(mempoolAddr);
  console.log("Mempool account exists:", !!mempoolInfo);

  // Fetch MXE data
  try {
    const mxe = await (arcium.account as any).mxeAccount.fetch(mxeAddr);
    console.log("\nMXE data:");
    console.log("  cluster:", mxe.cluster?.toBase58?.() ?? mxe.cluster);
    console.log("  status:", JSON.stringify(mxe.status));
    console.log("  utilityPubkeys:", JSON.stringify(mxe.utilityPubkeys));
    // Compare cluster in MXE vs expected cluster for offset 456
    const expectedCluster = getClusterAccAddress(clusterOffset);
    console.log("  expected cluster:", expectedCluster.toBase58());
    console.log("  cluster match:", mxe.cluster?.toBase58?.() === expectedCluster.toBase58());
  } catch (e) {
    console.log("Failed to fetch MXE:", e);
  }
}
main().catch(console.error);
