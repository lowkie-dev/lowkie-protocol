import { readFileSync } from "fs";
import { basename, resolve } from "path";
import { resolveCompDefCircuitName } from "../src/core/arciumAccounts";

type UploadResult = {
  name: string;
  cid: string;
  ipfsUrl: string;
  gatewayUrl: string;
};

function resolvePinataHeaders(): Record<string, string> {
  const jwt = process.env.PINATA_JWT?.trim();
  if (jwt) {
    return {
      Authorization: `Bearer ${jwt}`,
    };
  }

  const apiKey = process.env.PINATA_API_KEY?.trim();
  const apiSecret = process.env.PINATA_API_SECRET?.trim();
  if (apiKey && apiSecret) {
    return {
      pinata_api_key: apiKey,
      pinata_secret_api_key: apiSecret,
    };
  }

  throw new Error(
    "Missing Pinata credentials. Set PINATA_JWT, or set both PINATA_API_KEY and PINATA_API_SECRET.",
  );
}

async function uploadToPinata() {
  const repoRoot = resolve(__dirname, "../../..");
  const files = [
    "init_pool_balance",
    "deposit_to_pool",
    "withdraw_from_pool",
    "compact_registry",
  ].map((name) =>
    resolve(repoRoot, `build/${resolveCompDefCircuitName(name)}.arcis`),
  );

  const headers = resolvePinataHeaders();

  console.log("Uploading circuits to Pinata...\\n");

  const results: UploadResult[] = [];

  for (const file of files) {
    const name = basename(file);
    const data = readFileSync(file);

    console.log(`Uploading ${name} (${(data.length / 1024).toFixed(1)}KB)...`);

    const formData = new FormData();
    formData.append("file", new Blob([data]), name);
    formData.append(
      "pinataMetadata",
      JSON.stringify({
        name,
        keyvalues: {
          app: "lowkie",
          type: "arcis-circuit",
        },
      }),
    );

    const response = await fetch("https://api.pinata.cloud/pinning/pinFileToIPFS", {
      method: "POST",
      headers,
      body: formData,
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Failed uploading ${name}: HTTP ${response.status} ${errorBody}`);
    }

    const result = (await response.json()) as { IpfsHash?: string };
    const cid = result.IpfsHash?.trim();

    if (!cid) {
      throw new Error(`Pinata response missing IpfsHash for ${name}`);
    }

    const ipfsUrl = `ipfs://${cid}`;
    const gatewayUrl = `https://gateway.pinata.cloud/ipfs/${cid}`;

    results.push({ name, cid, ipfsUrl, gatewayUrl });
    console.log(`  CID: ${cid}`);
    console.log(`  IPFS: ${ipfsUrl}`);
    console.log(`  Gateway: ${gatewayUrl}\\n`);
  }

  console.log("Add these to your env files (bitswap-friendly):\\n");
  console.log("LOWKIE_OFFCHAIN_INIT_POOL_BALANCE_URL=" + results[0].ipfsUrl);
  console.log("LOWKIE_OFFCHAIN_DEPOSIT_TO_POOL_URL=" + results[1].ipfsUrl);
  console.log("LOWKIE_OFFCHAIN_WITHDRAW_FROM_POOL_URL=" + results[2].ipfsUrl);
  console.log("LOWKIE_OFFCHAIN_COMPACT_REGISTRY_URL=" + results[3].ipfsUrl);
}

uploadToPinata().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
