# vendor

Unchanged copies from [rattlec](https://github.com/RattleSolana/rattlec)
(named rattle-svm before v0.4.0), `playground/`, for the v3 page's "Verify
this program" (`../verify_v3.js`). A launch records its commit; the page
compiles that commit's sources with the compiler that commit pins for the
v3 programs in `tests/Cargo.toml` (a `tag` through `tests/Cargo.lock`;
`COMPILERS` in `verify_v3.js`, which also records each file's sha256 and
checks it before loading):

* `rattle_svm-0.1.0.wasm`: rattle-svm v0.1.0, `ce7a846`
  (ce7a846900be39582605a644287c6009efa28140), the pin of the first v3
  commits (to 23f3e47), the file this page carried then (sha256
  db8fd64265070c741aee82e745df470701d543096dbc1bbeb2396c4007244573). For
  0a7f8f7's and 23f3e47's programs it gives the Rust ce7a846 build's
  bytes exactly.
* `rattle_svm-3805811.wasm`: rattle-svm at `3805811`
  (380581199daf0183171718ee26489de43bab185a), the pin until the v0.4.0
  move (the programs deployed on devnet now were built with it; sha256
  f830e5fbd0873de1ad3fb9d3bc2314cb3b74c8ed0e91319a3b7b3be991a2ccb6).
* `rattlec-f8f0eee.wasm`: rattlec v0.4.0, `f8f0eee`
  (f8f0eee584b57490a6821973b0a8f91bdc2fa01c), `playground/rattlec.wasm`
  at the tag; `scripts/build-wasm.sh` there rebuilds it byte for byte
  (sha256 10c52a088c92397ee727472194f8014d2e6ffe5112c1b3266d38084fa87cf886).

Each produces, for the v3 programs, the same bytes as the Rust build of
the same compiler that the tests and the deploy use (`tests/src/lib.rs`).

* `rattlec.js`: loads any of them and compiles one file or several (v0.4.0's;
  it differs from 3805811's only in a comment).
* `verify.js`: fetches a deployed program's bytes and compares them.
