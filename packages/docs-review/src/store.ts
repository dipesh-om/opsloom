import type { ReviewExport, ReviewRecord, Verdict } from './types.ts';

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

type Saved = { reviewer: string | null; reviews: Record<string, ReviewRecord> };

/** A reviewer's reviews for one site. Storage is `localStorage` only, and every access is in try/catch: when it is blocked
 *  (a private window) the reviews live in memory for the session and `persistent` turns false so the page can say so. */
export function createStore(site: string, opts: { storage?: () => KeyValueStorage; now?: () => Date } = {}) {
  const key = `wb-docs-review:${site}`;
  const now = opts.now ?? (() => new Date());
  const state: Saved = { reviewer: null, reviews: {} };
  let persistent = true;

  const storage = (): KeyValueStorage | null => {
    try {
      return (opts.storage ?? (() => globalThis.localStorage))();
    } catch {
      return null;
    }
  };

  try {
    const raw = storage()?.getItem(key);
    if (raw === undefined) persistent = false;
    else if (raw) {
      const saved = JSON.parse(raw) as Partial<Saved>;
      if (typeof saved.reviewer === 'string') state.reviewer = saved.reviewer;
      if (saved.reviews && typeof saved.reviews === 'object') state.reviews = saved.reviews;
    }
  } catch {
    persistent = false;
  }

  const save = (): void => {
    try {
      const s = storage();
      if (!s) throw new Error('no storage');
      s.setItem(key, JSON.stringify(state));
    } catch {
      persistent = false;
    }
  };

  return {
    get persistent(): boolean {
      return persistent;
    },
    reviewer: (): string | null => state.reviewer,
    /** Asks for the name only when there is none yet; an empty answer leaves the reviewer unset. */
    ensureReviewer(ask: () => string | null | undefined): string | null {
      if (state.reviewer) return state.reviewer;
      const name = (ask() ?? '').trim();
      if (!name) return null;
      state.reviewer = name;
      save();
      return name;
    },
    submit(id: string, hash: string, verdict: Verdict, text: string): ReviewRecord {
      if (!state.reviewer) throw new Error('a reviewer name is needed before a review');
      const record: ReviewRecord = { id, hash, verdict, text, reviewer: state.reviewer, at: now().toISOString() };
      state.reviews[id] = record;
      save();
      return record;
    },
    get: (id: string): ReviewRecord | undefined => state.reviews[id],
    all: (): ReviewRecord[] => Object.values(state.reviews),
    exportReviews(): ReviewExport {
      return { site, reviewer: state.reviewer ?? '', exportedAt: now().toISOString(), reviews: Object.values(state.reviews).sort((a, b) => (a.id < b.id ? -1 : 1)) };
    },
  };
}

export type ReviewStore = ReturnType<typeof createStore>;

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'reviewer';

/** `<site>-reviews-<name>-<time>.json`, safe on every file system. */
export function exportFileName(e: Pick<ReviewExport, 'site' | 'reviewer' | 'exportedAt'>): string {
  return `${slug(e.site)}-reviews-${slug(e.reviewer)}-${e.exportedAt.replace(/[-:]/g, '').replace(/\.\d+/, '')}.json`;
}
