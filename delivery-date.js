function getNextDeliveryDate(referenceDate = new Date()) {
  const daysUntilNextDelivery = referenceDate.getDay() === 6 ? 2 : 1;
  const nextDeliveryDate = new Date(referenceDate);
  nextDeliveryDate.setDate(nextDeliveryDate.getDate() + daysUntilNextDelivery);
  return nextDeliveryDate;
}

module.exports = { getNextDeliveryDate };
