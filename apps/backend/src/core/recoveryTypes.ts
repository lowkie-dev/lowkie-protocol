/** Serialisable snapshot of a single deposited sub-note for recovery. */
export interface RecoverableNote {
  noteSecret: number[];
  withdrawKey: number[];
  noteHash: number[];
  nullifierHash: number[];
  denominationLamports: string;
  amountLamports: string;
  notePda: string;
  depositSig?: string;
  offsetHex: string;
}

/** Recovery record written when deposits succeed but withdrawal has not yet completed. */
export interface RecoveryFile {
  id: string;
  createdAt: string;
  recipient: string;
  sender: string;
  totalLamports: string;
  delayMs: number;
  clusterOffset: number;
  programId: string;
  rpcUrl: string;
  notes: RecoverableNote[];
  transactionNoteGroups?: number[][];
}