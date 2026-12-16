import { METADATA_NUMERIC_SCALE, roundToWholeCredits, toAmount, toUnits } from './amount.js';
import { boolArray, intArray, intType, numeric, textArray } from './client.js';
import { asQueryInt, asText, decimalText } from './coerce.js';
import { BranchError } from './errors.js';

import type { CreditAmount } from './amount.js';
import type { BranchClient } from './client.js';
import type { TextFacet } from './tokens.js';

/*
  WHAT A TYPE DECLARES: the keystone of badger-cash/branch-sdk-js#46.

  `tokens.ts` stopped this package knowing what a car is, but a caller still has
  to know which identifiers exist to search or mint. Without a way to ASK, every
  consumer re-hardcodes exactly what the SDK just stopped hardcoding, and the
  problem moves rather than goes away.

  This is the asking. A directory's filter chrome becomes GENERATED from what the
  chain says the type declares, which is what makes adding a directory
  configuration rather than a sixth front end
  (badger-cash/island-nook-directory-45#187).

  NAMED tokenTypes.ts RATHER THAN types.ts. The client is `client.types`, which
  follows this package's one-file-per-client convention, but a file called
  `types.ts` in a TypeScript project reads as "shared type aliases" and someone
  would eventually put them here.

  THE NODE ALREADY MERGES SHARED DECLARATIONS, so this does not. A field declared
  at `token_type_id IS NULL` applies to every type, and a type-scoped declaration
  of the same identifier takes precedence -- `token_type_schema` applies that rule
  in SQL with a correlated NOT EXISTS. Re-applying it here would be a second
  implementation of a precedence rule that the chain's own comment warns is
  already stated in three places.
*/

/** Mirrors `metadata_schemas_datatype_vocab`. */
export type FieldDatatype = 'text' | 'number' | 'boolean' | 'datetime' | 'json' | 'uri';

/**
 * Mirrors `metadata_schemas_scope_vocab`.
 *
 * `'class'` is spelled the old way on purpose: it is a VALUE in existing rows
 * rather than an identifier, so #56's rename left it alone. `'type_active'`
 * means unique among records of this type whose current state is not terminal --
 * the "unique among ACTIVE listings" rule that the other three cannot express.
 */
export type FieldUniqueScope = 'none' | 'class' | 'global' | 'type_active';

/** One declared field of a type, as the chain describes it. */
export interface DeclaredField {
  identifier: string;
  datatype: FieldDatatype;
  /** Human-readable, and the translation key a generated filter should use. */
  label: string;
  required: boolean;
  /**
   * Whether this field is brokered.
   *
   * A brokered field is stored as an HMAC plus a named custodian, never as a
   * value. A generated page must render it as "ask the custodian" rather than as
   * a blank, because a blank looks like missing data when it is a commitment.
   */
  requiresCustodian: boolean;
  uniqueScope: FieldUniqueScope;
  /** The custodian named on the DECLARATION, which may name one without brokering. */
  custodianGroupId: number | null;
  custodianPersonId: number | null;
}

/**
 * One duration a type sells, and what it costs.
 *
 * ADDRESSED BY TYPE, NOT BY THE LISTINGS CLIENT. Each directory sets its own
 * price to publish, and Government is curated rather than sold at all — so
 * "what does it cost to publish here" must be a question every type can answer,
 * not one only the automobile directory can ask.
 *
 * The rate is a metadata row on the type — `fee_30d`, `fee_180d` — precisely so
 * the admin office can reprice by transaction instead of by redeploy. A client
 * that hardcodes "30 days costs 1 credit" shows the wrong price the day after a
 * repricing, and the ledger is the only thing that would disagree with it.
 */
export interface FeeTier {
  /** Days the record stays active. `mint_token` takes this as `$duration_days`. */
  readonly durationDays: number;
  /**
   * The charge in WHOLE CREDITS, as the chain computes it.
   *
   * SCALE 0, NOT 10, and the difference is the whole reason this is not a bare
   * read of the column. The stored rate is `NUMERIC(38,10)` but `listing_fee`
   * returns `NUMERIC(78,0)`, and the ledger it is charged against has scale 0.
   * Handing back the scale-10 figure produces `units` a thousand million times
   * larger than a balance's, and the comparison then passes on an empty account.
   *
   * That rounding was dropped once during the move to view actions and the fee
   * tests caught it, which is why it is spelled out here.
   */
  readonly fee: CreditAmount;
}

/**
 * What somebody may still publish free. The counts are shared by every family
 * the same organization governs, so publishing in one lowers the others.
 */
export interface FreeQuota {
  /** The one term that is free. Any other is charged as `feeTiers` says. */
  readonly durationDays: number;
  readonly perDay: number;
  readonly perMonth: number;
  /** In the last 24 hours, and never more than the month still allows. */
  readonly leftToday: number;
  /** In the last 30 days. */
  readonly leftThisMonth: number;
}

/**
 * One option a generated filter can offer for a field.
 *
 * badger-cash/branch-sdk-js#70.
 */
