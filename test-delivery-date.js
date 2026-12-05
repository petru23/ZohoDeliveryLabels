const assert = require('node:assert/strict');
const test = require('node:test');
const { getNextDeliveryDate } = require('./delivery-date');

function dateString(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

test('Saturday selects Monday as the next delivery date', () => {
  const saturday = new Date(2026, 11, 5);
  assert.equal(dateString(getNextDeliveryDate(saturday)), '2026-12-07');
});

test('weekdays continue selecting the following day', () => {
  const friday = new Date(2026, 11, 4);
  assert.equal(dateString(getNextDeliveryDate(friday)), '2026-12-05');
});

test('Sunday continues selecting Monday', () => {
  const sunday = new Date(2026, 11, 6);
  assert.equal(dateString(getNextDeliveryDate(sunday)), '2026-12-07');
});
