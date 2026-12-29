# DinkusKit Reviews

Invite buyers to rate what they ordered and show published reviews on product
pages alongside the average star rating and review count.

**Before connecting shipments**, check the schedule in **Reviews**.
By default, eligible buyers receive an email 14 days after shipment and
one reminder seven days later for products they haven’t reviewed.
You can turn off either message. Commerce TEST orders never trigger requests.

## Connect a store

Use a storefront with a `/review` page and product ratings. It needs
[Commerce](https://github.com/dinkuskit/commerce) 0.9.0 or later to report
shipped orders, [Courier](https://github.com/dinkuskit/courier) to deliver
those events and an email sender in **Settings → Email**.

Install **DinkusKit Reviews** (`dinkus-reviews`) from the EmDash Registry.
Open **Reviews** to see whether Courier has visited. A visit alone doesn’t
confirm that refund notices are arriving. To [stop requests after a refund](https://github.com/dinkuskit/reviews/blob/main/docs/integration.md#refunds),
use Commerce 0.10.0 or later and a Reviews build that listens for `order.refunded`.

## What buyers see

Buyers get a link for each product. They can stop these emails from either
message.

Editors and administrators can require approval, hide spam and reply.
A reply appears with its published review. The buyer’s words and stars
stay intact. Public pages never show the order number or email address.

## Develop

Use the Node version in [`.nvmrc`](https://github.com/dinkuskit/reviews/blob/main/.nvmrc). The tests build and check the
sandboxed Registry package.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

- [Installation](https://github.com/dinkuskit/reviews/blob/main/docs/registry-listing/installation.md) and [storefront routes](https://github.com/dinkuskit/reviews/blob/main/docs/integration.md#the-review-form)
- [Delivery and reminders](https://github.com/dinkuskit/reviews/blob/main/docs/integration.md#sending-requests) and [moderation](https://github.com/dinkuskit/reviews/blob/main/docs/integration.md#moderation)
- [Charter](https://github.com/dinkuskit/reviews/blob/main/docs/CHARTER.md), [rating research](https://github.com/dinkuskit/reviews/blob/main/docs/research/product-ratings.md) and [release process](https://github.com/dinkuskit/reviews/blob/main/docs/integration.md#release)

[DinkusKit](https://github.com/dinkuskit) · MIT
