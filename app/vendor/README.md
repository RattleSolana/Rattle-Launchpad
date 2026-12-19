# vendor

Unchanged copies from the [rattle-svm](https://github.com/RattleSolana/Rattle-Svm)
v0.1.0 release (tag `v0.1.0`, `playground/`):

* `rattle_svm-0.1.0.wasm`: the compiler built as WebAssembly
  (`scripts/build-wasm.sh`). For the v3 programs it produces the same bytes
  as the Rust build the tests and the deploy use (`tests/src/lib.rs`).
* `rattle_svm.js`: loads it and compiles one file or several.
* `verify.js`: fetches a deployed program's bytes and compares them.

`../verify_v3.js` uses them for the v3 page's "Verify this program".
