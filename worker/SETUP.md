# Kroger connection setup (about 15 minutes)

This sets up a small private server on Cloudflare (free plan is fine). It holds your Kroger keys and your Kroger sign-in, so they never go in the app, the repo or chat.

You need: a Cloudflare account, and your Kroger developer app's **Client ID** and **Client Secret** (developer.kroger.com > My Apps).

## 1. Create the Worker
1. Cloudflare dashboard > **Workers & Pages** > **Create** > **Create Worker**.
2. Name it `aisle-walk-kroger` and click **Deploy**.
3. Click **Edit code**, delete what's there, paste everything from `worker/worker.js` in the repo, and click **Deploy**.
4. Copy the Worker's address, like `https://aisle-walk-kroger.yourname.workers.dev`.

## 2. Give it storage
1. Dashboard > **Storage & Databases** > **KV** > **Create** and name it `aisle-walk-kroger`.
2. Back on the Worker: **Settings** > **Bindings** > **Add** > **KV namespace**. Variable name: `KV`. Pick the namespace you just made. Save.

## 3. Add your keys (this is the secure part)
Worker > **Settings** > **Variables and Secrets** > **Add**. Choose type **Secret** for the first three:

| Name | Value |
|---|---|
| `KROGER_CLIENT_ID` | your Kroger Client ID |
| `KROGER_CLIENT_SECRET` | your Kroger Client Secret |
| `ACCESS_KEY` | a long random password you make up (24+ characters, e.g. from your password manager). Save it in your password manager. |
| `APP_ORIGIN` (type Text) | `https://beknownllc.github.io` |

Cloudflare encrypts secrets and never shows them again. Don't paste any of these into chat.

## 4. Tell Kroger about the Worker
developer.kroger.com > My Apps > your app > **Edit**:
- Redirect URI: `https://aisle-walk-kroger.yourname.workers.dev/callback` (your address + `/callback`)
- Make sure the app has the **Product**, **Cart** and **Identity** APIs enabled.

## 5. Sign in to Kroger once
Open `https://aisle-walk-kroger.yourname.workers.dev/login?key=YOUR_ACCESS_KEY` on your phone or computer, sign in with your normal Kroger account, and approve. You'll see "Kroger connected."

If the sign-in ever lapses, the app shows a **Sign in to Kroger** button that does the same thing.

## 6. Connect the app (once per phone)
In Aisle Walk: tap the store button (**Kroger ▾**) > **Kroger connection**, paste the Worker address and your access key, and Save.

## 7. Connect Claude
claude.ai > **Settings** > **Connectors** > **Add custom connector**:
- Name: `Kroger`
- URL: `https://aisle-walk-kroger.yourname.workers.dev/mcp/YOUR_ACCESS_KEY`

Then tell Claude in the project: "Kroger connector is added, my Worker address is …" (the address only, not the key). Claude will find your store's id, give you the `LOCATION_ID` value to add as a Text variable on the Worker, and fill in the Kroger product for each guide food.

## What it can and can't do
- Can: search Kroger products, show price, sale price and aisle at your store, and add items to your cart (pickup).
- Can't (Kroger's limit for all apps): see what's already in your cart, remove items, or check out. You review and place the order in the Kroger app. Sending the same list twice adds things twice.
