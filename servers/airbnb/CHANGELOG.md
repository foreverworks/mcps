# @foreverworks/mcp-airbnb

## 0.1.1

### Patch Changes

- d4f5095: Prices shown with a word instead of a symbol are now read as prices: "lei" (RON), "kr" (SEK, NOK, DKK), "zł", "Kč", "Ft", "лв" and a few more, with a space, no-break space or narrow no-break space before the amount. Before, a `listing` priced in RON came back with no `total`, no `original_total` and breakdown lines without a `price`.

## 0.1.0

- First version. Read-only Airbnb stays from airbnb.com's public pages: `search` finds stays by place, dates, guests, price and kind of place, with the total for the stay and its breakdown, rating, review count, coordinates and badges; `listing` reads one listing in full, house rules, amenities, host, location and description included, and with dates the cancellation policy (each deadline and its refund), check-in and check-out times, and the price for those dates with its breakdown, from the two read-only queries the listing page itself makes; `health` says what Airbnb's robots.txt allows and whether a listing page and its cancellation policy query still answer in the shape the parser reads. Search follows robots.txt and runs only when the operator sets `AIRBNB_IGNORE_ROBOTS=accept`. No tool is `money`.
