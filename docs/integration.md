# How Reviews works

Use this guide to connect the storefront, understand delivery failures and
check what becomes public. The [installation guide](registry-listing/installation.md)
covers the store setup.

## Data and permissions

The `dinkus-reviews` plugin stores reviews and product ratings in the store's
database (`reviews` and `ratings`). It requests only `email:send` and uses
the site's sender. It requests no network hosts.

## Moderation

Editors and Administrators can filter **Reviews** by status, publish or hide
a review, flag spam, refresh a rating and post one public reply per review.
A rejected reply leaves the previous one intact. Staff cannot create a buyer
review or edit its stars, text, author or date.

| Setting | Default | Options |
| --- | --- | --- |
| Hold new reviews for approval | Off | On or off |
| Send requests after shipping | On, after 14 days | Off or 1–90 days |
| Remind the buyer once | On, after 7 days | Off or 1–10 days |

## Native MCP tools

Enable the plugin’s tools in EmDash 1.8.0 and grant the caller
`mcp:tools:dinkus-reviews`. EmDash prefixes the names below with
`dinkus-reviews__`. All four use private POST routes and require a bound
Editor or Administrator. The tools never return shopper names, free text,
contact details, order IDs or approval material.

- `reviews_list`: optionally filter by `productId`, `status` (`pending`,
  `published`, `hidden` or `spam`) and `rating` (1–5). Pass `limit` (1–20)
  and follow `nextCursor` as `cursor` until null. Each result has only
  `id`, `productId`, `status`, `stars` and `revision`.
- `reviews_summary`: pass `productId` for the published `average`, `count`,
  `counts` in one-to-five-star order, and the product’s `pending` count.
  A product without published reviews has a null average. A legacy rating
  can have null `counts` until background reconciliation finishes.
- `reviews_draft_reply`: pass `id`, `expectedRevision` from the list and
  `body` (1–2,000 characters). Staff see the suggestion separately in
  **Reviews**. Saving a public reply there clears the suggestion. Neither
  saving a draft nor approving a review publishes the draft.
- `reviews_moderate`: **Administrator only**, disabled until the store
  provisions an independent approval signer. The only actions are `approve`
  (publish) and `hide`. A stale revision requires another human review.

### Moderation signer contract

Configure a dedicated random 32-byte key as 64 lowercase hex characters in
`reviews_moderation_key` (an EmDash secret setting) and in a store-controlled
signer **outside MCP**. Never supply the key to an agent. The signer must show
an authenticated human the exact review revision and action and require
explicit confirmation. The plugin verifies approvals; it does not issue them.

Choose `expires` as a Unix timestamp in whole seconds no more than 300 seconds
away, and `idempotencyKey` as 16 fresh random bytes in lowercase hex. Compute
`approval` as lowercase hex HMAC-SHA-256 with the decoded key over the UTF-8
bytes of:

```js
JSON.stringify(["reviews_moderate", siteUrl, userId, id, action, expectedRevision, expires, idempotencyKey])
```

`siteUrl` and `userId` must exactly match the host’s site URL and calling
Administrator ID. Send only `id`, `action`, `expectedRevision`, `expires`,
`idempotencyKey` and `approval` to the tool. Retry the **same** request while
valid. A receipt saved with the review returns the original decision without
undoing later edits. The rating is a separate conditional write: if interrupted,
a retry recounts published reviews rather than applying the delta twice. The
hourly reconciliation also repairs interrupted updates. For an expired approval,
reload the review and obtain a new approval with a fresh `idempotencyKey`.

## Reading reviews

- `GET rating?product=<id>` returns a rating or `null`.
- `GET list?product=<id>&cursor=<cursor>` returns up to 20 published reviews
  per page, newest first.

Both routes are public. They exclude order details and reviews held for
approval, hidden or marked as spam.

## Rating calculation