export interface FacetOption {
  /**
   * The stored value, AND THE NEEDLE A FILTER SENDS BACK -- which is why it is
   * handed over exactly as the chain holds it.
   *
   * A folded field is stored lowercase, so `make` yields `toyota` and not
   * `Toyota`. Title-casing it for display is the caller's business; sending the
   * prettified form back as a search needle would match nothing.
   */
  readonly value: string;
  /** How many live records carry it. A count, not a ledger amount. */
  readonly count: number;
}

/**
 * One state a type version declares.
 *
 * badger-cash/branch-sdk-js#76.
 */
export interface TypeState {
  /** Canonical lowercase, and what `close_token` and `moderate_token` take. */
  readonly name: string;
  readonly label: string;
  /**
   * Whether this state ends a record's life.
   *
   * THE FIELD A GENERIC PAGE NEEDS, because it tells an ending from a live
   * state without the client knowing either word. Offer the non-terminal ones
   * as transitions; label the terminal ones as outcomes.
   */
  readonly isTerminal: boolean;
  /** The declared lifecycle position. Rows arrive in this order. */
  readonly ordinal: number;
  /**
   * Where issuance lands.
   *
   * Derived on chain from `ordinal = 1`, which is a CONVENTION the creation
   * path establishes rather than a constraint the schema enforces. Surfaced so
   * no client carries that rule.
   */
  readonly isInitial: boolean;
}

/**
 * How many distinct values a field may have and still be offered as a select.
 *
 * A judgement about dropdowns rather than about data: past about this many, a
 * select stops being a way to narrow anything and a text input is the better
 * control. Overridable per call, and the chain enforces its own ceiling of 500.
 */
const DEFAULT_MAX_FACET_VALUES = 50;

/** Which version of a family is live, and what it is called. */
export interface TypeVersion {
  typeId: number;
  typeSlug: string;
  typeVersion: number;
  name: string;
}

export interface TypeSchema extends TypeVersion {
  /** Ordered by identifier, as the action returns them. */
  fields: DeclaredField[];
}

interface VersionRow {
  type_id: unknown;
  type_version: unknown;
  type_slug: unknown;
  name: unknown;
}

interface FieldRow {
  identifier: unknown;
  datatype: unknown;
  label: unknown;
  required: unknown;
  requires_custodian: unknown;
  unique_scope: unknown;
  custodian_group_id: unknown;
  custodian_person_id: unknown;
}

/** An INT8 action parameter from either representation a caller holds. */
const idOf = (value: bigint | number): number =>
  asQueryInt(typeof value === 'bigint' ? value : BigInt(value));

function toDatatype(value: unknown): FieldDatatype {
  if (
    value === 'text' ||
    value === 'number' ||
    value === 'boolean' ||
    value === 'datetime' ||
    value === 'json' ||
    value === 'uri'
  ) {
    return value;
  }
  throw new BranchError(`unrecognised field datatype ${JSON.stringify(value)}`);
}

function toUniqueScope(value: unknown): FieldUniqueScope {
  if (value === 'none' || value === 'class' || value === 'global' || value === 'type_active') {
    return value;
  }
  throw new BranchError(`unrecognised unique scope ${JSON.stringify(value)}`);
}

const toIdOrNull = (value: unknown): number | null =>
  value === null || value === undefined ? null : asQueryInt(toUnits(value, 'custodian id'));

function fieldFrom(row: FieldRow): DeclaredField {
  return {
    identifier: asText(row.identifier, 'identifier'),
    datatype: toDatatype(row.datatype),
    label: asText(row.label, 'label'),
    required: Boolean(row.required),
    requiresCustodian: Boolean(row.requires_custodian),
    uniqueScope: toUniqueScope(row.unique_scope),
    custodianGroupId: toIdOrNull(row.custodian_group_id),
    custodianPersonId: toIdOrNull(row.custodian_person_id),
  };
}

/*
  DECLARING A DIRECTORY -- badger-cash/branch-sdk-js#67.

  Everything above reads a type. These create one, which is what makes a second
  directory configuration in a consuming application rather than a script in the
  node repository (badger-cash/island-nook-directory-45#186).

  `create_token_type` RETURNS NO ID. `branch/scripts/seed-cars.sh` reads it back
  with a SELECT on `token_types`; a consumer of this package never SELECTs a chain
  table, so `create` resolves it through `current()` instead -- which also means
  the id you get is the one `live_slug` resolves to, rather than whatever a raw
  query happened to return.
*/

/** What a token type is, at the moment it is created. */
export interface CreateTypeInput {
  /** Canonical lowercase. Becomes the family's `live_slug`. */
  slug: string;
  name: string;
  description: string;
  /**
   * The office that may change this type's own configuration.
   *
   * Null leaves it with the creating organization's admin office, which is what
   * a directory normally wants.
   */
  governingRoleId?: number | null;
  /** The office `moderate_token` requires. Null means nobody can take a record down. */
  moderatingRoleId?: number | null;
  /**
   * Who may issue a record.
   *
   * `'office'` is the default on chain and the one Government needs -- an issue
   * with no signing office is refused by CHECK. A classified directory wants
   * `'person'` or `'either'`.
   */
  issuerKind: 'office' | 'person' | 'either';
  isFungible?: boolean;
  transferable?: boolean;
  visibility?: string;
  /** The state a new record starts in. A type must have at least one. */
  initialStateName: string;
  initialStateLabel: string;
  /** How issuing is paid for, e.g. `'fee'`. */
  mintPolicy: string;
}

