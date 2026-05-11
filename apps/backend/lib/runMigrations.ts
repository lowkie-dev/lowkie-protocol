import { ensureStorageSchema, getStorageBackend, withStorageClient } from "./db";

async function main(): Promise<void> {
  if (getStorageBackend() !== "postgres") {
    console.log("Storage backend is not postgres. No migrations required.");
    return;
  }

  await ensureStorageSchema();
  await withStorageClient(async () => undefined);
  console.log("Storage migrations applied successfully.");
}

void main().catch((error) => {
  console.error("Failed to run storage migrations:", error);
  process.exit(1);
});