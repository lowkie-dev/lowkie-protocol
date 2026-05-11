import * as fs from "fs";

import {
  decryptComplianceAuditRecord,
  type ComplianceAuditRecord,
} from "../lib/complianceAudit";

function main(): void {
  const recordPath = process.argv[2]?.trim();
  const privateKeyPath = process.argv[3]?.trim();

  if (!recordPath || !privateKeyPath) {
    console.error(
      "Usage: ts-node scripts/decrypt-compliance-audit.ts <record-json-path> <private-key-pem-path>",
    );
    process.exit(1);
  }

  const record = JSON.parse(fs.readFileSync(recordPath, "utf8")) as ComplianceAuditRecord;
  const privateKeyPem = fs.readFileSync(privateKeyPath, "utf8");
  const payload = decryptComplianceAuditRecord(record, privateKeyPem);

  console.log(JSON.stringify(payload, null, 2));
}

main();