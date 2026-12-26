# Cryptographic Library Feasibility Evaluation

**Research snapshot:** 2026-12-26. Recheck exact releases, advisories, transitive dependencies and license notices before pinning any version.

## Candidate comparison

| Candidate | Protocol and platforms | License / assurance | ChatApp assessment |
|---|---|---|---|
| OpenMLS | Rust implementation of IETF MLS RFC 9420. Rust targets include Android and WASM builds in CI; the upstream target matrix distinguishes targets built from targets fully tested. Requires JNI/UniFFI/C ABI on Android and WASM/JS integration in browser. | MIT. OpenMLS maintainers report an SRLabs audit in 2026: eight findings, one High; seven fixes published in crate versions 8.1 and 7.3, remaining Low finding being addressed in the audit update. Verify report and exact selected release. | Primary POC candidate for unified group E2EE and potentially 1:1 as a two-member MLS group. Platform build support is not proof of app integration. |
| mls-rs (AWS Labs) | Rust MLS implementation; README reports RFC 9420 conformance, WASM support, configurable storage. Provider matrix lists OpenSSL/AWS-LC stable, RustCrypto experimental and WebCrypto experimental/unsupported. Android integration still requires a native wrapper. | Apache-2.0 OR MIT. Project README says no full third-party security audit yet. | Strong comparison candidate. Provider/storage choices need POC and audit posture review. |
| Signal libsignal | Signal Protocol/Double Ratchet implementation with Java, Swift and TypeScript surfaces backed by Rust. | AGPL-3.0. Upstream says use outside Signal is unsupported and APIs/bridges can change without notice. | Technically relevant for 1:1 but not recommended without legal review and an acceptable supported integration/maintenance arrangement. |
| Custom protocol / hand-rolled ratchet | ChatApp would own protocol, state machine and interoperability. | No inherited audit; high maintenance and review burden. | Reject. Do not invent a protocol or compose primitives into a bespoke messaging scheme. |

## Source-backed facts

- OpenMLS RFC 9420 implementation, supported cipher suites and CI target status: https://github.com/openmls/openmls and https://book.openmls.tech/introduction.html
- OpenMLS MIT license and audit summary: https://phoenixrd.com/openmls and https://blog.phoenixrd.com/openmls-independent-security-audit/
- mls-rs feature/provider/license/audit statements: https://github.com/awslabs/mls-rs
- libsignal platform surfaces, external-use warning and AGPL license: https://github.com/signalapp/libsignal
- MLS protocol and architecture: https://www.rfc-editor.org/rfc/rfc9420 and https://www.rfc-editor.org/rfc/rfc9750

## Recommendation

Run a time-boxed OpenMLS POC first and mls-rs as a comparison/control. Do not claim OpenMLS is already integrated into ChatApp: the audited ChatApp main branch contains no OpenMLS dependency, Rust workspace, WASM bundle or Android JNI bridge. A separate local experiment or test harness is not production integration evidence.

Prefer a maintained release with a reviewed crypto provider. Pin versions and checksums, review RustSec advisories and dependency licenses, reproduce builds, and define an upstream security-response process. Disable production debug features that could expose content or secrets.

## POC acceptance matrix

- Browser and Android create/operate the same test group and exchange Welcome, Commit and Application messages.
- Device restart and browser reload restore the exact MLS epoch and state.
- Concurrent send/commit, stale epoch, duplicate, reorder and malformed inputs fail safely.
- Removing a device prevents decryption of subsequent epoch messages.
- No plaintext or secret appears in API, DB, Redis, media, push, logs or browser network payloads.
- Benchmark group sizes 2, 10, 50 and 100; record p50/p95 send/commit latency, memory, startup and binary/WASM size.
- Prove state persistence, transaction boundaries and recovery after process death.
