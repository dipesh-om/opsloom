import { useEffect, useState, type ReactElement } from 'react';
import { createStore, exportFileName, type ReviewStore } from './store.ts';
import { VERDICTS, type ReviewRecord, type Verdict } from './types.ts';

const LABEL: Record<Verdict, string> = { approve: 'Approve', change: 'Needs change', comment: 'Comment' };
const stores = new Map<string, ReviewStore>();

/** One store per site, created in the browser only (never while the page is rendered to HTML). */
function storeFor(site: string): ReviewStore {
  let s = stores.get(site);
  if (!s) stores.set(site, (s = createStore(site)));
  return s;
}

/** Saves every review of this site in the reader's browser as a JSON file the maintainers import with `wb docs import-reviews`. */
function download(store: ReviewStore): void {
  const out = store.exportReviews();
  const url = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2) + '\n'], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = exportFileName(out);
  a.click();
  URL.revokeObjectURL(url);
}

const box = { border: '1px solid var(--ifm-color-emphasis-300)', borderRadius: 6, padding: '0.5rem 0.75rem', margin: '1rem 0', fontSize: '0.875rem' } as const;

export function Review({ id, hash, site = 'docs' }: { id: string; hash: string; site?: string }): ReactElement {
  const [store, setStore] = useState<ReviewStore | null>(null);
  const [saved, setSaved] = useState<ReviewRecord | undefined>();
  const [verdict, setVerdict] = useState<Verdict>('comment');
  const [text, setText] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const s = storeFor(site);
    setStore(s);
    setSaved(s.get(id));
  }, [site, id]);

  if (!store) return <div style={box} data-review-id={id} />;

  const save = (): void => {
    const name = store.ensureReviewer(() => window.prompt('Your name, saved with your reviews on this device:'));
    if (!name) return setError('A name is needed to save a review.');
    setError('');
    setSaved(store.submit(id, hash, verdict, text.trim()));
    setText('');
  };

  return (
    <div style={box} data-review-id={id}>
      <strong>Review</strong>{' '}
      {VERDICTS.map((v) => (
        <label key={v} style={{ marginRight: '0.75rem' }}>
          <input type="radio" name={`review-${id}`} checked={verdict === v} onChange={() => setVerdict(v)} /> {LABEL[v]}
        </label>
      ))}
      <div>
        <textarea aria-label="Review note" rows={2} style={{ width: '100%', margin: '0.5rem 0' }} value={text} onChange={(e) => setText(e.target.value)} />
      </div>
      <button type="button" className="button button--sm button--primary" onClick={save}>Save review</button>{' '}
      <button type="button" className="button button--sm button--secondary" onClick={() => download(store)}>Export my reviews</button>
      {error && <div role="alert">{error}</div>}
      {saved && (
        <div>
          Your review: {LABEL[saved.verdict]}{saved.text ? ` — ${saved.text}` : ''}
          {saved.hash !== hash && <em> (this item changed since you reviewed it)</em>}
        </div>
      )}
      {!store.persistent && <div>Reviews are kept for this session only: this browser blocks local storage. Export before you leave.</div>}
    </div>
  );
}
