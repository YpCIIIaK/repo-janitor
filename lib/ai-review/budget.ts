/** Prices in dollars per million tokens. */
export interface Price { prompt: number; completion: number }

export class LimitReached extends Error {}

/**
 * A spending limit that holds while several requests run at once.
 *
 * Before a request its worst price is set aside; afterwards the real price
 * replaces it. When the rest would not cover the next request, that request
 * waits for running ones to give back what they did not use, and only when
 * none is running does the review stop.
 */
export class Budget {
  spent = 0
  private held = 0
  private waiting: (() => void)[] = []
  constructor(readonly limit: number) {}

  async take(worst: number): Promise<(actual: number) => void> {
    while (this.spent + this.held + worst > this.limit) {
      if (this.held <= 1e-12) throw new LimitReached("Spending limit reached")
      await new Promise<void>((r) => this.waiting.push(r))
    }
    this.held += worst
    let open = true
    return (actual) => {
      if (!open) return
      open = false
      this.held -= worst
      this.spent += actual
      this.waiting.splice(0).forEach((r) => r())
    }
  }
}

/** Upper bound for one request: code is never denser than two characters a token. */
export function worstCost(chars: number, maxTokens: number, max: Price): number {
  return ((chars / 2) * max.prompt + maxTokens * max.completion) / 1e6
}
