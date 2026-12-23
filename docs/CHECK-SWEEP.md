# Check sweep results

`tests/check_sweep.py` deletes each check in the v3 programs in turn and
sees whether a behaviour test notices. This records the result for the
programs at `2136b11`: 390 checks, of which 383 are noticed by the script
or by hand and 7 are not. A noticed check has a test; it is not thereby
proved right or sufficient.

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
