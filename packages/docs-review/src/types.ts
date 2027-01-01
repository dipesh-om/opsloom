export type Verdict = 'approve' | 'change' | 'comment';

export type ReviewRecord = { id: string; hash: string; verdict: Verdict; text: string; reviewer: string; at: string };

export type ReviewExport = { site: string; reviewer: string; exportedAt: string; reviews: ReviewRecord[] };

export const VERDICTS: readonly Verdict[] = ['approve', 'change', 'comment'];
