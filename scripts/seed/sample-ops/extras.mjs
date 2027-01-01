// What the package format cannot express and the T1/T2 builders add through the API (cleanup-2 plan, Task 8): the payment connector the
// invoices' payment links go through. Sandbox mode with fictional keys: nothing leaves the machine. Idempotent: looked up by name first.
//
// Default taken (logged in the PR): only the connector is installed. A table binding needs status, amount-paid and paid-at columns that
// the package's `invoices` table does not declare, and adding them here would make the workspace differ from the package.

export const PAYMENT_CONNECTOR_NAME = 'Sample Ops sandbox payments';

/** @param {{get: Function, post: Function}} api owner client @param {{ws: string}} o */
export async function applyExtras(api, { ws }) {
  const have = await api.get(`/v1/workspaces/${ws}/payments/connectors`);
  if (have.some((c) => c.name === PAYMENT_CONNECTOR_NAME)) return;
  await api.post(`/v1/workspaces/${ws}/payments/connectors`, {
    provider: 'razorpay',
    environment: 'sandbox',
    name: PAYMENT_CONNECTOR_NAME,
    keyId: 'rzp_test_sampleops0001',
    secret: 'sample-ops-sandbox-secret-0001',
  });
}
