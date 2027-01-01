import { test } from '@wb/test-kit/fixtures';

// Fictional data from ../fixtures. One work order, four people: the dispatcher assigns it, the technician does it,
// the supervisor may not invoice it, finance does.
test.describe('[testing] sample-ops work order journey @core', () => {
  test('assign, start, complete, then invoice', async ({ asRole, openRecord, fireTransition, expectState, expectMasked, expectDenied }) => {
    await asRole('dispatcher');
    await openRecord('work_orders', 'WO-0001');
    await fireTransition('assign');
    await expectState('assigned');

    await asRole('technician');
    await openRecord('work_orders', 'WO-0001');
    await fireTransition('start');
    await expectState('in_progress');
    await fireTransition('complete', { form: { labour_hours: 3 } });
    await expectState('done');
    await expectMasked('customer_phone');

    // Only finance invoices. (`invoice` also has a four-eyes rule against whoever completed, but the one role that may
    // complete cannot invoice, so the role check refuses first and the four-eyes branch is not reachable with this package.)
    await asRole('supervisor');
    await openRecord('work_orders', 'WO-0001');
    await expectDenied({ transition: 'invoice' });

    await asRole('finance');
    await openRecord('work_orders', 'WO-0001');
    await fireTransition('invoice');
    await expectState('invoiced');
  });
});
