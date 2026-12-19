const test = require('node:test');
const assert = require('node:assert/strict');
const { billingDate, mysqlBillingDate } = require('./billingDate.cjs');

test('billing dates never shift calendar day when timestamps or offsets arrive', () => {
  for (const value of ['2026-12-20', '2026-12-20T00:00:00.000Z', '2026-12-20 00:00:00', '2026-12-20T00:00:00+14:00']) {
    assert.equal(billingDate(value), '2026-12-20');
    assert.equal(mysqlBillingDate(value), '2026-12-20 00:00:00');
  }
});
test('invalid automatic billing data cannot erase a known due date', () => {
  for (const value of ['not a date', '2026-02-31', '2026-13-01', 123, {}]) assert.equal(billingDate(value), undefined);
  for (const value of [null, '', '0000-00-00']) assert.equal(billingDate(value), null);
  assert.equal(billingDate('2028-02-29'), '2028-02-29');
});
