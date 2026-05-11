import { generateKeyPairSync } from "crypto";

function main(): void {
  const label = process.argv[2]?.trim() || "compliance_view_key";
  const keyId =
    process.argv[3]?.trim() || `${label}_${Date.now().toString(36)}`;
  const keyPair = generateKeyPairSync("x25519");

  const publicKeyPem = keyPair.publicKey
    .export({ type: "spki", format: "pem" })
    .toString();
  const privateKeyPem = keyPair.privateKey
    .export({ type: "pkcs8", format: "pem" })
    .toString();

  console.log(JSON.stringify({
    label,
    keyId,
    publicKeyPem,
    privateKeyPem,
    institutionPayload: {
      complianceConfig: {
        requireEncryptedAudit: true,
        viewKeys: [
          {
            keyId,
            algorithm: "x25519",
            publicKeyPem,
            status: "ACTIVE",
            description: `${label} compliance view key`,
          },
        ],
      },
    },
  }, null, 2));
}

main();