# Third-Party Notices

This project is proprietary (see `LICENSE`). It builds on the third-party components
below, which remain the property of their respective owners and are used under their
own licenses. Nothing in `LICENSE` restricts or alters the rights those licenses grant.

Unless stated otherwise, the components are not redistributed in this repository: they
are fetched by their package managers (`npm`, `aiken`) or installed as tools. Each
component's full license text is available in its own distribution and repository.

## Pre-existing code in this repository

| Component | Use | License | Copyright |
|---|---|---|---|
| [cardano-init](https://github.com/input-output-hk/cardano-init) | Project template that generated the first commit (layout, `Justfile`s, component scaffolding and worked example). Files derived from it keep its license to that extent. | Apache-2.0 ([copy](LICENSES/Apache-2.0.txt)) | Copyright 2026 Input Output (Hong Kong) Ltd. |

## On-chain

| Component | Use | License | Copyright |
|---|---|---|---|
| [contracts-library](https://github.com/input-output-hk/contracts-library) | Settings contract used by the protocol. | Apache-2.0 | Copyright 2026 Input Output (Hong Kong) Ltd. |
| [contracts-library-aiken](https://github.com/input-output-hk/contracts-library-aiken) v0.2.0 | Settings datum type compiled into the validator. | Apache-2.0 | Copyright 2026 Input Output (Hong Kong) Ltd. |
| [Aiken fuzz](https://github.com/aiken-lang/fuzz) v3.0.0 | Property-test generators (tests only; not distributed). | Apache-2.0 | Copyright 2024 aiken-lang |
| [Aiken stdlib](https://github.com/aiken-lang/stdlib) v4.0.0 | Standard library compiled into the validators. | Apache-2.0 | Copyright 2022 Lucas Rosa |
| [Aiken](https://github.com/aiken-lang/aiken) v1.1.24 | Validator compiler and test runner (tool; not distributed). | Apache-2.0 | Copyright 2016-2022 Louis Pilfold; 2022-2024 Cardano Foundation; 2024-present PRAGMA |

## Off-chain and tooling

| Component | Use | License | Copyright |
|---|---|---|---|
| [Evolution SDK](https://github.com/IntersectMBO/evolution-sdk) (`@evolution-sdk/evolution`) | Transaction building and submission (`off-chain/`). | MIT | Copyright (c) 2025 No Witness Labs |
| [GameChanger](https://www.npmjs.com/package/@gamechanger-finance/gc) (`@gamechanger-finance/gc`) 1.2.6 | Wallet integration (`off-chain-wallet/`, `frontend/`). | MIT | GameChanger Finance |
| [Yaci DevKit](https://github.com/bloxbean/yaci-devkit) | Local devnet for integration tests (tool; not distributed). | MIT | Copyright (c) 2025 BloxBean |
| [dotenv](https://github.com/motdotla/dotenv) | Environment loading. | BSD-2-Clause | Copyright (c) 2015, Scott Motte |
| [Express](https://github.com/expressjs/express) 5 | Local HTTP server (`off-chain-wallet/`). | MIT | Copyright (c) 2009-2014 TJ Holowaychuk; 2013-2014 Roman Shtylman; 2014-2015 Douglas Christopher Wilson |
| [esbuild](https://github.com/evanw/esbuild) | Bundler (development dependency). | MIT | Copyright (c) 2020 Evan Wallace |
| [TypeScript](https://github.com/microsoft/TypeScript) | Compiler (development dependency). | Apache-2.0 | Copyright (c) Microsoft Corporation |
| [tsx](https://github.com/privatenumber/tsx) | TypeScript runner (development dependency). | MIT | Copyright (c) Hiroki Osame |
| [Vitest](https://github.com/vitest-dev/vitest) | Test runner (development dependency). | MIT | Copyright (c) 2021-Present Vitest Team |
| [React](https://github.com/facebook/react) 18 | Web app UI (`frontend/`). | MIT | Copyright (c) Meta Platforms, Inc. and affiliates |
| [Vite](https://github.com/vitejs/vite) | Web app build and dev server (development dependency). | MIT | Copyright (c) 2019-present VoidZero Inc. and Vite contributors |
| [Aiken UPLC](https://www.npmjs.com/package/@evolution-sdk/aiken-uplc) (`@evolution-sdk/aiken-uplc`) | In-browser script evaluation (WASM) in the web app. | Apache-2.0 | Aiken and Evolution SDK contributors |
| [@scure/bip39](https://github.com/paulmillr/scure-bip39) | 24-word backup of card wallet secrets. | MIT | Copyright (c) 2022 Patricio Palladino, Paul Miller |
| [@noble/hashes](https://github.com/paulmillr/noble-hashes) | HKDF and hashing in the web app. | MIT | Copyright (c) 2022 Paul Miller |
| [jsQR](https://github.com/cozmo/jsQR) | QR card reading fallback. | Apache-2.0 | Copyright cozmo |
| [uqr](https://github.com/unjs/uqr) | QR card rendering. | MIT | Copyright (c) Anthony Fu, UnJS |
| [just](https://github.com/casey/just) | Task runner (tool; not distributed). | CC0-1.0 | — |

## Services

Blockfrost, Koios and other chain providers may be used through user-supplied keys. They
are accessed under their own terms of service and are not part of this project.

## Updating this file

Add a row whenever a third-party component is added, and remove it when it is removed.
Transitive dependencies are covered by the licenses shipped with each package.