[`src/rating.ts`](../src/rating.ts) accepts whole stars from 1 to 5. It
returns the published count and average to one decimal place in UCP's
`rating` format. A product with no published reviews has no rating.
Publishing or removing a published review updates the star counts incrementally.
Repeating a status action on the staff page or explicitly refreshing the rating
recounts published reviews.

## Receiving shipments

[Courier](https://github.com/dinkuskit/courier/blob/main/docs/doors.md) delivers
`order.shipped` from `dinkus-commerce` to the private `POST courier/inbox`
route. Signed-in users, including administrators, cannot call this route.
Check **Reviews** for the last delivery or a missing connection.

The `shipped` collection stores each order once with its ID, ship date, buyer
email and name, and products. A repeat delivery leaves the record intact.
A missing or false `test` field means a regular shipment. Reviews acknowledges
`test: true` to advance the bookmark without storing the shipment. Even a
previously stored TEST record cannot trigger an email or publish a review.

## Sending requests

The [hourly job](../src/requests.ts) sends one request per eligible shipped
order. Each product has its own link to the store's `/review` page. Links
last 60 days. Only the SHA-256 hash of the secret is stored.

- A missing sender or site address leaves the request pending. Check **Reviews**
  for the cause.
- The job marks the order before handing off the message. It retries a
  connection that never opened or a definite refusal, including a refusal
  with a quoted address. Three refusals end that attempt to contact the buyer.
- After a connection opens, a timeout, abort or other ambiguous result may
  mean the sender accepted the message. Reviews keeps the links valid and
  skips a retry to avoid duplicates.

## Reminders

The same delivery rules apply to the single reminder. It includes only
unreviewed products, each with a new 60-day link. Original links keep
their own expiry. A buyer who reviewed everything gets no reminder.
Reviews does not track opens.

The hourly job sends at most 25 emails, requests first. It skips requests
and reminders more than 30 days overdue without consuming a slot or
blocking eligible orders. It closes expired records as storage allows.

## Unsubscribing

Each email includes a stop link to `/review` with `o`, `k` and `stop=1`.
The storefront must render the confirmation page. A link preview or a
`POST write` lookup changes nothing. The lookup returns `stop` to show a
confirmation button, or `stopped`. After confirmation, `POST send` with the
same fields records the choice and returns `stopped`.

The `stops` record uses the SHA-256 hash of the lowercased address and
omits the address itself. Before every send, the job checks this record.
It marks pending requests as `stopped` and skips reminders. Stop links
work while the order's request is retained, even after review links expire.
The admin shows the count only. Staff cannot resubscribe a buyer.

## The review form

The storefront serves `/review`. Its server calls two [public routes](../src/write.ts).
Neither returns order details or a buyer email.

- `POST write` takes `{ o, p, k }` from the link. An `open` response includes
  `productId`, `productName`, `name`, `anonymousName`, `bodyMax` and `nameMax`.
  A review already submitted for this product and order returns state `done`.
  A closed link returns error code `CLOSED`.
- `POST send` takes `{ o, p, k, stars, body, name }` and stores the review once.
  The result is `sent`, `held` when approval is required, or `done` for a repeat.
  Handle errors `CLOSED`, `STARS`, `LONG`, `NAME` and `CHARS`.

## Release

The [release workflow](../.github/workflows/release.yml) runs on a
`vX.Y.Z` tag matching `package.json`. Retry it on the same tag with **Run workflow**.
It checks and prepares the bundle, signs the build provenance and submits the
listing to the EmDash Registry. The owner has 30 minutes to approve the release
at releases.emdashcms.com. The recorded bundle must match the prepared bundle.

The service accepts public repositories only. See the
[release evidence](proof/registry-release-authority/) for how it verifies the
repository and workflow before writing.

After Registry verification, the workflow mirrors the verified tag to
`@dinkuskit/reviews` on npm using OIDC Trusted Publishing.

## Pull requests

Every pull request to `main` runs CI and gets a ClawSweeper review. Only the reviewed commit may merge.

## License

MIT