/** What a new version of a type may change. Everything else is copied from the current one. */
export interface PublishVersionInput {
  name: string;
  description: string;
  /** The state a new record starts in. No state is carried over, so add the others again. */
  initialStateName: string;
  initialStateLabel: string;
}

/** One field a type declares. */
export interface DeclareFieldInput {
  identifier: string;
  datatype: FieldDatatype;
  label: string;
  required?: boolean;
  uniqueScope?: FieldUniqueScope;
  /** Brokered: the chain stores an HMAC and a custodian, never a value. */
  brokered?: boolean;
  /** The custodian for this field. Required when brokered; allowed without it. */
  custodianGroupId?: number | null;
  /**
   * Whether a text value is stored lowercased.
   *
   * DECLARE IT OR FILTERS SILENTLY MATCH NOTHING. `make` and `model` fold so a
   * filter is a bare equality on the lookup index; `location` and `description`
   * do not. This was an unwritten convention inside one directory's bespoke write
   * action before badger-cash/branch#56 made it data, which meant a directory
   * whose author did not know it got filters that matched nothing and errored
   * nowhere.
   */
  folded?: boolean;
}

/** One state in a type's lifecycle vocabulary. */
export interface AddStateInput {
  name: string;
  label: string;
  /** Lower sorts first. `mint_token` resolves the lowest non-terminal when handed a null state. */
  ordinal: number;
  /** Terminal states are excluded from `search_tokens` and end a record's life. */
  isTerminal: boolean;
}

export class TypesClient {
  constructor(private readonly client: BranchClient) {}

  /**
   * The live version of a family.
   *
   * NOTHING IS CACHED HERE, deliberately, and that settles
   * badger-cash/branch-sdk-js#44. `listings.ts` caches one type id for the
   * client's lifetime, which pins a page to whichever version was live when it
   * loaded. A schema is fetched once per page render rather than once per card,
   * so the call is cheap and the staleness is not worth buying.
   */
  async current(family: string): Promise<TypeVersion> {
    const rows = await this.client.readPublic<VersionRow>('current_type_version', {
      $family: family,
    });
    const row = rows[0];
    if (row === undefined) {
      throw new BranchError(`no live token type for the family ${JSON.stringify(family)}`);
    }
    return {
      typeId: asQueryInt(toUnits(row.type_id, 'type_id')),
      typeVersion: asQueryInt(toUnits(row.type_version, 'type_version')),
      typeSlug: asText(row.type_slug, 'type_slug'),
      name: asText(row.name, 'name'),
    };
  }

  /**
   * What a family's live version declares.
   *
   * TWO CALLS, AND THE SECOND IS NOT A ROUND TRIP WORTH REMOVING.
   * `token_type_schema` resolves the slug internally but returns only the
   * declarations -- no id and no version number -- and a caller needs the id to
   * mint and the version to pin. So the version is fetched alongside.
   *
   * This is a once-per-page cost rather than a per-record one, which is the
   * distinction that mattered in #49: there, four round trips per GRID were the
   * whole of a slowdown. A schema is fetched once and reused for every card.
   */
  async schema(family: string): Promise<TypeSchema> {
    const [version, rows] = await Promise.all([
      this.current(family),
      this.client.readPublic<FieldRow>('token_type_schema', { $type_slug: family }),
    ]);
    return { ...version, fields: rows.map(fieldFrom) };
  }

  /**
   * What ONE version declares, by type id.
   *
   * `schema()` answers for whichever version is current, which is the right
   * default and the wrong answer for a client holding an older record: handing
   * it the current ABI would tell it a field exists that the record cannot have,
   * or hide one it does. `get_token` returns the record's own `type_id`, so this
   * takes that.
   */
  async versionSchema(typeId: bigint | number): Promise<DeclaredField[]> {
    const id = typeof typeId === 'bigint' ? typeId : BigInt(typeId);
    const rows = await this.client.readPublic<FieldRow>('token_version_schema', {
      $type_id: asQueryInt(id),
    });
    return rows.map(fieldFrom);
  }

