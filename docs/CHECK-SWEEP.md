# Check sweep results

`tests/check_sweep.py` deletes each check in the v3 programs in turn and
sees whether a behaviour test notices. This records the result for the
programs at `ccd7b02`:

| Deleted, one at a time | Total | Noticed | Not noticed |
|---|---|---|---|
| A whole check: `if ... { return ERROR; }` | 397 | 390 | 7 |
| A helper's error passed on: `if e != 0 { return e; }` | 106 | 94 | 12 |
| A helper's `return false` | 6 | 5 | 1 |
| One of several conditions joined by `||` | 195 | 184 | 11 |

A noticed check has a test; it is not thereby proved right or sufficient.
The wider sweep at the end was run on `1dcb938`.

At `1dcb938`, each of the 687 deletions the script could make also changed
the compiled instructions, so the compiler drops none of these checks. This was
measured with the embedded source digest and the line numbers held fixed;
as a control, a change of spacing alone leaves the bytes the same. Neither
program uses `requires`, `ensures` or `#[accounts]`, which a normal build
can leave unchecked, and both pass `rattlec build --strict`.

`launchpad.rt:2401` has no condition the script can replace. By hand,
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
| `launchpad.rt:254` config data under 256 bytes | The next check needs exactly 248 + 24 n bytes with n at least 1, so at least 272. The same error |
| `launchpad.rt:697` allow-list trade without an entry | `check_referrer_entry` then reads past the accounts, where the entry's owner would be part of the program id shifted by eight bytes, never the program id itself. The same error |
| `launchpad.rt:2119` the position's stored curve | The position's address is derived from the curve a few lines later. The same error |
| `pool.rt:249` the position's stored pool | Its address is derived from the pool next. The same error |
| `pool.rt:891` the LP state's stored pool | Its address is derived from the pool next. The same error |
| `pool.rt:1013` LP enabled twice | The LP state exists by then, and `create_at_address` refuses an account with data. The same error |

## Helper errors and single conditions no test notices

| Where | Why |
|---|---|
| `launchpad.rt:595`, `606`, `616`, `2223`, `2227`, `2247`; `pool.rt:322`, `418`, `450`, `460`, `1037`, `1046`: errors from creating an account | A failed call to another program ends the whole transaction by itself. The one other error, an account that already has data, can't occur at these addresses: only the programs create accounts there |
| `launchpad.rt:258` no segments | The size check above it already refuses that length. The same error |
| `launchpad.rt:408` 2^63 pool tokens or more | More than any supply, so the next check refuses it. The same error |
| `launchpad.rt:838` no tokens moved | Then no quote moves either, which the other condition refuses |
| `launchpad.rt:1867` each of owner and size; `launchpad.rt:1871` the entry's config | The entry must be at the address derived from the config and the referrer, where only this program puts data. Without the whole of line 1867 a test fails |
| `launchpad.rt:2206` position or vault read-only | The runtime refuses the write |
| `pool.rt:564` nothing left after the fee | Then the swap pays nothing, which the other condition refuses |
| `pool.rt:694`, `1127` 2^63 shares or more | They would cost 2^126 in the two amounts multiplied. The base supply is under 2^63, so it takes a quote token with over 2^63 units held by one owner; no test builds one |
| `cpi.rt:76` account count | As `cpi.rt:236` above |

## The wider sweep

At `1dcb938`, before the config limits and creator transfer were added, a
second script made 1,263 changes that the first can't: every part of a
condition, limits off by one, `if` blocks that do something other than
return an error, and each statement that writes, copies or calls. Results,
with the tests that it led to:

| Changed, one at a time | Total | Noticed | Not noticed |
|---|---|---|---|
| One part of a condition (`&&`, `||`, at any depth) | 287 | 261 | 26 |
| A limit moved by one (`<` to `<=` and so on) | 150 | 112 | 38 |
| An `if` block skipped | 129 | 120 | 9 |
| The result of a true-or-false helper fixed | 21 | 17 | 4 |
| A statement deleted | 676 | 593 | 83 |

It does not change formulas in `let` lines: the comparison with the model
and the proofs cover those. The script was run once and is not in the
repository.

The 160 not noticed were each read. Lines are those of the change itself,
in the programs at `ccd7b02`:

| Where | Why nothing changes |
|---|---|
| Limits where both sides give the same result: `launchpad.rt:407`, `780`, `805`, `1069`, `2044`; `pool.rt:687`, `693`, `1120`, `1126`; `cpi.rt:299`; `curve.rt:68`, `115`, `130`, `143`, `151`, `157`, `161`, `177`, `188`, `212` | At the limit the value is set to what it already is, or the next check refuses it |
| `curve.rt:117`, `123` shifts of a price | By 78 bits nothing is left, and from 2^7 times the price the move is past the cap |
| Transfers of nothing: `launchpad.rt:1285`, `1587`, `1614`, `1828`, `1834` | They move nothing |
| Values that can't occur: `launchpad.rt:218`, `234`, `253`, `333`, `543`, `1324`, `1332`, `2066`, `2337`, `2439`; `pool.rt:159`, `164`; `curve.rt:44` | Sums under 2^64, sizes and flags already refused above, loops that end earlier, two equal mints, a pool so small that the square root is of 3 or less |
| `launchpad.rt:780`, `805` skipped | `max_sold` stops at the end of the sale by itself |
| `launchpad.rt:788`, `852`, `870`; `849`, `855`, `864` | The fee kind follows from the lines around them: holder shares are refused with base fees, and the same slippage check follows. The last three guard amounts that the trade computed to fit |
| `launchpad.rt:257`, `837`, `1866`, `1870`, `2205`; `pool.rt:563`, `655`, `972`, `986`, `1271` | As in the tables above |
| `cpi.rt:283` | The other branch creates the same account in three calls |
| `cpi.rt:161` abort | Only when no bump gives an address, about 1 in 2^256 |
| `cpi_info` for programs and the authority, and its rent epoch and flags (`cpi.rt:118` to `121`) | The runtime finds programs itself and takes the flags from the transaction |
| Seeds, call headers and zeros written again | The same values are there from the call before, or the memory is still zero |
| First snapshots: `launchpad.rt:2254`, `2255`; `pool.rt:672`, `673`, `1285`, `1286` | The position holds nothing yet, and is settled before it does |
| `pool.rt:1116`, `1205`, `1303`, `1360` the sweep before an LP instruction | Every swap already sweeps, so it finds nothing |
| `launchpad.rt:496`; `pool.rt:311` seeds of a new vault | The address search just before leaves the same seeds |

Gaps it found, all in the tests and not in the programs, now have a test:
whole-address comparison (all 32 bytes), revoking a referrer in the same
transaction as its trade, the order of two mints that share a first byte,
fees above one unit a share, stored metadata and pool fields, withdrawn
shares, and exact limits of vesting, stakes and the graduation fallback.
