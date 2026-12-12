import { useSyncExternalStore } from "react";
import { en } from "./en";
import { zh } from "./zh";

export type Language = "zh" | "en";
export type MessageKey = keyof typeof zh;
const STORAGE_KEY = "keel.language";
const listeners = new Set<() => void>();
const tables = { zh, en };

function initialLanguage(): Language {
  if (typeof window === "undefined") return "zh";
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "zh" || saved === "en") return saved;
  } catch {}
  const browser = navigator.languages?.[0] ?? navigator.language;
  return browser.toLowerCase().startsWith("zh") ? "zh" : "en";
}

let language = initialLanguage();
export const getLanguage = () => language;
export const getLocale = () => language === "zh" ? "zh-CN" : "en-US";
const numbers = { zh: new Intl.NumberFormat("zh-CN"), en: new Intl.NumberFormat("en-US") };

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}

export function useLanguage(): Language {
  return useSyncExternalStore(subscribe, getLanguage);
}

export function setLanguage(next: Language): void {
  try { localStorage.setItem(STORAGE_KEY, next); } catch {}
  if (next === language) return;
  language = next;
  updateDocument();
  listeners.forEach((notify) => notify());
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  const formatter = options ? new Intl.NumberFormat(getLocale(), options) : numbers[language];
  return formatter.format(value);
}

export function formatScore(score: number): string {
  return formatNumber(score, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function formatTokens(value: number): string {
  if (value < 10_000) return formatNumber(value);
  const compact = new Intl.NumberFormat(getLocale(), { notation: "compact", maximumFractionDigits: 1 });
  return compact.formatToParts(value).map((part) =>
    part.type === "compact" && language === "zh" ? ` ${part.value}` : part.value,
  ).join("");
}

export function formatCost(value: number): string {
  const decimals = value > 0 && value < 0.01 ? 4 : 2;
  return formatNumber(value, {
    style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
    minimumFractionDigits: decimals, maximumFractionDigits: decimals,
  });
}

export function formatDate(value: string | number | Date, options?: Intl.DateTimeFormatOptions): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : new Intl.DateTimeFormat(getLocale(), options).format(date);
}

export function t(key: MessageKey, values: Record<string, unknown> = {}): string {
  return tables[language][key].replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = values[name];
    return typeof value === "number" ? formatNumber(value) : String(value ?? "");
  });
}

export function localized<T extends object>(factory: () => T): T {
  const metadata = factory();
  subscribe(() => Object.assign(metadata, factory()));
  return metadata;
}

function updateDocument(): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = getLocale();
  document.title = t("app.title");
}

updateDocument();
