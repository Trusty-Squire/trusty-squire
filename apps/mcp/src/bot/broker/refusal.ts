export class BrokerRefusal extends Error {
  readonly dispatched?: boolean;

  constructor(
    readonly code: string,
    message: string,
    options?: { readonly dispatched?: boolean },
  ) {
    super(message);
    this.name = "BrokerRefusal";
    if (options?.dispatched !== undefined) {
      this.dispatched = options.dispatched;
    }
  }
}
