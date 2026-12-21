# Intent-Campaign

Broker-agnostic options and equity intent, campaign, and P&L tracking core in pure TypeScript.

The library turns already-parsed fills, orders, quotes, and user declarations into intents, campaigns, unmatched legs, and P&L reports. It has zero runtime dependencies and no Node-only imports, so the same modules run in Node, browsers, and SES/JavaScriptCore hosts.

## Install

```bash
npm install github:TheBotsters/Intent-Campaign#v0.1.0
```

The package builds on install (`prepare`) and publishes ESM plus types from `dist/`.

## Domain objects

- **Fill** — one executed quantity, price, and fee on a contract or stock in one account.
- **Order** — a broker ticket the matcher can compare against reported fills.
- **Intent** — a short option, long option, or long stock position opened by one or more fills and closed by later fills.
- **Campaign** — a declared roll of related intents, with realized P&L held until the campaign closes.
- **PositionBook** — fills, orders, and declarations. `derive(asOf)` produces a **BookSnapshot**.
- **Declaration** — a subdivision, manual match, roll, or accepted missing fill. Declarations are the only mutable user state.
- **Quote / QuoteBook** — caller-supplied bid/ask ticks used to mark open intents at mid.
- **PnlBook / buildPnlReport** — realized, presumed settlement, open marks, unmatched lots, and windowed P&L.

Money and quantities use exact decimals. Time is passed in as **Instant**; the core does not read a clock.

## Usage

```ts
import {
  CalendarDate,
  Contract,
  Decimal,
  Fill,
  FillOrigin,
  Instant,
  Money,
  PositionBook,
  PositionEffect,
  Side,
} from "intent-campaign";

const contract = Contract.of({
  underlying: "NVDA",
  right: "call",
  expiration: CalendarDate.parse("2026-07-17"),
  strike: Decimal.parse("100"),
  multiplier: 100n,
});

const book = new PositionBook();
book.addFill(
  Fill.fromFacts({
    id: "1:0",
    activityId: "1",
    itemIndex: 0,
    instrument: contract,
    side: Side.Sell,
    effect: PositionEffect.Opening,
    quantity: Decimal.parse("1"),
    price: Money.usd("1.50"),
    fees: Money.usd("0.65"),
    time: Instant.parse("2026-06-01T14:00:00Z"),
    orderId: "10",
    origin: FillOrigin.Trade,
    description: "sold call",
    accountKey: "acct-1",
  }),
);

const snapshot = book.derive("2026-06-01T15:00:00Z");
console.log(snapshot.intents[0]?.type, snapshot.intents[0]?.state);
```

Broker adapters stay outside this package: they parse host JSON into `Fill`, `Order`, `QuoteTick`, and related inputs, then call the domain and P&L APIs.

## License

MIT. See [LICENSE](LICENSE).
