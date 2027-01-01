import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import MDXComponents from '@theme-original/MDXComponents';
import { Review } from '@wb/docs-review/Review';

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** `<Review id="..." hash="..." />` is available in every MDX page without an import; the site name comes from the site title. */
function SiteReview(props: { id: string; hash: string }) {
  const { siteConfig } = useDocusaurusContext();
  return <Review {...props} site={slug(siteConfig.title)} />;
}

export default { ...MDXComponents, Review: SiteReview };
