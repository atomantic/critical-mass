## Fixed

- **A stuck buy no longer leaves held positions without a take-profit** — when an entry or ladder buy's outcome is still unresolved, the fund now keeps placing take-profits for the positions it already holds; new buys stay held until the stuck buy is settled. A stuck sell still holds every order, as before.
- **A stuck order clears itself on a quiet fund** — when the exchange reports no order for a stuck placement's client order id, and 10 minutes have passed since it was sent, the engine now clears it once two searches of open orders and the complete fill history, five minutes apart, both find no match. Before, it also needed a newer trade on the fund, which a fund that is refused every order never makes, so it waited for you to discard it by hand.
