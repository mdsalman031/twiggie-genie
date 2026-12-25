import type { CartLine, PriceBreakdown } from "./types.js";

export const DELIVERY_FEE_RUPEES = 30;
export const FREE_DELIVERY_THRESHOLD_RUPEES = 500;
export const MAX_QUANTITY_PER_LINE = 20;
export const MAX_DISTINCT_LINES = 30;
export const TAX_RATE = 0.05;

export function calculatePrice(lines: readonly CartLine[]): PriceBreakdown {
  if (!Array.isArray(lines)) {
    throw new TypeError("lines must be an array.");
  }
  if (lines.length > MAX_DISTINCT_LINES) {
    throw new RangeError(`A cart may contain at most ${MAX_DISTINCT_LINES} distinct dishes.`);
  }

  let subtotal = 0;
  for (const line of lines) {
    if (!line || typeof line !== "object") {
      throw new TypeError("Each cart line must reference a dish.");
    }
    const { dish, quantity } = line;
    if (!dish || typeof dish !== "object") {
      throw new TypeError("Each cart line must reference a dish.");
    }
    if (
      !Number.isInteger(quantity) ||
      quantity < 1 ||
      quantity > MAX_QUANTITY_PER_LINE
    ) {
      throw new RangeError(
        `Each cart quantity must be an integer from 1 to ${MAX_QUANTITY_PER_LINE}.`,
      );
    }
    if (!Number.isSafeInteger(dish.price) || dish.price < 0) {
      const dishId = typeof dish.id === "string" ? dish.id : "unknown";
      throw new RangeError(`Dish ${dishId} has an invalid current price.`);
    }
    const lineSubtotal = dish.price * quantity;
    if (!Number.isSafeInteger(lineSubtotal)) {
      throw new RangeError("Cart line subtotal exceeds the supported range.");
    }
    subtotal += lineSubtotal;
    if (!Number.isSafeInteger(subtotal)) {
      throw new RangeError("Cart subtotal exceeds the supported range.");
    }
  }

  const deliveryFee =
    subtotal >= FREE_DELIVERY_THRESHOLD_RUPEES ? 0 : DELIVERY_FEE_RUPEES;
  const tax = Math.round(subtotal * TAX_RATE);
  const total = subtotal + deliveryFee + tax;
  if (!Number.isSafeInteger(total)) {
    throw new RangeError("Cart total exceeds the supported range.");
  }
  return { subtotal, deliveryFee, tax, total };
}

export function maxSubtotalForTotalBudget(maxTotal: number): number {
  if (!Number.isFinite(maxTotal) || maxTotal < 0) {
    throw new RangeError("maxTotal must be a finite non-negative number.");
  }
  const ceiling = Math.floor(maxTotal);
  const feeFreeCandidate = Math.floor(ceiling / (1 + TAX_RATE));
  if (feeFreeCandidate >= FREE_DELIVERY_THRESHOLD_RUPEES) {
    for (let subtotal = feeFreeCandidate + 1; subtotal >= FREE_DELIVERY_THRESHOLD_RUPEES; subtotal -= 1) {
      if (subtotal + Math.round(subtotal * TAX_RATE) <= ceiling) return subtotal;
    }
  }
  const withDeliveryMax = Math.min(FREE_DELIVERY_THRESHOLD_RUPEES - 1, ceiling - DELIVERY_FEE_RUPEES);
  for (let subtotal = withDeliveryMax; subtotal >= 0; subtotal -= 1) {
    if (subtotal + DELIVERY_FEE_RUPEES + Math.round(subtotal * TAX_RATE) <= ceiling) {
      return subtotal;
    }
  }
  return -1;
}