  /**
   * What values a family's live records actually carry, for the fields asked about.
   *
   * WHERE A GENERATED SELECT GETS ITS OPTIONS. `schema()` says a field is text
   * and therefore wants a select; nothing in a declaration says what belongs in
   * one. `badger-cash/branch#128` settled that by reading the options off the
   * stored data, so they cannot drift from it -- they are it.
   *
   * AN ABSENT KEY IS THE ANSWER, NOT A GAP, and this is the one thing a caller
   * has to get right. The chain returns nothing at all for a field with more
   * distinct values than `maxValues`, which means "too many to be a dropdown --
   * render a text input". `bodystyle` has eight values; `location` has about as
   * many as there are listings, and a select of two thousand locations is not a
   * filter. So the control follows the data rather than an author's guess about
   * it.
   *
   * A field is therefore either present with at least one option, or absent. It
   * is never present and empty, and treating absent as "no values yet" gets both
   * cases backwards: an empty select for `location`, a text input for nothing.
   *
   * The whole value set is withheld rather than truncated, deliberately: a
   * half-populated dropdown is worse than a text box, because every option in it
   * works and the missing ones read as records that do not exist.
   *
   * FIELDS THAT CANNOT BE FACETED SIMPLY DO NOT APPEAR -- a number, a boolean, a
   * json field, and a brokered one, which holds an HMAC and no cleartext. None
   * of them is named or excluded anywhere; they have no public text value to
   * group, so they fall out. Asking about them is harmless.
   *
   * MANY FIELDS IN ONE CALL, and a filter set should use one call. Six separate
   * ones would be the per-item round trip badger-cash/branch-sdk-js#49 removed
   * from the grid, relocated to the sidebar, where it is no more affordable.
   *
   * No identifiers means no round trip, as with `tokens.fields()`.
   *
   * AN UNKNOWN FAMILY COMES BACK EMPTY RATHER THAN THROWING, and that is a
   * property of the transport rather than a choice made here. The action refuses
   * an unknown family by name on chain, but a view action's `ERROR()` does not
   * cross the wire -- the node answers `status 200` with no rows, no logs and no
   * error field -- so a refusal and an empty answer are the same bytes. Validate
   * the family with `schema()` or `current()`, which throw client-side when
   * nothing comes back. See the README.
   */
  async fieldValues(
    family: string,
    identifiers: readonly string[],
    options: {
      maxValues?: number;
      typeVersion?: number;
      /**
       * Only count values on records that already match these.
       *
       * A DEPENDENT FACET -- "which models does this make actually have".
       * badger-cash/branch#133. Without it this action answers each identifier
       * independently, so a buyer who picks a make is offered models no car of
       * that make has, and picking one returns an empty grid.
       *
       * Spelled as `tokens.search` spells a needle, so the two filtering
       * surfaces agree. Omitted means unnarrowed, which is what every caller
       * before #73 gets.
       */
      narrowBy?: readonly TextFacet[];
    } = {}
  ): Promise<Map<string, FacetOption[]>> {
    const byField = new Map<string, FacetOption[]>();
    if (identifiers.length === 0) return byField;

    /*
      PAIRED BY POSITION, and the action refuses unequal lengths rather than
      quietly dropping the last needle -- which would return MORE than was asked
      for, and read as the filter not working rather than as a bad call.

      VALUES GO AS DECLARED. The node folds each needle according to the field's
      own declaration: `make` is folded so `TOYOTA` matches, `location` is not so
      `garapan` must not. Folding here is redundant for the first and WRONG for
      the second.
    */
    const narrowing = options.narrowBy ?? [];
    const keys = narrowing.map((facet) => facet.identifier);
    const values = narrowing.map((facet) => facet.value);

    const rows = await this.client.readPublic<{
      identifier: unknown;
      value_text: unknown;
      n: unknown;
    }>('type_field_values', {
      $type_slug: family,
      $identifiers: [...identifiers],
      $max_values: options.maxValues ?? DEFAULT_MAX_FACET_VALUES,
      // Nullable, and passed the way search_tokens passes its own: null is
      // "whichever version each record is", not "version zero".
      $type_version: options.typeVersion ?? null,
      // An empty array infers to null[] and is refused, so no narrowing is sent
      // as null -- which the action reads as no narrowing.
      $text_keys: keys.length > 0 ? keys : null,
      $text_values: values.length > 0 ? values : null,
    });

    for (const row of rows) {
      const identifier = asText(row.identifier, 'identifier');
      const option: FacetOption = {
        value: asText(row.value_text, 'value_text'),
        // A COUNT, SO A NUMBER. Amount discipline is for ledger figures; this is
        // how many records carry a value, and it crosses as a checked INT8.
        count: Number(asQueryInt(BigInt(String(row.n)))),
      };
      const existing = byField.get(identifier);
      if (existing === undefined) {
        byField.set(identifier, [option]);
      } else {
        existing.push(option);
      }
    }

    return byField;
  }

  /**
   * The durations a type sells, cheapest first.
   *
   * UNSIGNED, so a seller can be shown what publishing costs before they have
   * signed anything.
   *
   * THE IDENTIFIER GRAMMAR LIVES HERE AND THAT IS DELIBERATE. `fee_identifier`
   * on chain builds `'fee_' || days || 'd'` but is `PRIVATE VIEW`, so a client
   * cannot call it; the regex below is its inverse and a regex is the right tool
   * for that. It says exactly what a tier identifier is rather than matching
   * with LIKE — `_` is a single-character wildcard, so the obvious `fee_%d` also
   * matches `feeXd`. A row that does not parse is skipped rather than guessed at.
   *
   * A TYPE WITH NO FEE RETURNS AN EMPTY ARRAY, which is not the same as a fee of
   * zero. Government is curated rather than sold, so "no tiers" is the honest
   * answer and a caller must be able to tell it from "free".
   */
  async feeTiers(family: string): Promise<FeeTier[]> {
    const rows = await this.client.readPublic<{ identifier: unknown; fee: unknown }>(
      'type_fee_tiers',
      { $type_slug: family }
    );

    const tiers: FeeTier[] = [];
    for (const row of rows) {
      const identifier = typeof row.identifier === 'string' ? row.identifier : '';
      const match = /^fee_(\d+)d$/.exec(identifier);
      if (!match) continue;
      tiers.push({
        durationDays: Number(match[1]),
        fee: roundToWholeCredits(toAmount(row.fee, METADATA_NUMERIC_SCALE, identifier), identifier),
      });
    }
    tiers.sort((a, b) => a.durationDays - b.durationDays);
    return tiers;
  }

