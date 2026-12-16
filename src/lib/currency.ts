import type { Currency, Platform } from '../types';

/**
 * Fixed ILS rates used to add up donations made in different currencies.
 * MUST match the rates in the Monday "... in ILS" formula columns, so that
 * "Total Donated" (in the donor's currency) and "Total Donated in ILS" agree.
 */
export const ILS_RATES: Record<Currency, number> = {
  ILS: 1,
  USD: 2.7,
  EUR: 3.3,
  GBP: 3.8,
  CAD: 2.0,
};

export function convert(amount: number, from: string, to: string): number {
  const f = ILS_RATES[from as Currency];
  const t = ILS_RATES[to as Currency];
  if (!f || !t) return from === to ? amount : 0;
  return (amount * f) / t;
}

export const round2 = (n: number) => Math.round(n * 100) / 100;

const PLATFORM_LABEL: Record<Platform, string> = { hyp: 'Hyp', paypal: 'PayPal', cardcom: 'Cardcom' };

/** "Hyp", "PayPal" or "Hyp + PayPal" (stable order) */
export function platformLabel(platforms: Iterable<string>): string {
  const order: Platform[] = ['hyp', 'paypal', 'cardcom'];
  const set = new Set(platforms);
  return order.filter(p => set.has(p)).map(p => PLATFORM_LABEL[p]).join(' + ');
}

export function singlePlatformLabel(platform: string): string {
  return PLATFORM_LABEL[platform as Platform] ?? platform;
}
