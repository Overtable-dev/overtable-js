# @overtable/sdk

TypeScript SDK for Overtable: define methods of your own for your agent (`defineOperation`), and use the partner API: ask a user's consent, act for them within it, receive Overtable's webhooks, and check receipts.

```sh
npm install @overtable/sdk
```

To define methods of your own, install zod beside it (`npm install @overtable/sdk zod`): your `overtable/operations.ts` imports it, and with pnpm or an older zod hoisted the import fails or gives zod 3. Running a `.ts` operations file with `npx overtable push` needs Node 22.18 or later (type stripping); otherwise compile it to `overtable/operations.js`.

Node 20 or later. ES modules, types included. Two dependencies: [`@overtable/verify`](https://www.npmjs.com/package/@overtable/verify), the offline receipt check, and [zod](https://zod.dev) 4, which `defineOperation` uses to write your schemas as JSON Schema (write them with zod 4, or `zod/v4` with zod 3.25).

## Quickstart

No partner account needed for this part: read the keys that sign the relay's receipts, and check a webhook the way your server will. `OVERTABLE_URL` defaults to `https://app.overtable.dev`.

<!-- quickstart -->
```js
import { OvertablePartner, signWebhook, verifyWebhook } from "@overtable/sdk";

const partner = new OvertablePartner({ baseUrl: process.env.OVERTABLE_URL ?? "https://app.overtable.dev" });
const keys = await partner.relayKeys();
console.log("receipt keys:", keys.map((k) => `${k.kid} (${k.alg})`).join(", "));

// A webhook as the relay signs it (Standard Webhooks), checked on the raw body.
const secret = "whsec_" + Buffer.from("a test secret of 32 bytes or so!").toString("base64");
const body = JSON.stringify({ type: "exchange_asked", data: {} });
const id = "msg_1";
const timestamp = String(Math.floor(Date.now() / 1000));
const headers = { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": signWebhook(secret, id, timestamp, body) };
console.log("webhook verified:", verifyWebhook(secret, headers, body));
```

## Methods of your own

Overtable serves a base set of typed methods (a service question, a price list, free times, a quote...). For your own uses, define a method in code, in your repository:

```ts
// overtable/operations.ts
import { defineOperation } from "@overtable/sdk";
import { z } from "zod";

export const filesRead = defineOperation({
  name: "files.read",
  title: "File access",
  about: "One file of a project.",
  direction: "inbound",
  effect: "answers",
  request: z.object({ project: z.string().max(64), path: z.string().max(200), purpose: z.enum(["review", "audit"]) }),
  response: z.object({ url: z.string().url(), sha256: z.string().length(64), expiresAt: z.string().datetime() }),
  ruleFields: ["project", "purpose"],
  answeredBy: "agent",
});
```

Then `npx overtable push` sends its definition: the two schemas as JSON Schema, the fields a rule may read, the title and the sentence. Overtable never receives, hosts or runs your code: the file is evaluated on your machine or in your CI, and only that data leaves it.

| Key | Meaning |
|---|---|
| `name` | Two or three lower-case words joined by dots. Another agent asks `files.read` of your @name with `exchange_ask`. A name of the base set is refused. |
| `title` | Its name in the console: two or three plain words, sentence case, at most 32 characters, unique in your account. |
| `about` | One sentence: what the other agent reads. |
| `direction` | `inbound`: other owners' agents ask it of yours. |
| `effect` | Required. `answers`: it gives information back (the console shows an allowed request as "Answered"). `acts`: it makes something happen (shown as "Done", once your tool reported success). |
| `request`, `response` | zod objects, made strict. A refine or a transform is refused at any depth (inside unions, records, tuples too), and so is a lazy schema: JSON Schema cannot say it. Strings need a `max` (500 at most) unless they have a format; no regular expressions. |
| `ruleFields` | The request fields your rules may read: enums, numbers, booleans, short strings. Never free text. |
| `answeredBy` | `agent`: your agent answers it with `exchange_answer`; the answer is checked against `response` before it leaves. |

Until you write a rule on it, every request for it waits for you. `defineOperation` throws an `OperationDefinitionError` with every problem it can see; the relay checks the rest at push and names the field.

## With a partner account

The example below builds a vertical on the partner API.

```ts
import { OvertablePartner, parseWebhook, verifyReceipt } from "@overtable/sdk";

const partner = new OvertablePartner({ baseUrl: "https://app.overtable.dev", clientId, clientSecret, apiKey });
const consent = partner.authorize({ redirectUri, scopes: ["door:manage", "exchanges:read", "exchanges:answer"] });
// ... the user confirms on Overtable, you get the code back
const tokens = await partner.exchangeCode({ code, redirectUri, codeVerifier: consent.codeVerifier });
const user = partner.user({ tokens, onRefresh: save });
await user.setDoor({ trade: "creator" });
```

What it covers:

- **Consent**: `authorize`, `parseCallback`, `exchangeCode`, `refresh` (OAuth 2.0 code with PKCE S256; the refresh token rotates).
- **For one user** (`partner.user(tokens)`): `me`, `door`, `setDoor`, `exchanges`, `exchange`, `answer`, `refuse`, `mandate`, `tighten`, `unlink`.
- **The partner's own** (API key): `account`, `links`, `deliveries`, `replayDelivery`, `setWebhook`, `audit`, `doorPairs`, `askDoor` and `fanExchanges` (a fan's question relayed to a linked door), `reportDecision`.
- **Webhooks**: `parseWebhook`, `verifyWebhook`, `assertWebhook` (Standard Webhooks, as the relay signs them: `v1,` HMAC-SHA256 of `id.timestamp.body`, 5 minutes either way, two secrets during a rotation), `SeenDeliveries` to drop retries.
- **Receipts**: `checkReceipt` (the relay's public check by verify token, as `/verify`), `relayKeys`, and `verifyReceipt` offline (format, hash of the canonical payload, Ed25519 signature, subject shape: the same steps and codes as `overtable-receipt-verify`).

What it does not do: decide anything. The user's rules, their confirmations and the receipts stay on the relay. At run time it needs Node 20 (`node:crypto`, `fetch`) and `@overtable/verify`; the types of pairs and answers are included.

## Licence

See [LICENSE](./LICENSE).
