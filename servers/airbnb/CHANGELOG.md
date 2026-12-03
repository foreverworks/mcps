# @foreverworks/mcp-airbnb

## 0.1.0

- First version. Read-only Airbnb stays from airbnb.com's public pages: `search` finds stays by place, dates, guests, price and kind of place, with the total for the stay and its breakdown, rating, review count, coordinates and badges; `listing` reads one listing in full, house rules, amenities, host, location and description included; `health` says what Airbnb's robots.txt allows and whether a listing page still parses. Search follows robots.txt and runs only when the operator sets `AIRBNB_IGNORE_ROBOTS=accept`. No tool is `money`.
