export const shipping = price => price > 100 ? 0 : 5;
export const discount = (price, amount) => price - amount;
export const tax = cents => Math.floor(cents / 10);
