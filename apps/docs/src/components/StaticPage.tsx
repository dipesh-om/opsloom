import React from 'react';
import Layout from '@theme/Layout';

// Placeholder for a standalone HTML page from docs/. In the built site the real file replaces this route (see
// plugins/static-docs.ts); in `docs:dev` this page is shown instead.
export default function StaticPage(): React.JSX.Element {
  return (
    <Layout title="Standalone page">
      <main className="container margin-vert--lg">
        <p>This is a standalone page from the repository docs. It is served as-is by the built site (npm run docs:build).</p>
      </main>
    </Layout>
  );
}
