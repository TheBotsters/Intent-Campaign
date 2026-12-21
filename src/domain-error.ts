/** A broken domain invariant or an input the core refuses to interpret. */
export class DomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainError";
  }
}

export function assertNever(value: never, what = "value"): never {
  throw new DomainError(`unexpected ${what}: ${JSON.stringify(value)}`);
}
