// WHMCS nextduedate is a calendar date, never a timezone-dependent instant.
function billingDate(value) {
  if (value == null || value === '' || value === '0000-00-00') return null;
  if (typeof value !== 'string') return undefined;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(value.trim());
  if (!match) return undefined;
  const [year, month, day] = match.slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (year < 1000 || date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
  return match[0].slice(0, 10);
}
function mysqlBillingDate(value) {
  const date = billingDate(value);
  return date ? `${date} 00:00:00` : null;
}
module.exports = { billingDate, mysqlBillingDate };
