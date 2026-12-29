# DinkusKit Reviews

Invite buyers to rate what they ordered and show published reviews on product
pages. Each rating includes the average stars and the number of reviews behind it.

## Connect a store

Use a storefront with a `/review` page and product ratings. It needs
[Commerce](https://github.com/dinkuskit/commerce) 0.9.0 or later to report
shipped orders, [Courier](https://github.com/dinkuskit/courier) to deliver
those events and an email sender in **Settings → Email**.

Install **DinkusKit Reviews** (`dinkus-reviews`) from the EmDash Registry.
Open **Reviews** to check whether Courier has visited and choose when to
ask buyers for feedback. A first visit confirms the connection. A request
also needs an eligible shipment. Commerce TEST orders never trigger requests.

## What buyers see

By default, Reviews waits 14 days after shipment, then emails the buyer a
link for each product. It sends one reminder seven days later for products
they haven’t reviewed. Buyers can stop these emails from either message.

Editors and administrators can require approval, hide spam and reply.
A reply appears with its published review. The buyer’s words and stars
stay intact. Public pages never show the order number or email address.

## Develop

Use the Node version in [`.nvmrc`](.nvmrc). The tests build and check the
sandboxed Registry package.

```sh
npm ci --ignore-scripts
npm run typecheck
npm test
```

- [Installation](docs/registry-listing/installation.md) and [storefront routes](docs/integration.md#the-review-form)
- [Delivery and reminders](docs/integration.md#sending-requests) and [moderation](docs/integration.md#moderation)
- [Charter](docs/CHARTER.md), [rating research](docs/research/product-ratings.md) and [release process](docs/integration.md#release)

[DinkusKit](https://github.com/dinkuskit) · MIT
