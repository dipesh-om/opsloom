// What the page audit says when a page does not load, and which answers it may retry once.
// A 5xx or a 429 is the box or the dev compile (a cold `next dev` route, a rate limit) and may pass a moment later; a 4xx is a real answer
// (a permission, a missing page) and is never retried: that must fail the audit as it is.

/** A status worth one more try: any 5xx, or 429 Too Many Requests. */
const retryable = (status) => status >= 500 || status === 429;

/** The assertion message: the url, the status and the first 200 characters of the body, so a flaky failure names its cause. */
const failMessage = (url, status, body) => `${url} answered ${status}: ${String(body ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)}`;

module.exports = { retryable, failMessage };
