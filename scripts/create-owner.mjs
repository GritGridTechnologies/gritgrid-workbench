/**
 * Retired (#81 successor; GPT 8289476548 P2): this script used to
 * mint a single first OWNER with an operator-set password. Under
 * the mandatory equal-owner-pair bootstrap contract that sole-
 * owner mint would permanently expire bootstrap with only one
 * owner, so it now refuses unconditionally -- before reading any
 * credential or connecting to any database -- and creates
 * nothing. Provision the initial equal-owner pair atomically
 * with scripts/seed-owners.mjs (both emails in OWNER_SEED_EMAILS,
 * owner-controlled terminal, generated temporary passwords,
 * forced rotation). Once any OWNER row or governance history
 * exists, later owners come only through the Option C governance
 * flow (initiate, 24h cooling-off, execute, durable audit,
 * notify owners; demotion additionally countersigned).
 */
console.error(
  "Refusing: create-owner is retired. A single-owner bootstrap " +
  "would expire bootstrap authority with only one owner. Seed " +
  "exactly the initial equal-owner pair with seed-owners " +
  "(OWNER_SEED_EMAILS with both owner emails), or add later " +
  "owners through the owner governance flow. Nothing was created.")
process.exit(1)