  /**
   * How many more records an address may publish free, or null for none.
   *
   * UNSIGNED, like `feeTiers`, and advisory: the chain decides again at the mint,
   * so a count that went stale while a form was open costs the fee, not an error.
   *
   * NULL covers a family with no allowance and an address outside the group it is
   * for. An allowance that is used up is not null; it has `leftToday` 0.
   */
  async freeQuota(family: string, address: string): Promise<FreeQuota | null> {
    const rows = await this.client.readPublic<Record<string, unknown>>('free_quota_of', {
      $address: address,
      $type_slug: family,
    });
    const row = rows[0];
    if (!row) throw new BranchError('free_quota_of returned no row');
    const count = (column: string) => Number(toUnits(row[column], column));
    if (count('duration_days') === 0) return null;
    return {
      durationDays: count('duration_days'),
      perDay: count('per_day'),
      perMonth: count('per_month'),
      leftToday: count('left_today'),
      leftThisMonth: count('left_this_month'),
    };
  }

  /**
   * Set what publishing costs for a given duration.
   *
   * A DIFFERENT OFFICE FROM MODERATION, and the chain separates them: this needs
   * the governing organization's admin office, while `moderate_token` needs the
   * type's `burning_role_id`. Taking a record down and changing what records cost
   * are not the same authority, so a UI treating "holds an office" as one thing
   * will offer this to somebody the node refuses.
   *
   * TAKES A TYPE ID, not a slug, because a reprice must land on a specific
   * version rather than on whichever is live when the transaction arrives.
   */
  /**
   * The state vocabulary a type version declares, in lifecycle order.
   *
   * WHY THIS IS NOT A CONVENIENCE. `close_token` and `moderate_token` take a
   * state NAME, and nothing public listed the names. So a directory added by
   * definition alone was browsable (island-nook#187) and NOT ACTIONABLE: only
   * an application shipping that directory's definition file could know what to
   * offer a seller wanting to withdraw, or a moderator wanting to act. Needs
   * branch#139.
   *
   * BY FAMILY AND VERSION, because a client holding a record has its slug and
   * version from `get_token` and should not need a third lookup to act on it.
   * Omitting the version means the live one, resolved HERE: handed a null
   * version the chain lists every version's states together, so a family with
   * two versions answers with 'active' twice.
   *
   * AN UNKNOWN FAMILY THROWS, BUT NOT BECAUSE THE CHAIN SAID SO. The action
   * refuses by name; a view action's `ERROR()` does not cross the wire, so the
   * refusal arrives as zero rows. This treats zero rows as the refusal it must
   * be -- `create_token_type` always inserts a state, so a live family cannot
   * have none -- and throws with the likely cause rather than handing back an
   * empty list that reads as "this directory has no lifecycle".
   *
   * That inference is available here and is NOT available to `fieldValues`,
   * where an empty answer is legitimate. The difference is whether zero rows
   * can mean something true. See the README.
   */
  async states(family: string, typeVersion?: number): Promise<TypeState[]> {
    const version = typeVersion ?? (await this.current(family)).typeVersion;
    const rows = await this.client.readPublic<{
      state_name: unknown;
      label: unknown;
      is_terminal: unknown;
      ordinal: unknown;
      is_initial: unknown;
    }>('type_states', {
      $type_slug: family,
      $type_version: version,
    });
    if (rows.length === 0) {
      throw new BranchError(
        `no states for '${family}' v${String(version)}` +
          ' -- a live type always declares at least one, so the family or version is' +
          " probably unknown. The chain's own message cannot reach a client: a view" +
          " action's ERROR() does not cross the wire."
      );
    }
    return rows.map((row) => ({
      name: asText(row.state_name, 'state_name'),
      label: asText(row.label, 'label'),
      isTerminal: row.is_terminal === true,
      // INT8, so a checked number rather than a bigint: an ordinal is a
      // position in a list, not a ledger amount.
      ordinal: Number(asQueryInt(BigInt(String(row.ordinal)))),
      isInitial: row.is_initial === true,
    }));
  }

