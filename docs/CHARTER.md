# Charter

DinkusKit Reviews lets a store's buyers rate and review what they bought, and
gives every product two numbers the rest of the store can use: an average
rating and a review count.

## Decided

- **Its own plugin, separate from Commerce** (owner, 15 Nov 2026). An owner
  gets reviews from DinkusKit without choosing a third-party app, and Commerce
  stays small.
- **The rating a product carries is an average and a count**, in the shape UCP
  uses for `rating`. This is what Shopify, WooCommerce and BigCommerce all
  expose.

- **Only buyers review** (owner, 22 Nov 2026). A buyer reviews through a
  one-time link in the email sent after their order ships. The link proves the
  purchase, so no account is needed. There is no open "write a review" form in
  the first version; if one is ever added, a review from it stays hidden until
  the reviewer confirms by email.
- **A Commerce TEST shipment is not a buyer's order.** `order.shipped` with
  `test: true` is acknowledged, so the courier's bookmark moves on, and
  nothing is kept: no shipment row, no review request and no link. It cannot
  change a public rating or the public list. An ordinary shipment has
  `test: false` or no `test` field. A shipment already stored has no `test`
  field and is left as it is. A stored row that still carries `test: true` is
  not asked, and its link cannot publish a review.
- **A review is published straight away, whatever its stars** (owner, 22 Nov
  2026). The owner can hide spam and abuse afterwards and reply. A store
  setting switches to approve-first, and then every review waits. Stars never
  decide what is held back.
- **Each store keeps its own rating in the cross-store catalog** (owner, 22 Nov
  2026). The rating rides on that store's offer and is never blended with
  another store's. Sharing reviews between stores owned by one business is
  left for later.
- **No photos in the first version** (owner, 22 Nov 2026). Stars with optional
  words first. Photos, and any reward for adding one, come later on the
  owner's word.
- **Reviews are kept in the store** (owner, 22 Nov 2026): in the store's own
  EmDash database, in this plugin's storage. Nothing about a review or its
  buyer is kept on a DinkusKit server.
- **The buyer is asked 14 days after the order ships** (owner, 22 Nov 2026).
  The owner can change the number of days.

- **Reviews hears about a shipped order through the store** (owner, 22 Nov
  2026). EmDash plugins cannot call each other, so the store's own server code
  carries the news from Commerce about once a minute, and buyer details stay in
  the store. Reviews' own inbox for it is built; the store's courier and
  Commerce's side are not.

- **What a review holds** (owner, 22 Nov 2026). Whole stars from 1 to 5 are
  required. Words are optional, up to 2,000 characters, with no title. The
  name shown is the buyer's first name and last initial from the order; the
  buyer can change it or choose "Verified buyer". One review per product per
  order, and the buyer cannot edit it afterwards in the first version.
- **The rating and published reviews can be read without signing in** (owner,
  22 Nov 2026), through two read-only routes that return only what a shopper
  sees on the product page: never the order, the buyer's email, or a held,
  hidden or spam review.

- **What Reviews keeps from a shipped order** (owner, 22 Nov 2026): the order
  id, the shipped date, the buyer's email and name, and the products bought.
  Nothing else, and all of it in the store's own database.
- **The store's own email sender sends the review request** (owner, 22 Nov
  2026). Reviews hands the email to EmDash's email service in the store. No
  DinkusKit mail service is involved. Not built yet.

- **How the review request works** (owner, 22 Nov 2026): one email per shipped
  order with a link for each product, on from install with a
  switch, a link that works for 60 days and for one review per product, three
  tries to hand an email over, and no request for an order whose turn passed
  more than 30 days ago.
- **One reminder** (owner, 22 Nov 2026, replacing "no reminder"): a buyer who
  has not reviewed every product of the order gets one more email, 7 days
  after the request (1 to 10), listing only the products not reviewed yet,
  with its own switch and links that work for 60 days.
- **A stop link in every review email** (owner, 22 Nov 2026): each request
  and reminder ends with "Stop review emails from <store>". It opens the
  store's `/review` page with one button, and only the press stops them, so a
  mail filter that opens every link stops nothing. The stop covers this
  store's review emails to that address, for this order and later ones. What
  is kept is a SHA-256 of the address in lower case, never the address. The
  owner sees a count, with no addresses and no way to turn emails back on.
- **The buyer writes the review on the store's own `/review` page** (owner, 22
  Nov 2026), drawn on the server with a plain form. EmDash does not let a
  plugin serve a web page, so the plugin answers that page and takes its form.

## Built

Review records and each product's rating in the store, the owner's Reviews
page (publish, hide, mark as spam, bring a product's rating up to date, one public reply, and the approve-first
setting), two public read-only routes for the rating and the published
reviews, the private courier inbox that takes in shipped orders and passes
over a TEST shipment (`test: true`) without keeping it, the hourly
review request email through the store's own email sender, and the two routes
the store's `/review` page reads and posts to. Returning to a saved review can
finish an interrupted rating update, without changing the review or letting the
buyer send another one.

## Not decided

Nothing is waiting on the owner. Not built yet: the store template's `/review`
page.

## Out of scope

Store-wide ratings, importing reviews from another platform, questions and
answers, and Google's product ratings programme. None is ruled out for later.
