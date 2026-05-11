import {
  deleteRecoveryRecord,
  listRecoveryRecordIds,
  loadRecoveryRecord,
  recoveryStorePath,
  writeRecoveryRecord,
} from "../../lib/recoveryStoreBackend";
import type { RecoverableNote, RecoveryFile } from "./recoveryTypes";

export type { RecoverableNote, RecoveryFile };

export function recoveryFilePath(id: string): string {
  return recoveryStorePath(id);
}

export async function writeRecoveryFile(data: RecoveryFile): Promise<void> {
  await writeRecoveryRecord(data);
}

export async function deleteRecoveryFile(id: string): Promise<void> {
  await deleteRecoveryRecord(id);
}

export async function loadRecoveryFile(id: string): Promise<RecoveryFile | null> {
  return await loadRecoveryRecord(id);
}

export async function listRecoveryFiles(): Promise<string[]> {
  return await listRecoveryRecordIds();
}