  /**
   * Whether an address may take a record of this type down.
   *
   * badger-cash/branch#142. `moderate_token` reads authority from the TYPE --
   * `burning_role_id` -- and no public action returned it, so a client could ask
   * whether someone held a role it could not name. The chain answers the
   * question instead of exposing the id, which keeps the appointment rule and
   * the address normalisation there rather than in every caller.
   *
   * SO THERE IS NOTHING TO INTERPRET HERE. This passes a bool through.
   *
   * FALSE RATHER THAN A THROW for an address nobody registered, deliberately
   * unlike `credits.balanceOf`. There "nobody" and "a balance of zero" are
   * different answers worth telling apart; here they are the same answer -- an
   * unregistered address may not moderate, and neither may a registered one
   * holding no office. A page asking "show the control?" wants one bool, not a
   * try/catch.
   *
   * The address goes as given: the action folds it with `lower()`.
   */
  async mayModerate(family: string, address: string): Promise<boolean> {
    const rows = await this.client.readPublic<{ result: unknown }>('may_moderate', {
      $type_slug: family,
      $address: address,
    });
    const row = rows[0];
    if (!row) {
      throw new BranchError('may_moderate returned no row');
    }
    return row.result === true;
  }

  /**
   * The codes a takedown of this family may cite.
   *
   * badger-cash/branch#144 made a takedown reason a code from a declared
   * vocabulary rather than free text, because the reason lands in
   * `token_events.note` -- permanent, replicated to every validator, readable
   * without authentication -- and free text let a moderator publish a third
   * party's name and an unproven allegation there forever.
   *
   * THE DELIMITED STRING STOPS HERE. The action returns the vocabulary as
   * stored, `,duplicate,misleading,spam,`, sentinels included. That shape exists
   * for a reason on chain -- membership is `LIKE '%,' || code || ',%'`, and the
   * leading and trailing commas are what stop `spam` matching a declared
   * `spam-ish` -- and no caller should ever see it. A consumer splitting it
   * itself would have to know about the sentinels, would produce two empty
   * members if it forgot, and would be reimplementing a detail the chain may
   * change.
   *
   * AN EMPTY ARRAY MEANS MODERATION IS NOT AVAILABLE YET, which is a real answer
   * rather than a failure: `moderate_token` refuses outright for a type that has
   * declared no vocabulary, because falling back to free text for an
   * unconfigured type would reopen the hole for every new directory. A page
   * should say so rather than render an empty select.
   */
  async moderationReasons(family: string, typeVersion?: number): Promise<string[]> {
    const rows = await this.client.readPublic<{ codes: unknown }>('type_moderation_reasons', {
      $type_slug: family,
      $type_version: typeVersion ?? null,
    });
    /*
      ZERO ROWS AND A ROW HOLDING NULL ARE DIFFERENT ANSWERS, and this action
      makes them distinguishable where most do not.
      
      It is single-row -- `RETURNS (codes TEXT)` -- so it always returns one row
      unless it refused. A refusal's `ERROR()` does not cross the wire and
      arrives as zero rows, which for a single-row action can mean nothing else.
      A row holding NULL is the type genuinely having declared no vocabulary.
      
      So: no row throws, and a null value is an empty list. Collapsing them --
      which is what this did first -- turned a typo'd family into "moderation is
      not available", which is a sentence a page would show a moderator about a
      directory that does not exist. See the README on asking whether zero rows
      could ever be the truth.
    */
    const row = rows[0];
    if (!row) {
      throw new BranchError(
        `no moderation vocabulary row for '${family}' -- a single-row action returns` +
          " one unless it refused, and the chain's own message cannot reach a client:" +
          " a view action's ERROR() does not cross the wire. The family is probably" +
          ' unknown.'
      );
    }
    const raw = row.codes;
    if (raw === null || raw === undefined || raw === '') return [];
    /*
      `filter(Boolean)` is not decoration: the sentinels make the first and last
      split members empty strings, and a vocabulary containing '' would render a
      blank option that refuses when chosen.
    */
    return asText(raw, 'codes')
      .split(',')
      .filter((code) => code !== '');
  }

  /**
   * Declare the codes a takedown of this type may cite.
   *
   * FOR THE RUNNER, not the application. `scripts/directories/apply.mjs` builds
   * a directory from a JSON definition, and the vocabulary belongs there beside
   * the states and the fee terms -- it is gated on the governing group's admin
   * office, so it signs with the operator key like the rest of that script.
   *
   * REPLACES THE WHOLE SET. A vocabulary is a list, and an administrator editing
   * one thinks in the list they want rather than the diff.
   *
   * CODES ARE LOWERCASE LETTERS, DIGITS AND HYPHENS -- no underscore. Not
   * pre-validated here, because duplicating the rule means two places to get it
   * wrong, but worth knowing why the chain refuses one: `_` is a
   * single-character wildcard in the `LIKE` membership test, so a stored
   * `foo_bar` would match a cited `fooXbar` and the vocabulary would admit words
   * nobody declared.
   *
   * THE LIST IS THE CLIENT'S TO SUPPLY. Scope exclusion #1 of PS 26-3155 gives
   * Pacific Pact the moderation rules; this is the mechanism that implements
   * whatever they supply.
   */
  async setModerationReasons(typeId: bigint | number, codes: readonly string[]): Promise<string> {
    return await this.client.write(
      'set_type_moderation_reasons',
      { $type_id: idOf(typeId), $codes: [...codes] },
      { $type_id: intType }
    );
  }

