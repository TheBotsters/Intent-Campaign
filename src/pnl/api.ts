import { QuoteBook } from "../quote-book.ts";
import type { BookSnapshot } from "../position-book.ts";

/** Symbols the desk needs quotes for: every open intent. */
export function openQuoteSymbols(snapshot: BookSnapshot): string[] {
  const quoteSymbols: string[] = [];
  for (const intent of snapshot.intents) {
    if (intent.state !== "open") continue;
    const symbol = QuoteBook.symbolFor(intent.instrument);
    if (symbol) quoteSymbols.push(symbol);
  }
  return quoteSymbols;
}
