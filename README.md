# branch-sdk-js

JavaScript/TypeScript SDK for [Branch](https://github.com/badger-cash/branch)
nodes. JavaScript first, because the web client needs it first.

> **Status: scaffolded.** The toolchain is in place and the clients are not.
> This README records what the package is for and the two rules that are
> expensive to get wrong.

## What it does

Wraps a Branch node's action surface — identity, credits, listings — behind a
typed client, over `@trufnetwork/kwil-js`.

## Installing

Not on a registry yet, so install from git:

```
npm install github:badger-cash/branch-sdk-js#v0.1.0
```

`dist/` is gitignored, so a git install would otherwise fetch a package whose
`files` and `exports` point at a directory that is not there. The `prepare`
script closes that: npm runs it after cloning a git dependency, and installs the
dev dependencies needed to do the build. Nothing has to be committed that a
build can produce.

**Pin the tag.** Without one, every consumer silently tracks whatever `main` is,
which is how a front end acquires an SDK change nobody decided to ship.

When this package goes to npm, consumers change one line —

```diff
- "@badger-cash/branch-sdk-js": "github:badger-cash/branch-sdk-js#v0.1.0"
+ "@badger-cash/branch-sdk-js": "^0.1.0"
```

— and no source at all, because the package name is what `import` statements
name and it is the same either way. `prepare` stays harmless: npm does not run
it for registry installs, where the tarball already carries `dist/`. It does run
on `npm publish`, which means a stale build cannot be published.

## Reading without signing in

Browse and search are plain SELECTs, so nobody has to sign to look at a listing:

```ts
const client = await BranchClient.connectReadOnly({ provider });
const cars = await client.listings.search({ make: 'Toyota', yearFrom: 2015 });
```

Decision 2b leaves `SELECT` granted, which is the whole reason the browse and
search surface needs no server-side code. Requiring a signer for it would have
meant an anonymous visitor could not look at a classified advertisement without
first creating an account — backwards for a marketplace, and the reason this
exists.

Opening one works too — `listings.get` is a plain SELECT, which keeps the
custodian joins that turn an object key into a URL and a custodian id into a
name, both in the same round trip.

**A view action is not always signed, and this README used to say it was.** The
claim was that routing detail through `get_listing` meant a visitor could see
the grid and not the car. badger-cash/branch#66 settled it the other way: a
`PUBLIC VIEW` action reading no `@caller` needs no signer, because kwil only
requires a signature on a message that carries a sender
(`core/types/message.go:83`), and `branch`'s `test/e2e/generic-reads.sh` calls
the generic reads unsigned against a node. What remains true is that
`BranchClient.read` requires one — *most* view actions do read `@caller`, and
this package has no way to know which — so an unsigned view call is not
reachable through it today.

`query` is the whole of a read-only client. `read` and `write` reject on it and
say why: a view action is *signed*, because most of them read `@caller`, so that
is a real limit rather than an oversight. `canSign` distinguishes the two, and
`address` is `null`.

## Signing

kwil's Ethereum signer is duck-typed to a single method:

```ts
type EthSigner = { signMessage: (message: string | Uint8Array) => Promise<string> }
```

Anything carrying that method is routed through `SECP256K1_PERSONAL` —
`secp256k1_ep`, EIP-191 personal_sign — which is the first authenticator
Branch's `person_keys` table accepts.

With Privy that means:

```ts
const provider = await wallet.getEthereumProvider();      // EIP-1193
const signer   = await new BrowserProvider(provider).getSigner();
```

**Rule 1 — sign through the EIP-1193 provider, never through Privy's
`useSignMessage` hook.** The hook takes `message: string`; kwil signs arbitrary
payload *bytes*. Non-UTF-8 bytes pushed through a string parameter are mangled.
`personal_sign` over hex data, and ethers' `signMessage(Uint8Array)` which
prefixes with the byte length, both handle it correctly.

The SDK does this for you:

```ts
import { signerFromPrivyWallet } from '@badger-cash/branch-sdk-js';
import { KwilSigner, WebKwil } from '@trufnetwork/kwil-js';

const signer = await signerFromPrivyWallet(wallet);   // from Privy's useWallets()
const kwil = new WebKwil({ kwilProvider, chainId });
await kwil.execute({ namespace: 'main', name: 'register', inputs: [...] },
                   new KwilSigner(signer, wallet.address), true);
```

It takes the wallet and reaches for the provider itself, so a hook result
cannot be passed by mistake — doing so throws an error naming this problem
rather than failing later at signature verification.

**Rule 2 — normalize every address lookup to `lower(@caller)`.** `@caller` for
an EVM signer is EIP-55 checksummed and therefore mixed case, while
`person_keys.address` is stored canonical lowercase. A bare `address = @caller`
silently matches nothing. This belongs in the SDK so no caller has to remember
it.

It is enforced rather than remembered. `canonicalAddress()` is the only way to
obtain a `CanonicalAddress`, and every lookup takes that type — so a raw
string will not compile:

```ts
import { canonicalAddress } from '@badger-cash/branch-sdk-js';

canonicalAddress('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
// -> '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266'
```

It also validates. A mixed-case EVM address is checked against its EIP-55
checksum, so a mistyped one is rejected instead of being folded into a
well-formed address for an account nobody holds. `secp256k1` (66 characters)
and `ed25519` (64) are checked for length **and** alphabet — the database
checks only length, which is
[badger-cash/branch#26](https://github.com/badger-cash/branch/issues/26).

## Identity

```ts
import { BranchClient, signerFromPrivyWallet } from '@badger-cash/branch-sdk-js';

const signer = await signerFromPrivyWallet(wallet);
const client = await BranchClient.connect({
  provider: 'https://node.example',       // chainId is read from the node
  address: wallet.address,
  signer,
});

await client.identity.register('Ada Lovelace');
const me = await client.identity.whoami();       // null if this key is nobody
const keys = await client.identity.myKeys();     // pending | active | revoked
```

**Every write reports what actually happened.** kwil compares the committed
result code and throws a bare `Error` whose message is a raw JSON envelope; the
client parses it and rethrows an `ActionFailedError` carrying `action`, `code`,
`log` and `txHash` as fields. A transport failure is left alone and propagates
as itself — one is worth retrying, the other never will be.

**Revocation is permanent.** There is no action that re-enables a revoked key,
and the schema is built so there could not be one: `person_keys` is append-only
history, and rewriting it would silently re-attribute everything the key ever
signed. The address is globally unique and permanent, so a revoked one can
never be registered again by anyone, including its owner. The chain also
refuses to revoke your only active key rather than let you lock yourself out.

## Credits

```ts
const balance = await client.credits.balance();   // { units: 250n, decimals: 0 }
formatAmount(balance);                            // '250'
const history = await client.credits.history();   // most recent first
```

**Amounts are `bigint`, never `number`.** `currency_entries.amount` is
`NUMERIC(78,0)` — an integer of up to 78 digits — and a JS number holds 15 to
16 significant ones. For most of that range a number is not a rounding risk to
watch, it is guaranteed loss. `parseAmount` and `formatAmount` convert to and
from display strings without a float step.

An amount that arrives as a number past `Number.MAX_SAFE_INTEGER` is
**rejected**, not accepted: the damage happened upstream, and returning it
would hand back a balance that is quietly wrong.

`issue_credits` is not on this client. It is gated on the credit-issuer office
and belongs to the server-side path in W5; a method for it here would invite
the officeholder key into a browser.

### Sending a NUMERIC parameter

kwil infers a parameter's type from the JavaScript value, and **nothing infers
to NUMERIC** — a string infers as `text`, a number as `int8`, and an action
expecting `numeric(78,0)` refuses both. Declare it:

```ts
import { numeric } from '@badger-cash/branch-sdk-js';

await client.write('issue_credits',
  { $to_address: address, $amount: '250', $reference: 'order-1' },
  { $amount: numeric(78, 0) });
```

`selectQuery` has no equivalent — it cannot declare parameter types at all —
so an `INT8` bound into a plain SELECT has to cross as a number. There is no such
bind left in this package (`badger-cash/branch#119` moved every read onto an
action), but the limit is worth knowing before anybody adds one back.

#### A NUMERIC ARRAY OF ALL NULLS CANNOT BE SENT AT ALL

Declaring the type fixes the inference and then runs into a second wall. kwil
resolves an array's precision from its **values**, so an array whose elements are
all NULL arrives as `numeric(0,0)[]` and is refused against a declared
`numeric(38,10)[]`:

```
type error: action "search_tokens" expected argument 10 to be of type
numeric(38,10)[], but got numeric(0,0)[]
```

**That is the common case, not an edge one.** A range filter with a floor and no
ceiling — `year >= 2015`, the commonest thing a front page sends — produces exactly
that array for the ceiling side. Verified against a running node, both ways: the
undeclared array is refused for being `int8[]`, and the declared all-NULL array is
refused for being `numeric(0,0)[]`.

**So an action taking numeric bounds should take them as `TEXT[]` and cast
inside.** Text infers as text, a NULL element stays NULL, and the precision is
stated in the action rather than guessed from a value. `search_tokens` does this,
and its `$number_mins`/`$number_maxs` are decimal strings for that reason and no
other. A malformed bound then fails a cast rather than a type check, which is a
better message anyway — and this package validates the digits before sending, so a
caller who mistypes a price hears it from here rather than from the planner.

### Sending an array parameter, and the empty one

An array of booleans or integers infers correctly — until it is **empty**.
kwil-js resolves an array's element type from `value[0]`, so `[]` reads
`undefined` and resolves to `null[]`, which the engine refuses against a
declared `BOOL[]` or `INT8[]`. An action taking parallel key/value arrays —
`mint_token` takes six pairs — normally has most of them empty, so this is the
common case rather than an edge one. `textArray`, `boolArray`, `intArray` and
`numericArray(p, s)` declare them:

```ts
import { boolArray, intArray, numericArray, textArray } from '@badger-cash/branch-sdk-js';
```

## Listings

```ts
await client.listings.create({ make: 'Toyota', model: 'Corolla', year: 2018,
  price: '12750', priceCurrency: 'credits', durationDays: 30, location: 'Susupe',
  contactHmacHex, vin: '1HGBH41JXMN109186', mileage: '90000',
  description: 'Runs well.', photos: [] });

const page  = await client.listings.browse({ limit: 20 });
const next  = await client.listings.browse({ limit: 20, after: cursorFrom(page) });
const hits  = await client.listings.search({ make: 'toyota', yearFrom: 2015, maxPrice: '20000' });
const one   = await client.listings.get(id);
const mine  = await client.listings.mine();
await client.listings.close(id, 'sold');
```

**Pagination keys on `(created_at, id)`, not on the timestamp.** `created_at`
is `@block_timestamp`, so every listing minted in one block shares a value and
paging on it alone repeats or skips rows.

**`make`, `model`, `vin` and the descriptors are folded to lower case on
write** — by the field's `metadata_schemas.folded` declaration now, not by a
car-shaped action — so a search stays a bare equality on
`metadata_lookup_idx`. Putting `lower()`
in the query instead would take every browse off the index — kwil has no
expression indexes. The seller's own spelling survives in the title.

**Prices are exact.** `value_number` is `NUMERIC(38,10)` and arrives as a
decimal string of the value, not as scaled units; the client parses it at the
column's scale. `formatAmount(price, { trim: true })` renders `'12750'` rather
than `'12750.0000000000'`.

**Browse hides expired listings; `get` does not.** A browse is a shop window
and an advertisement whose paid term ran out has no business in it. `get` is a
record lookup — someone following a link to a listing that ended should be
told it ended, not that it never existed.

### Changing a directory's fields means a new version

A type's fields cannot be edited once declared, so a directory that needs
another field gets a new version:

```ts
const v2 = await client.types.publishVersion('automobile-listing', {
  name: 'Automobile Listing', description: 'A car for sale.',
  initialStateName: 'active', initialStateLabel: 'Active' });

await client.types.declareFields(v2.typeId, fields);   // all of them, not just the new one
await client.types.addState(v2.typeId, sold);          // and every state but the first
```

**The new version is live as soon as `publishVersion` returns, with no fields
and one state**, so make the other calls straight after it. Who governs the
type, its fees and where they go, its expiry state and its takedown reasons are
copied. Fields and states are not.

Existing records stay on the version they were issued under. `tokens.search`
finds every version of a family; `types.versionSchema(typeId)` describes one.

### A search hit says who is selling

```ts
const [hit] = await client.tokens.search('automobile-listing', { limit: 20 });
hit.seller;           // 'Marianas Motors': the group's name, else the person's
hit.issuerPersonId;   // compare these to decide "is this mine", never the name
hit.issuerGroupId;
```

**A card needs no further read to name its seller.** Before branch#150 the
issuer was only on `tokens.get`, so naming every seller on a page meant one
detail read per card and a name per seller.

**Compare ids, not names.** Two sellers can share a display name; two people
cannot share an id. This is the same rule `tokens.get` follows.

**All three are `null` from a node without branch#150**, not an error, so a page
keeps its own fallback until the node is upgraded. `tokens.mine()` doesn't carry
them: a caller's own records need no seller name.

### Asking who may set a fee

```ts
if (await client.types.maySetFee('automobile-listing', address)) {
  const { typeId } = await client.types.current('automobile-listing');
  await client.types.setFee(typeId, 30, 2);   // the live version, 30 days, 2 credits
}
```

**Do not use `identity.holdsOffice('admin')` for this.** Founding any group
makes its founder `admin` of that group, so it is true of people the chain will
refuse. `set_type_fee` admits only the admin office of the type's governing
group, and `maySetFee` asks exactly that, of the live version. It is `false`,
not an error, for an unregistered address and for an unknown directory.

### One signing key means one transaction at a time

kwil account nonces are sequential, so two writes signed by the same key
concurrently produce `invalid nonce for account ...: got 63, expected 64`. This
is a property of the chain rather than of any client. It matters most for the
server-side `issue_credits` path in W5, where one officeholder key serves every
purchase: those writes have to be serialised.

## Reads

On-chain data is public and `SELECT` stays granted, so browse and search are
plain queries against the node rather than server-side code. See
`branch/spec/schema/examples/02-listing-queries.sql`.

Brokered fields are different: the chain returns only the custodian's name, and
the plaintext comes from the custodian's API. See
[branch-indexer](https://github.com/badger-cash/branch-indexer).

### A refused read is indistinguishable from an empty one

**An `ERROR()` raised by a view action does not cross the wire.** The node
answers a refused read with success and nothing in it:

```
no-such-family-here -> {"status":200,"data":{"result":[],"logs":""}}
```

HTTP 200, an empty result, empty logs, and no error field. The message the
action raised is gone, so no client — this SDK included — can tell a refusal
from a legitimately empty answer. Probed against a running node, not inferred.

This is why `branch`'s e2e suites read refusals from the CLI's **text** output
rather than its JSON, and it has two consequences worth holding:

- **A read action's own guards cannot protect a caller.** `type_field_values`
  refuses an unknown family by name on chain, and `types.fieldValues()` still
  resolves to an empty map. Validate a family with `types.schema()` or
  `types.current()`, which throw client-side when nothing comes back, and treat
  a read action's guard as protection for a CLI operator rather than for the app.
- **An empty result needs a second reason to be trusted.** If a grid or a filter
  set comes back empty, "the chain refused" and "there is nothing there" look
  identical, and the difference is usually a typo in a slug.

Writes are not affected: a refused transaction arrives as `ActionFailedError`
carrying `code` and `log`.

**The shape of the `RETURNS` decides whether you notice.** A refusal is always
zero rows; what differs is whether zero rows could have meant something true.

| action shape | a refusal arrives as | so |
|---|---|---|
| `RETURNS (…)` — one row | zero rows, which the action can never legitimately produce | the SDK throws, with its own message instead of the chain's |
| `RETURNS TABLE (…)` | zero rows, indistinguishable from an empty answer | the SDK resolves empty, unless an empty answer is itself impossible |

`credits.balanceOf` is the first kind: an unregistered address throws, though
`credit_balance_of returned no row` rather than
`no active key registered for 0x…`. `types.states` is the second kind and still
throws, because `create_token_type` always inserts a state, so a live family
cannot have none — zero rows can only be a refusal and the SDK says so.
`types.fieldValues` is the second kind and resolves empty, because a field with
no values yet is a legitimate answer a new directory genuinely gives.

So the rule for a new read: **ask whether zero rows could ever be the truth.**
If it could not, infer the refusal and say so. If it could, the caller needs
another way to tell — which usually means validating the family with
`types.schema()` or `types.current()` first, both of which throw.

## Development

```
npm install
npm run check     # typecheck, lint, format:check, test, build
```

Individually: `npm run typecheck`, `npm run lint`, `npm run format`,
`npm test` (`npm run test:watch` while working), `npm run build`.

`npm test` never touches the network. `npm run test:integration` runs the suite
that needs a live node; point it at one with `BRANCH_PROVIDER`, and note that
an explicitly set provider which cannot be reached is a **failure**, not a
skip. Standing a node up is documented in `E:\kwil-infra\RUNBOOK.md`.

The build emits both ESM and CommonJS. That is not hedging: the Vite front end
is ESM and the Express backend is CommonJS, and the backend needs this package
for the server-side `issue_credits` path.

**There is no CI here yet, and that is sequenced rather than forgotten.**
Decision 4 puts CI on the front end first, then on the branch node once the
site is stable. Until then `npm run check` is the gate, run by hand.

## Node 18 is a supported target

**This package runs on Node 18 or higher, and that is a commitment rather
than an accident of what happened to be installed.** Branch is going into
government infrastructure, and government infrastructure upgrades late. A
dependency that quietly needs Node 20 does not fail in CI; it fails on
someone else's server, after install, at the point where the only remedy is
"upgrade your runtime" and the answer is no.

So it is asserted, not assumed. `src/engines.test.ts` walks the whole
production tree from the lockfile -- transitive dependencies included -- and
fails, naming the package, if anything shipped declares a floor above Node
18. The risk is never the dependency chosen deliberately. It is the third one
down that a chosen dependency pulled in.

**Dev dependencies are exempt, and that exemption is what makes the floor
affordable.** ESLint 10, TypeScript 6 and Vitest 4 have all left Node 18
behind, so the toolchain here is held one major back -- ESLint 9, TypeScript
5, Vitest 3. None of it reaches anyone who installs the package. What a
contributor needs to run the linter and what a consumer needs to run the SDK
are different questions, and only the second one is a promise.

Contributing does want Node **18.18+** rather than plain 18.0: several ESLint
packages set their floor there. Consumers are unaffected.

Two consequences worth keeping in view:

- The pins are floors, not ceilings. Every one of them declares support well
  past 18, so running the toolchain on Node 20, 22 or 24 works today. Holding
  18 costs nothing in the other direction.
- Node 18 left upstream support in April 2025. Security patches for the
  runtime are somebody's problem regardless, and supporting it here does not
  make that go away -- it means deployments stuck on 18 get a working SDK
  rather than an install error.

## License

MIT