  async setFee(
    typeId: bigint | number,
    durationDays: bigint | number,
    fee: string | number
  ): Promise<string> {
    return await this.client.write(
      'set_type_fee',
      {
        $type_id: asQueryInt(typeof typeId === 'bigint' ? typeId : BigInt(typeId)),
        $duration_days: asQueryInt(
          typeof durationDays === 'bigint' ? durationDays : BigInt(durationDays)
        ),
        $fee: decimalText(fee, 'fee'),
      },
      // Nothing infers to NUMERIC.
      { $fee: numeric(38, 10) }
    );
  }

  /**
   * Create a token type: a directory.
   *
   * RESOLVES THE ID THROUGH `current()`, because `create_token_type` returns
   * nothing and a consumer of this package never SELECTs a chain table.
   *
   * Requires the `create_token_type` permission, which the operating
   * organization's admin office holds.
   */
  async create(input: CreateTypeInput): Promise<TypeVersion> {
    await this.client.write(
      'create_token_type',
      {
        $slug: input.slug,
        $name: input.name,
        $description: input.description,
        $governing_role_id: input.governingRoleId ?? null,
        $moderating_role_id: input.moderatingRoleId ?? null,
        $issuer_kind: input.issuerKind,
        $is_fungible: input.isFungible ?? false,
        $transferable: input.transferable ?? false,
        $visibility: input.visibility ?? 'public',
        $initial_state_name: input.initialStateName,
        $initial_state_label: input.initialStateLabel,
        $mint_policy: input.mintPolicy,
      },
      // An INT8 that may be null still needs its type declared; nothing infers.
      { $governing_role_id: intType, $moderating_role_id: intType }
    );
    return await this.current(input.slug);
  }

  /**
   * Publish a new version of a type, which is how its fields change.
   *
   * THE NEW VERSION IS LIVE AT ONCE AND DECLARES NOTHING. From this call until
   * `declareFields` and `addState` have run against the returned `typeId`,
   * `schema(family)` describes a directory with no fields of its own and one
   * state, so run them straight after.
   *
   * COPIED: who governs and issues the type, its mint policy, its visibility,
   * its fees and where they go, its expiry state and its takedown reasons.
   * NOT COPIED: fields and states.
   *
   * Existing records keep the version they were issued under. `search` finds
   * every version of a family; `versionSchema` describes one of them.
   *
   * Takes the family, not a type id: the chain always supersedes the current
   * version whichever one it is handed. Requires the governing group's admin
   * office, and costs what creating a type costs.
   */
  async publishVersion(family: string, input: PublishVersionInput): Promise<TypeVersion> {
    const { typeId } = await this.current(family);
    await this.client.write('create_type_version', {
      $type_id: typeId,
      $name: input.name,
      $description: input.description,
      $initial_state_name: input.initialStateName,
      $initial_state_label: input.initialStateLabel,
    });
    return await this.current(family);
  }

  /** Add a state to a type's vocabulary. */
  async addState(typeId: bigint | number, state: AddStateInput): Promise<string> {
    return await this.client.write(
      'add_type_state',
      {
        $type_id: idOf(typeId),
        $name: state.name,
        $label: state.label,
        // `token_type_states.ordinal` is INT4, but an action signature CANNOT say
        // INT4 -- it declares INT8 and casts (branch, gotcha 5).
        $ordinal: state.ordinal,
        $is_terminal: state.isTerminal,
      },
      { $ordinal: intType }
    );
  }

  /**
   * Declare a type's fields, in one transaction.
   *
   * NINE PARALLEL ARRAYS, which is the action's shape: `declare_type_fields`
   * takes identifiers, datatypes, labels, required, unique scopes, brokered
   * flags, custodian groups and folded flags, matched by position. Every one is
   * type-declared, because nothing infers and an empty array infers to `null[]`.
   *
   * ONE TRANSACTION FOR ALL OF THEM, deliberately: twenty fields declared
   * separately would be twenty transactions and the officeholder key can sign
   * only one at a time (#11).
   */
  async declareFields(
    typeId: bigint | number,
    fields: readonly DeclareFieldInput[]
  ): Promise<string> {
    if (fields.length === 0) {
      throw new BranchError('declareFields needs at least one field');
    }
    return await this.client.write(
      'declare_type_fields',
      {
        $type_id: idOf(typeId),
        $identifiers: fields.map((f) => f.identifier),
        $datatypes: fields.map((f) => f.datatype),
        $labels: fields.map((f) => f.label),
        $required: fields.map((f) => f.required ?? false),
        $unique_scopes: fields.map((f) => f.uniqueScope ?? 'none'),
        $brokered: fields.map((f) => f.brokered ?? false),
        $custodian_groups: fields.map((f) =>
          f.custodianGroupId === undefined || f.custodianGroupId === null
            ? null
            : asQueryInt(BigInt(f.custodianGroupId))
        ),
        $folded: fields.map((f) => f.folded ?? false),
      },
      {
        $identifiers: textArray,
        $datatypes: textArray,
        $labels: textArray,
        $required: boolArray,
        $unique_scopes: textArray,
        $brokered: boolArray,
        $custodian_groups: intArray,
        $folded: boolArray,
      }
    );
  }

