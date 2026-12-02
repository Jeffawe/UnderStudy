# Small Goods

A tiny store, built to be tested end to end with Understudy. Plain HTML and
JavaScript, no build step. Everything a shopper does is kept in their own
browser (`localStorage`), so every fresh browser starts with an empty cart and
no orders, and any number of test runs can share one hosted copy.

Any email signs in, with the password `smallgoods-demo`.

## Run it

- Locally: `node demo/site/serve.mjs` (http://localhost:4173), serving the same
  routes as `vercel.json`.
- On Vercel: import the repo and set the project's root directory to
  `demo/site`. No build command, no output directory.
