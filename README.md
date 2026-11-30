# CRM + ERP client merger

Stateless Node.js 20+ HTTP service. `GET /` (or `/clients`) fetches every page from CRM and ERP and returns the requested JSON schema. `GET /health` is a health check.

## Environment

- `UPSTREAM_API_TOKEN` — required; upstream API token. Set as a host secret, not in source control.
- `UPSTREAM_API_BASE` — optional, defaults to `https://test.ooobs.ru/api/v3`.
- `PORT` — optional, defaults to `3000`.

## Run locally

```sh
export UPSTREAM_API_TOKEN='your-token'
npm start
```

## Deploy to Render

Create a new **Web Service** from this folder/repository:
- Runtime: Node
- Build command: `npm install`
- Start command: `npm start`
- Environment variable: `UPSTREAM_API_TOKEN` = supplied task token

The public JSON endpoint is the service URL `/`.

## Merge rules

- All pages are fetched using `X-Auth-Token`.
- Russian phones normalize to `+7XXXXXXXXXX`; malformed numbers are dropped.
- Emails are trimmed and lowercased.
- CRM `status=spam` rows and rows with no valid contacts are dropped.
- Any normalized contact appearing in 3+ distinct source rows is considered shared and removed before matching and output.
- Remaining contacts are merged transitively using union-find.
- `amount` sums CRM `amount` and ERP `balance`; the name comes from the newest source timestamp.
- No persistent writes are performed: each request rebuilds the same result from current upstream data, so repeated requests do not create duplicates.
