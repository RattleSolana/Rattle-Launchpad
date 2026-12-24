# Check sweep results

`tests/check_sweep.py` deletes each check in the v3 programs in turn and
sees whether a behaviour test notices. This records the result for the
programs at `1dcb938`:

| Deleted, one at a time | Total | Noticed | Not noticed |
|---|---|---|---|
| A whole check: `if ... { return ERROR; }` | 390 | 383 | 7 |
| A helper's error passed on: `if e != 0 { return e; }` | 105 | 93 | 12 |
| A helper's `return false` | 6 | 5 | 1 |
| One of several conditions joined by `||` | 187 | 172 | 15 |

A noticed check has a test; it is not thereby proved right or sufficient.
The last three rows were run later, with the tests that they led to.

Each of the 687 deletions the script can make also changes the compiled
instructions, so the compiler drops none of these checks. This was
measured with the embedded source digest and the line numbers held fixed;
as a control, a change of spacing alone leaves the bytes the same. Neither
program uses `requires`, `ensures` or `#[accounts]`, which a normal build
can leave unchecked, and both pass `rattlec build --strict`.

`launchpad.rt:2353` has no condition the script can replace. By hand,
with the return removed, `holder_rules_hold` and
`holder_rewards_match_the_model` both fail.

`tests/tests/refusals.txt` records which check refuses each altered
account of every instruction, so a check can't go missing behind a later
one. To reach the checks on balances after a transfer, two stand-in
programs in `tests/src` (`faulty_token.rt`, `stand_in_cpmm.rt`) leave one
balance wrong, which the real programs never do.

## Checks no test notices

For each, whatever it refuses is refused with the same error by the code
named, or can't occur.

| Check | Why |
|---|---|
| `cpi.rt:236` account count | Its only callers, the entrypoints, pass the count they just read |
| `launchpad.rt:250` config data under 256 bytes | The next check needs exactly 248 + 24 n bytes with n at least 1, so at least 272. The same error |
| `launchpad.rt:681` allow-list trade without an entry | `check_referrer_entry` then reads past the accounts, where the entry's owner would be part of the program id shifted by eight bytes, never the program id itself. The same error |
| `launchpad.rt:2071` the position's stored curve | The position's address is derived from the curve a few lines later. The same error |
| `pool.rt:249` the position's stored pool | Its address is derived from the pool next. The same error |
| `pool.rt:891` the LP state's stored pool | Its address is derived from the pool next. The same error |
| `pool.rt:1013` LP enabled twice | The LP state exists by then, and `create_at_address` refuses an account with data. The same error |

## Helper errors and single conditions no test notices

| Where | Why |
|---|---|
| `launchpad.rt:579`, `590`, `600`, `2175`, `2179`, `2199`; `pool.rt:322`, `418`, `450`, `460`, `1037`, `1046`: errors from creating an account | A failed call to another program ends the whole transaction by itself. The one other error, an account that already has data, can't occur at these addresses: only the programs create accounts there |
| `launchpad.rt:254` no segments | The size check above it already refuses that length. The same error |
| `launchpad.rt:392` 2^63 pool tokens or more | More than any supply, so the next check refuses it. The same error |
| `launchpad.rt:822` no tokens moved | Then no quote moves either, which the other condition refuses |
| `launchpad.rt:1851` each of owner, size and type; `launchpad.rt:1855` the entry's config | The entry must be at the address derived from the config and the referrer, where only this program puts data. Without the whole of line 1851 a test fails |
| `launchpad.rt:2158` position or vault read-only | The runtime refuses the write |
| `pool.rt:564` nothing left after the fee | Then the swap pays nothing, which the other condition refuses |
| `pool.rt:694`, `1127` 2^63 shares or more | They would cost 2^126 in the two amounts multiplied. The base supply is under 2^63, so it takes a quote token with over 2^63 units held by one owner; no test builds one |
| `pool.rt:839`, `963`, `969` the vaults or LP supply fall short of the books | Second guards: true only if the books were already wrong. The exact change is checked in the same line and tested |
| `cpi.rt:76` account count | As `cpi.rt:236` above |
