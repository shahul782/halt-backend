import { eachDay, weekday } from '../../core/dates.js';
import { unprocessable } from '../../core/app-error.js';

/**
 * Pricing is a chain of small steps. Each step takes the working context and
 * returns it changed, so a new rule (a festival uplift, a long-stay discount)
 * is one new function in the list, not an edit to the others.
 *
 * Prices are per day, tax included, in paise.
 */
const inRange = (day, from, to) => (!from || day >= from) && (!to || day <= to);

/** Step 1: refuse a stay shorter than the owner's minimum. */
function minimumStay(ctx) {
  for (const r of ctx.listingRules) {
    if (r.kind === 'min_stay' && inRange(ctx.startDate, r.starts_on, r.ends_on) && ctx.days.length < r.min_days) {
      throw unprocessable('MIN_STAY_NOT_MET', `Minimum booking for these dates is ${r.min_days} days`, { details: { minDays: r.min_days } });
    }
  }
  return ctx;
}

/** Step 2: start every day at the listing's base rate. */
function baseRate(ctx) {
  ctx.perDay = ctx.days.map(() => ctx.baseRatePaise);
  return ctx;
}

/** Step 3: the owner's weekday and date uplifts, added together per day. */
function ownerRules(ctx) {
  ctx.perDay = ctx.days.map((day, i) => {
    let bps = 0;
    for (const r of ctx.listingRules) {
      if (r.kind === 'weekday_uplift' && r.weekdays?.includes(weekday(day))) bps += r.uplift_bps;
      if (r.kind === 'date_uplift' && inRange(day, r.starts_on, r.ends_on)) bps += r.uplift_bps;
    }
    return Math.round((ctx.perDay[i] * (10_000 + bps)) / 10_000);
  });
  return ctx;
}

/** Step 4: platform-wide uplifts set by ops (festival weeks, long weekends). */
function platformUplift(ctx) {
  ctx.perDay = ctx.days.map((day, i) => {
    let bps = 0;
    for (const r of ctx.platformRules) {
      if (r.kind === 'uplift' && (!r.listing_kind || r.listing_kind === ctx.kind) && inRange(day, r.starts_on, r.ends_on)) bps += r.value_bps;
    }
    return Math.round((ctx.perDay[i] * (10_000 + bps)) / 10_000);
  });
  return ctx;
}

export const PIPELINE = [minimumStay, baseRate, ownerRules, platformUplift];

/** Tax is already inside the price. This returns the part of it that is GST. */
export const inclusiveTax = (paise, gstBps) => Math.round((paise * gstBps) / (10_000 + gstBps));

export const commissionOf = (paise, bps) => Math.round((paise * bps) / 10_000);

/**
 * Prices one line.
 * @param {{kind:string, baseRatePaise:number, startDate:string, endDate:string, qty:number,
 *          listingRules:object[], platformRules:object[], gstBps:number}} input
 */
export function priceLine(input) {
  let ctx = { ...input, days: eachDay(input.startDate, input.endDate), perDay: [], listingRules: input.listingRules ?? [], platformRules: input.platformRules ?? [] };
  for (const step of PIPELINE) ctx = step(ctx);
  const perUnit = ctx.perDay.reduce((a, b) => a + b, 0);
  const total = perUnit * input.qty;
  return {
    days: ctx.days.length,
    qty: input.qty,
    perDay: ctx.days.map((date, i) => ({ date, paise: ctx.perDay[i] })),
    totalPaise: total,
    taxPaise: inclusiveTax(total, input.gstBps),
  };
}

/** Stay + bike + parking in one trip earns the platform bundle saving. */
export function bundleDiscount(kinds, rule) {
  if (!rule) return 0;
  return new Set(kinds).size >= 3 ? (rule.value_paise ?? 0) : 0;
}
