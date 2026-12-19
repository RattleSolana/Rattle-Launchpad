# vendor

Unchanged copies from [rattlec](https://github.com/RattleSolana/rattlec) (then named rattle-svm; the file names keep that name)
`playground/` at commit `3805811` (380581199daf0183171718ee26489de43bab185a), the compiler the v3 programs are
pinned to in `tests/Cargo.toml`:

* `rattle_svm-3805811.wasm`: the compiler built as WebAssembly
  (`scripts/build-wasm.sh`). For the v3 programs it produces the same bytes
  as the Rust build the tests and the deploy use (`tests/src/lib.rs`).
* `rattle_svm.js`: loads it and compiles one file or several.
* `verify.js`: fetches a deployed program's bytes and compares them.

`../verify_v3.js` uses them for the v3 page's "Verify this program".