  /**
   * Attach a validation rule, or a brokered field's structure template.
   *
   * TWO MEANINGS, ONE COLUMN. For an ordinary field this is a validation rule.
   * For a brokered one it is the STRUCTURE TEMPLATE of the plaintext the
   * custodian holds — and the on-chain value is an HMAC over that structure, so
   * a template must never be redefined in place. Version it and re-hash, or every
   * existing commitment silently stops verifying.
   *
   * NOTHING ENFORCES A VALIDATION RULE ON WRITE today. It is declarative
   * metadata, which makes it a UI hint rather than a constraint.
   */
  async setFieldValidation(
    typeId: bigint | number,
    identifier: string,
    validation: string
  ): Promise<string> {
    return await this.client.write('set_field_validation', {
      $type_id: idOf(typeId),
      $identifier: identifier,
      $validation: validation,
    });
  }

  /**
   * Name the state a lapsed record moves to.
   *
   * `expire_token` reads this rather than taking a state, so which state means
   * "expired" is configuration on the type instead of a caller's choice.
   */
  /**
   * Which state a lapsed record moves to, if the type names one.
   *
   * THE COUNTERPART TO `setExpiryState`, which has existed without a reader --
   * `type_expiry_state` is PUBLIC VIEW on chain and nothing here called it.
   *
   * WHY A GENERIC PAGE NEEDS IT. `close_token` moves a record INTO a terminal
   * state, so the transitions to offer a seller are the type's terminal states.
   * The expiry state is terminal too, and is NOT one of them: it belongs to the
   * permissionless sweep, not to a seller. Without this read a generated page
   * offers "mark as expired" beside "mark as sold", which is a transition
   * nobody should take and the chain would allow.
   *
   * NULL WHEN THE TYPE NAMES NONE, which is a real answer: a directory whose
   * records never lapse has no expiry state, and that is different from one
   * whose expiry state could not be read.
   */
  async expiryState(typeId: bigint | number): Promise<string | null> {
    const rows = await this.client.readPublic<{ state_name: unknown }>('type_expiry_state', {
      $type_id: idOf(typeId),
    });
    const row = rows[0];
    if (!row || row.state_name === null || row.state_name === undefined) return null;
    return asText(row.state_name, 'state_name');
  }

  async setExpiryState(typeId: bigint | number, stateName: string): Promise<string> {
    return await this.client.write('set_type_expiry_state', {
      $type_id: idOf(typeId),
      $state_name: stateName,
    });
  }

  /**
   * The holder this type's fees go to: the latest nomination, or null.
   *
   * badger-cash/branch#145 made `type_fee_holder` PUBLIC VIEW. Before that a
   * client could not ask, so the directory runner could not tell whether a
   * definition's fee holder was already nominated. Nominations are append-only,
   * so writing one on every run instead would add a row every run.
   *
   * NULL WHEN NONE IS NOMINATED, which is a real answer: an unpriced type needs
   * no holder, and the chain refuses a priced mint without one.
   */
  async feeHolder(typeId: bigint | number): Promise<number | null> {
    const rows = await this.client.readPublic<{ holder_id: unknown }>('type_fee_holder', {
      $type_id: idOf(typeId),
    });
    const value = rows[0]?.holder_id;
    if (value === null || value === undefined) return null;
    if (typeof value !== 'number' && typeof value !== 'bigint' && typeof value !== 'string') {
      throw new BranchError(`holder_id is not an id: ${typeof value}`);
    }
    return Number(asQueryInt(BigInt(value)));
  }

  /** Name the holder that collects this type's fees. */
  async setFeeHolder(typeId: bigint | number, holderId: bigint | number): Promise<string> {
    return await this.client.write('set_type_fee_holder', {
      $type_id: idOf(typeId),
      $holder_id: idOf(holderId),
    });
  }

  /**
   * Whether an address may change what this family charges.
   *
   * badger-cash/branch#156. `set_type_fee` admits the admin office of the
   * type's GOVERNING group, and no public action returned that group. An office
   * name is no substitute: founding any group makes its founder `admin` of it,
   * so `identity.holdsOffice('admin')` is true of people who cannot set this
   * fee. The chain answers for the live version instead.
   *
   * FALSE FOR NO ROW, unlike `mayModerate`. The one way the view returns no row
   * for non-empty arguments is a governing group with no admin office, and
   * `set_type_fee` refuses everybody then, so false is the true answer.
   *
   * The address goes as given: the action folds it with `lower()`.
   */
  async maySetFee(family: string, address: string): Promise<boolean> {
    const rows = await this.client.readPublic<{ result: unknown }>('may_set_fee', {
      $type_slug: family,
      $address: address,
    });
    return rows[0]?.result === true;
  }

  /**
   * Declare a duration the network sells, so a type may price it.
   *
   * NETWORK-WIDE RATHER THAN PER TYPE: a term is a duration anybody may charge
   * for, and `setFee` prices one for a given type. Declaring 30 days once lets
   * every directory offer it.
   */
  async declareFeeDuration(durationDays: bigint | number): Promise<string> {
    return await this.client.write(
      'declare_fee_duration',
      { $duration_days: idOf(durationDays) },
      { $duration_days: intType }
    );
  }
}
