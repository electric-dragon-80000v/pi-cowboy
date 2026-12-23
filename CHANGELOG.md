## [0.54.6](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.54.5...v0.54.6) (2026-12-23)

### Bug Fixes

* **pasture:** holiday color ([f2e0744](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f2e07446990307496a4c88d7df553d666ba7b515))

## [0.54.5](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.54.4...v0.54.5) (2026-12-21)

### Bug Fixes

* **docs:** project description ([d288da5](https://github.com/electric-dragon-80000v/pi-cowboy/commit/d288da5f1dab396e53237473429182592223a6db))

## [0.54.4](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.54.3...v0.54.4) (2026-12-17)


### Bug Fixes

* **prompt:** make the single result write the default contract ([d4503d8](https://github.com/electric-dragon-80000v/pi-cowboy/commit/d4503d82740e64aabebaca405c6e30eb1a14c4e9))
* **prompt:** separate the result file path from the default sentence ([30ffc78](https://github.com/electric-dragon-80000v/pi-cowboy/commit/30ffc7838088e02aee6f4ab9c184d60442807756))
* **prompt:** simplify the default report instruction ([3f87175](https://github.com/electric-dragon-80000v/pi-cowboy/commit/3f87175ac59f6cbc47ffd3aef410d47499e5fe8f))
* **prompt:** soften the default report instruction ([a9b3ab1](https://github.com/electric-dragon-80000v/pi-cowboy/commit/a9b3ab1a0b9c2f5c99e30163148e3eb5f624f284))
* **prompt:** write the result file once as the last action ([e891f7c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/e891f7cec07e7d50ad16ba6f0131a0eecfc441da))

## [0.54.3](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.54.2...v0.54.3) (2026-12-17)


### Bug Fixes

* style subagent result messages from a typed report kind ([394ad55](https://github.com/electric-dragon-80000v/pi-cowboy/commit/394ad550da0488c5c36ba92bbc424ab89e541dcf))

## [0.54.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.54.1...v0.54.2) (2026-12-16)


### Bug Fixes

* **herdr-app:** send the focus report with the message so Enter submits ([ad9a70a](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ad9a70a92a00abe2f8c8e2e33cfa95710619c13a))
* simplify default harness setting description ([52b00b0](https://github.com/electric-dragon-80000v/pi-cowboy/commit/52b00b06f9678c3707fc04a4978a5052332e959d))

## [0.54.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.54.0...v0.54.1) (2026-12-16)


### Bug Fixes

* **agents:** stall continued turns after settlement ([4f7cb7a](https://github.com/electric-dragon-80000v/pi-cowboy/commit/4f7cb7a3da2ef809631e3c8f2f8736d9dd45500f))

# [0.54.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.53.2...v0.54.0) (2026-12-15)


### Features

* **agents:** support optional base_branch for new worktrees ([851fd19](https://github.com/electric-dragon-80000v/pi-cowboy/commit/851fd1943e52ed95b400b7075a7035a63408df66))

## [0.53.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.53.1...v0.53.2) (2026-12-13)


### Bug Fixes

* **watchdog:** detect a stall in a completed run's next turn ([59b0a01](https://github.com/electric-dragon-80000v/pi-cowboy/commit/59b0a01456b8908da9df7f8158a7a6b46fdfa37d))

## [0.53.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.53.0...v0.53.1) (2026-12-11)


### Bug Fixes

* **herdr-app:** wait for output to settle before returning from waitForVisibleOutput ([16980a3](https://github.com/electric-dragon-80000v/pi-cowboy/commit/16980a39e2b50ffd9794df66f9b2907c4e32b61e))
* **rex:** accept a reported pid that is a descendant of the foreground process ([e290921](https://github.com/electric-dragon-80000v/pi-cowboy/commit/e290921f08cbec8efb7866924db47c4785e52cbd))

# [0.53.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.52.1...v0.53.0) (2026-12-11)


### Features

* **indicator:** show a stalled agent as 💤 in the pasture ([f5230c0](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f5230c02cd498250208ceb20a97ad39f606cdb3e))

## [0.52.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.52.0...v0.52.1) (2026-12-10)


### Bug Fixes

* **docs:** add Rex support to README.md ([04ddbb6](https://github.com/electric-dragon-80000v/pi-cowboy/commit/04ddbb60cc7f188abf98854eb741c9dda2624f5d))
* **docs:** readme ([6fc1adf](https://github.com/electric-dragon-80000v/pi-cowboy/commit/6fc1adfcc1c41e06b4cf8ddcfed40ce0446e4a4b))

# [0.52.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.51.0...v0.52.0) (2026-12-10)


### Features

* **multiplexer:** support Rex as multiplexer backend ([e7eaee1](https://github.com/electric-dragon-80000v/pi-cowboy/commit/e7eaee196da4e0e5c1fa159c7c59ed44824653fd))

# [0.51.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.50.2...v0.51.0) (2026-12-10)


### Features

* **orchestrator:** add agent status watchdog and a stall detecting orchestrator ([8b7cff6](https://github.com/electric-dragon-80000v/pi-cowboy/commit/8b7cff6204460df173223df49e55c9304a9aded1))
* **orchestrator:** add agent status watchdog and a stall detecting orchestrator (fixes [#72](https://github.com/electric-dragon-80000v/pi-cowboy/issues/72)) ([b143309](https://github.com/electric-dragon-80000v/pi-cowboy/commit/b143309d178cf45c33159991f5b8c29d475c2aab))

## [0.50.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.50.1...v0.50.2) (2026-12-10)


### Bug Fixes

* **menu:** stopping an agent should not close the menu ([4cdb5c0](https://github.com/electric-dragon-80000v/pi-cowboy/commit/4cdb5c0857e5ad4d98a2fe52f914c97f22280c66))

## [0.50.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.50.0...v0.50.1) (2026-12-09)


### Bug Fixes

* **multiplexer:** reconcile only the agents owned by the hosting multiplexer ([75952dd](https://github.com/electric-dragon-80000v/pi-cowboy/commit/75952dd15418cf11dbe1591a235cc32c196b1e57))

# [0.50.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.49.2...v0.50.0) (2026-12-07)


### Features

* pig support (fixes [#68](https://github.com/electric-dragon-80000v/pi-cowboy/issues/68)) ([#69](https://github.com/electric-dragon-80000v/pi-cowboy/issues/69)) ([ae33fc7](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ae33fc73e3bcdfcc788c4f2ac1a211986be85198))

## [0.49.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.49.1...v0.49.2) (2026-12-03)


### Bug Fixes

* package description should fit in pi package index limits ([8dcc925](https://github.com/electric-dragon-80000v/pi-cowboy/commit/8dcc92553574e65e3df35b5ff40285201e2d212a))

## [0.49.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.49.0...v0.49.1) (2026-12-03)


### Bug Fixes

* herdr app docs ([9f5a560](https://github.com/electric-dragon-80000v/pi-cowboy/commit/9f5a560e8dcd24e1f09c354a05dcbc40dbd5019c))

# [0.49.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.48.0...v0.49.0) (2026-12-03)


### Features

* support Herdr App as a multiplexer ([ebd4c28](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ebd4c28950ea912970d318f61ef936d0c35809ed))

# [0.48.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.47.0...v0.48.0) (2026-12-03)


### Features

* **agents:** add a manual orchestration mode to the menu ([2884ba1](https://github.com/electric-dragon-80000v/pi-cowboy/commit/2884ba18cd214b92f495305448f8779cef4fced9))

# [0.47.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.46.0...v0.47.0) (2026-12-03)


### Features

* **agent:** always offer the worktree target ([aeb8564](https://github.com/electric-dragon-80000v/pi-cowboy/commit/aeb8564b568be0bac76e8d674fca32ad12f60869))

# [0.46.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.45.3...v0.46.0) (2026-12-01)


### Features

* update the harness api for herdr app compatibility ([bc3cb00](https://github.com/electric-dragon-80000v/pi-cowboy/commit/bc3cb00269d2ee32a2e8f216b7d46ee4dc9d96f8))

## [0.45.3](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.45.2...v0.45.3) (2026-11-30)


### Bug Fixes

* satisfy no-useless-void rule for discarded menu sessions ([895929f](https://github.com/electric-dragon-80000v/pi-cowboy/commit/895929f6cb41e74ca43b26e15b265eb721f8a592))

## [0.45.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.45.1...v0.45.2) (2026-11-30)


### Bug Fixes

* reconcile reports written while pi was closed ([d670695](https://github.com/electric-dragon-80000v/pi-cowboy/commit/d670695e394f206a2fdad61375b5e8cb61442efa))

## [0.45.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.45.0...v0.45.1) (2026-11-30)


### Bug Fixes

* template layering improvements ([48f7aed](https://github.com/electric-dragon-80000v/pi-cowboy/commit/48f7aed751dea1aa6312d0718222efd63d12587c))
* **ui:** close the spawn menu once the prompt answers ([935cbc4](https://github.com/electric-dragon-80000v/pi-cowboy/commit/935cbc4adb755d26eba83cd2878b52488cd33ee1))

# [0.45.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.44.0...v0.45.0) (2026-11-30)


### Bug Fixes

* **harness:** probe before resolve, carry launch env in opencode proof ([b72c115](https://github.com/electric-dragon-80000v/pi-cowboy/commit/b72c1158d071531c204ad68e4bba2d87ce0d9fef))


### Features

* **harness:** install shell-portable executable wrappers instead of shell functions ([b0aa0ba](https://github.com/electric-dragon-80000v/pi-cowboy/commit/b0aa0baaaef0033990d611ae3a357567bb5b5191))

# [0.44.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.43.1...v0.44.0) (2026-11-29)


### Bug Fixes

* **herdr:** place a spawn in the root pane of a workspace no agent occupies ([775ead4](https://github.com/electric-dragon-80000v/pi-cowboy/commit/775ead46b8421b79df6362889d23d706a90be1ba))
* **menu:** status menu inconsistencies and staleness ([35c6c32](https://github.com/electric-dragon-80000v/pi-cowboy/commit/35c6c32db817bc8d221eaed319af49071fb51bc0))


### Features

* add option to include thinking and tool calls in the handover and export artifacts ([fa32c1c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/fa32c1cc40c384a97d6d44fa375753af6f5b7954))

## [0.43.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.43.0...v0.43.1) (2026-11-28)


### Bug Fixes

* keep the multiplexer env namespace universally reserved ([94b7b2c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/94b7b2ceed4471de7355915fb0e0d547bb800900))
* **ui:** keep a cleanup flow's steps on the screen it was started from ([bf1559c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/bf1559cc65e765818aca98aaffbacb55c6b2ab0e))

# [0.43.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.42.0...v0.43.0) (2026-11-28)


### Bug Fixes

* add the new Pane apis to the plugin surface ([e7978e6](https://github.com/electric-dragon-80000v/pi-cowboy/commit/e7978e66cb6fe3ea471bc8c14575f7b85c235d4d))
* **cleanup:** remove a checkout through its workspace before closing its pane ([02dcc9b](https://github.com/electric-dragon-80000v/pi-cowboy/commit/02dcc9b477206cd501a8723ac7cfefe6efe40b5a))
* **harness:** source the pane launcher from a staged file instead of typing it ([257b3ad](https://github.com/electric-dragon-80000v/pi-cowboy/commit/257b3ade0c9da39110b90caf58263224d147248b)), closes [#56](https://github.com/electric-dragon-80000v/pi-cowboy/issues/56)
* **hooks:** read the ramdisk device past hdiutil's deprecation warning ([2330ccd](https://github.com/electric-dragon-80000v/pi-cowboy/commit/2330ccd1b301542213e38d07b7f153a7c71b139c))
* release [skip ci] ([e39bcdc](https://github.com/electric-dragon-80000v/pi-cowboy/commit/e39bcdc772e8c08734f995baa9466754dd642f8e))
* remove .pi_worktrees from .gitignore ([f316785](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f316785774e4440d4bd7312727c9f8ea7b3c5549))


### Features

* export LiveAttempt type for the plugin API ([bc24c4c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/bc24c4cb143f7b2a3329abeaf3543504826a8dfe))
* **worktree:** make the name prefix configurable, and stop requiring one ([33db200](https://github.com/electric-dragon-80000v/pi-cowboy/commit/33db200e6a708fadda9fbd978e753fcdff40d023))

# [0.42.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.41.2...v0.42.0) (2026-11-28)


### Bug Fixes

* add the new Pane apis to the plugin surface ([e7978e6](https://github.com/electric-dragon-80000v/pi-cowboy/commit/e7978e66cb6fe3ea471bc8c14575f7b85c235d4d))
* **cleanup:** remove a checkout through its workspace before closing its pane ([02dcc9b](https://github.com/electric-dragon-80000v/pi-cowboy/commit/02dcc9b477206cd501a8723ac7cfefe6efe40b5a))
* **harness:** source the pane launcher from a staged file instead of typing it ([257b3ad](https://github.com/electric-dragon-80000v/pi-cowboy/commit/257b3ade0c9da39110b90caf58263224d147248b)), closes [#56](https://github.com/electric-dragon-80000v/pi-cowboy/issues/56)
* **hooks:** read the ramdisk device past hdiutil's deprecation warning ([2330ccd](https://github.com/electric-dragon-80000v/pi-cowboy/commit/2330ccd1b301542213e38d07b7f153a7c71b139c))
* remove .pi_worktrees from .gitignore ([f316785](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f316785774e4440d4bd7312727c9f8ea7b3c5549))


### Features

* export LiveAttempt type for the plugin API ([bc24c4c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/bc24c4cb143f7b2a3329abeaf3543504826a8dfe))
* support merging from the menu ([20e7f3c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/20e7f3c3bd7f5c3463d2aef20a27fabe5c401570))
* **worktree:** make the name prefix configurable, and stop requiring one ([33db200](https://github.com/electric-dragon-80000v/pi-cowboy/commit/33db200e6a708fadda9fbd978e753fcdff40d023))

# [0.42.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.41.2...v0.42.0) (2026-11-28)


### Bug Fixes

* **cleanup:** remove a checkout through its workspace before closing its pane ([02dcc9b](https://github.com/electric-dragon-80000v/pi-cowboy/commit/02dcc9b477206cd501a8723ac7cfefe6efe40b5a))


### Features

* export LiveAttempt type for the plugin API ([bc24c4c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/bc24c4cb143f7b2a3329abeaf3543504826a8dfe))
* support merging from the menu ([20e7f3c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/20e7f3c3bd7f5c3463d2aef20a27fabe5c401570))
* **worktree:** make the name prefix configurable, and stop requiring one ([33db200](https://github.com/electric-dragon-80000v/pi-cowboy/commit/33db200e6a708fadda9fbd978e753fcdff40d023))

# [0.42.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.41.2...v0.42.0) (2026-11-27)


### Bug Fixes

* **cleanup:** remove a checkout through its workspace before closing its pane ([19ee3d4](https://github.com/electric-dragon-80000v/pi-cowboy/commit/19ee3d4ff09be6184a14ecb3d3a8b4c155b92a78))


### Features

* export LiveAttempt type for the plugin API ([ec3bb8c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ec3bb8c22db6daf825fa8eb64a70063d1efbdba6))
* support merging from the menu ([20e7f3c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/20e7f3c3bd7f5c3463d2aef20a27fabe5c401570))

## [0.41.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.41.1...v0.41.2) (2026-11-26)


### Bug Fixes

* **ui:** separate every status row field with the bullet ([3153a50](https://github.com/electric-dragon-80000v/pi-cowboy/commit/3153a50d12e6559343d9dd66952ebe6377012771))

## [0.41.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.41.0...v0.41.1) (2026-11-26)


### Bug Fixes

* **cleanup:** close a tracked run's adopted pane ([fc72200](https://github.com/electric-dragon-80000v/pi-cowboy/commit/fc72200f12086553e10c423a14dcc1c5adf68c68))
* **cleanup:** separate run placement from shared worktree teardown ([c15c84c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/c15c84c2dcd2edf045b595474458ff782eb8a76b))

# [0.41.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.40.0...v0.41.0) (2026-11-25)


### Features

* add model store fallback for harnesses to reduce the impact radius of api drift ([4372925](https://github.com/electric-dragon-80000v/pi-cowboy/commit/4372925bf912b8d793a8b5cbf221966d56cc6a22))

# [0.40.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.39.0...v0.40.0) (2026-11-25)


### Bug Fixes

* **agents:** fix opencode model discovery broken on 2.4 ([2407dd7](https://github.com/electric-dragon-80000v/pi-cowboy/commit/2407dd780e61b1b9c4a498626acd958b0bf97098))


### Features

* add "open result file" to the status menu (MacOS only) ([90bc4db](https://github.com/electric-dragon-80000v/pi-cowboy/commit/90bc4db2bba5e5c05260fa9b5bf21de1d8d26d17))

# [0.39.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.38.0...v0.39.0) (2026-11-20)


### Features

* **agents:** support launching agents with empty initial prompts ([25acfa3](https://github.com/electric-dragon-80000v/pi-cowboy/commit/25acfa319e905656531e7a1daadbf803a414eea8))

# [0.38.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.37.0...v0.38.0) (2026-11-20)


### Features

* **agents:** add readEnv harness hook for session continuations ([85af600](https://github.com/electric-dragon-80000v/pi-cowboy/commit/85af600ef14f88b6a9372c54d0af3462d9c72151))

# [0.37.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.36.6...v0.37.0) (2026-11-20)


### Features

* add harness type to the status line ([ffebe09](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ffebe09216fca207da7f67eabfe86eddd7addac1))
* **agent-host:** allow line feeds in pane text for multi-line messages ([5e479db](https://github.com/electric-dragon-80000v/pi-cowboy/commit/5e479db2a040bbf681e394a0dfcc76749d0163fa))
* **agents:** wrap subagent result renderer in background box ([0e5ca9a](https://github.com/electric-dragon-80000v/pi-cowboy/commit/0e5ca9ae29c0f3178be8b1da1ef2da2f06cb140c))

## [0.36.6](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.36.5...v0.36.6) (2026-11-19)


### Bug Fixes

* **ui:** preview the head of a collapsed subagent report ([00b3be0](https://github.com/electric-dragon-80000v/pi-cowboy/commit/00b3be0d99212e7958e8540e1c9dac9cac617059))
* **ui:** render the collapsed report preview as markdown ([e3a3475](https://github.com/electric-dragon-80000v/pi-cowboy/commit/e3a34754cb949646f59ea55ca08ca4c67b540de8))

## [0.36.5](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.36.4...v0.36.5) (2026-11-18)


### Bug Fixes

* **ui:** list every launchable harness in concurrency settings ([4adf819](https://github.com/electric-dragon-80000v/pi-cowboy/commit/4adf819798c750a63450057b13728047c17278fc))

## [0.36.4](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.36.3...v0.36.4) (2026-11-16)


### Bug Fixes

* collapse subagent reports and render expanded Markdown ([0a555a8](https://github.com/electric-dragon-80000v/pi-cowboy/commit/0a555a89fdbc40781bd02aba84ea046eccd6665d))

## [0.36.3](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.36.2...v0.36.3) (2026-11-16)


### Bug Fixes

* **agents:** model parameter agent handovers ([872d0aa](https://github.com/electric-dragon-80000v/pi-cowboy/commit/872d0aa73d75e37c750b0b998440d71726f4b10a))

## [0.36.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.36.1...v0.36.2) (2026-11-16)


### Bug Fixes

* **agents:** attach every recorded spawn after a session reload ([5b0f32a](https://github.com/electric-dragon-80000v/pi-cowboy/commit/5b0f32aded395f17d74a73a45afa8bc7c7a9cf37))
* **harness:** pass staged paths to stop and steer ([859c6dc](https://github.com/electric-dragon-80000v/pi-cowboy/commit/859c6dc8a70754e182ce9f3cdaccb868f76b6dbc))

## [0.36.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.36.0...v0.36.1) (2026-11-16)


### Bug Fixes

* **agents:** renew abort controller on subagent handover and message delivery ([51f7567](https://github.com/electric-dragon-80000v/pi-cowboy/commit/51f7567670810c46254dfc41f8ef77428a473353))

# [0.36.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.35.0...v0.36.0) (2026-11-16)


### Bug Fixes

* **agents:** disable worktree parameter on prod ([ccd1cd9](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ccd1cd9ed5bf572fbd86d247d5b6090c932d4c0d))


### Features

* **harness:** support harness derivation and default environment variables ([f913ba4](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f913ba4b7a9155252937593c52e6d495682b73d6))

# [0.35.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.34.0...v0.35.0) (2026-11-15)


### Bug Fixes

* **agents:** remove duplicate agent state that was causing issues ([741b8b3](https://github.com/electric-dragon-80000v/pi-cowboy/commit/741b8b3948e034dd1e46168689f8e99dfe54f22d))


### Features

* **menu:** move export action out of the handover flow ([6a0f197](https://github.com/electric-dragon-80000v/pi-cowboy/commit/6a0f1971e6f0c322ccd62a168e01e03fe316a03f))

# [0.34.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.33.0...v0.34.0) (2026-11-15)


### Features

* **agents:** support multiple agents per checkout and workspace ([8d3ca50](https://github.com/electric-dragon-80000v/pi-cowboy/commit/8d3ca50ccd804fe3cde1c229b900baabb5b0a123))

# [0.33.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.32.1...v0.33.0) (2026-11-14)


### Features

* **agents:** use session as backing state store to survive reloads and restarts ([267f741](https://github.com/electric-dragon-80000v/pi-cowboy/commit/267f74118b1670cc22a1e1ac66a3ec7573ff9ec1))

## [0.32.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.32.0...v0.32.1) (2026-11-12)


### Bug Fixes

* **harness:** defer model list loading and share via session catalog ([2f717d8](https://github.com/electric-dragon-80000v/pi-cowboy/commit/2f717d83b39bec911b0c6a3aae100e95a418f1ee))

# [0.32.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.31.0...v0.32.0) (2026-11-12)


### Bug Fixes

* rename menu item for Orchestrator selection ([90a3200](https://github.com/electric-dragon-80000v/pi-cowboy/commit/90a3200a206e68737850aae32cbde8063aa272fc))


### Features

* **agents:** add sendText to pane control for literal input ([8177b04](https://github.com/electric-dragon-80000v/pi-cowboy/commit/8177b0415ca0063e8e700e96d9aa1d391c132084))

# [0.31.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.30.0...v0.31.0) (2026-11-11)


### Features

* **agent:** add optional worktree parameter to cowboy agent tool ([26ee4e0](https://github.com/electric-dragon-80000v/pi-cowboy/commit/26ee4e068c3d5bb5b65537dcb427e6775c8e1cf9))

# [0.30.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.29.1...v0.30.0) (2026-11-11)


### Bug Fixes

* **harness:** adjust steering to be more flexible ([2d34cfa](https://github.com/electric-dragon-80000v/pi-cowboy/commit/2d34cfa100f076df801f190bb64b0a5b7fcb8ed0))


### Features

* **ui:** allow handover of running agents by prompting to stop first ([e8bd6a3](https://github.com/electric-dragon-80000v/pi-cowboy/commit/e8bd6a3f01afdbc0e582c32a47a951703c0e324d))

## [0.29.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.29.0...v0.29.1) (2026-11-10)


### Bug Fixes

* **harness:** pin opencode session id at staging and launch ([35f18e7](https://github.com/electric-dragon-80000v/pi-cowboy/commit/35f18e7da7f0ca3074b16838642d4bdab7bccbd3))

# [0.29.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.28.0...v0.29.0) (2026-11-01)


### Features

* **agents:** add post-start harness hook and guarded pane submission ([09cf59d](https://github.com/electric-dragon-80000v/pi-cowboy/commit/09cf59d57edf783098dd1bd2da5f1e49eb5445b7))

# [0.28.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.27.3...v0.28.0) (2026-10-31)


### Bug Fixes

* **agents:** handle undefined return from JSON.stringify in unreadableRecord ([f6cc64f](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f6cc64f932c59c5e9a77b9e9b0d7c0ed0fc8c83c))


### Features

* release ([78dcb6a](https://github.com/electric-dragon-80000v/pi-cowboy/commit/78dcb6a591e106082dab6b7161e4861bf87b60f2))

## [0.27.3](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.27.2...v0.27.3) (2026-10-31)


### Bug Fixes

* **docs:** update readme handover functionality ([d8f2160](https://github.com/electric-dragon-80000v/pi-cowboy/commit/d8f21604ad801abf464837ced98a51d3cd8d66d9))

## [0.27.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.27.1...v0.27.2) (2026-10-31)


### Bug Fixes

* **docs:** update project description for handover functionality ([2572447](https://github.com/electric-dragon-80000v/pi-cowboy/commit/25724473c1451b7ac0852e591e38fbd914508c8c))

## [0.27.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.27.0...v0.27.1) (2026-10-31)


### Bug Fixes

* **docs:** fix broken relative link ([b763ef4](https://github.com/electric-dragon-80000v/pi-cowboy/commit/b763ef4dab14bedd8a3e158d9b221667c0cb2dc8))

# [0.27.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.26.0...v0.27.0) (2026-10-31)


### Features

* release ([8d84b1c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/8d84b1c56b78ee7da8975fc617472d953405d30c))

# [0.26.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.25.0...v0.26.0) (2026-10-30)


### Bug Fixes

* **test:** include handover cowboy agent in menu tests ([5222175](https://github.com/electric-dragon-80000v/pi-cowboy/commit/52221759a2c6f64ffcb3be4e24172918ada4e770))


### Features

* enable handover agent in production ([16b031f](https://github.com/electric-dragon-80000v/pi-cowboy/commit/16b031f201aa6e0045233106f61eb7806fbf6aee))

# [0.25.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.24.0...v0.25.0) (2026-10-30)


### Features

* **agents:** support compaction records in agent handover exports ([bd90b8e](https://github.com/electric-dragon-80000v/pi-cowboy/commit/bd90b8e6724001304e4be7a0b64d2fa07d2f8941))
* **handover:** support claude session compaction summaries in exports ([dfe73d1](https://github.com/electric-dragon-80000v/pi-cowboy/commit/dfe73d12b9a6f752c20572d3f042843e455f60b5))
* **handover:** support native compacted session records in codex harness ([2811373](https://github.com/electric-dragon-80000v/pi-cowboy/commit/2811373ef7c5b4f092cfb9d1fad2fd8fc1f8e2dd))
* **handover:** support opencode native session compaction records ([1075651](https://github.com/electric-dragon-80000v/pi-cowboy/commit/10756514d2c3af7952aeee6923ff12bfcfc3a91c))
* **session:** support native compaction records in transcripts ([18666fa](https://github.com/electric-dragon-80000v/pi-cowboy/commit/18666fab12920ea95d3d7ccbd2cbff2ef9d680b8))

# [0.24.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.23.3...v0.24.0) (2026-10-30)


### Features

* **ui:** add agent session export to handover menu ([304e6ea](https://github.com/electric-dragon-80000v/pi-cowboy/commit/304e6eac2b6d6c5f4f4d2882fb3948513594bc98))

## [0.23.3](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.23.2...v0.23.3) (2026-10-30)


### Bug Fixes

* **host-multiplexer:** fix syntax error in no host reason constant ([4be84e3](https://github.com/electric-dragon-80000v/pi-cowboy/commit/4be84e389df6c72ffde7f52ff5193caad2a5ce6c))
* **host:** shorten and improve no-host warning message ([58b38a7](https://github.com/electric-dragon-80000v/pi-cowboy/commit/58b38a7f5ac896d8d50a102529a7e9ca3a0f3f0a))

## [0.23.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.23.1...v0.23.2) (2026-10-29)


### Bug Fixes

* stop agent didn't work ([d366e6b](https://github.com/electric-dragon-80000v/pi-cowboy/commit/d366e6bdcb23fdecf0efb2658d34bce918c2cfec))

## [0.23.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.23.0...v0.23.1) (2026-10-29)


### Bug Fixes

* handover worktree association ([7d2c4f3](https://github.com/electric-dragon-80000v/pi-cowboy/commit/7d2c4f3aefded88c7e7ac635362c2af81d607d7c))

# [0.23.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.22.2...v0.23.0) (2026-10-29)


### Bug Fixes

* adopt all the harnesses to the new line based api ([4570023](https://github.com/electric-dragon-80000v/pi-cowboy/commit/4570023a129c312b2a895a7847c0942b854dd717))
* claude staging test failing with multi thread pool ([2b50449](https://github.com/electric-dragon-80000v/pi-cowboy/commit/2b504496de4cfeff246e6edaae526c7706812523))
* **claude:** pin session id and link session store to the claude home ([4611bf1](https://github.com/electric-dragon-80000v/pi-cowboy/commit/4611bf1eb09f4e59c8be71d49628b4467d1af776))
* integrtion test ([4f82983](https://github.com/electric-dragon-80000v/pi-cowboy/commit/4f8298397678583ed096c737906323fe1de9e4a8))
* lint ([b58d2dc](https://github.com/electric-dragon-80000v/pi-cowboy/commit/b58d2dcd56da28dba84854ef6ecb4ccf969eaea5))


### Features

* add dev mode flag ([f862f23](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f862f235c3276eb45f2e07f77948cacbe9338787))
* **agent:** add claude session export for handover ([5123b22](https://github.com/electric-dragon-80000v/pi-cowboy/commit/5123b22415e1060f4194026dac01b69a09c04f92))
* **agent:** add handover_cowboy_agent to transfer settled runs across harnesses ([0c94be2](https://github.com/electric-dragon-80000v/pi-cowboy/commit/0c94be2192388a50da30aabfe0913d35e2f2dbd3))
* **agents:** track full handover chain with session markers ([804a2a1](https://github.com/electric-dragon-80000v/pi-cowboy/commit/804a2a1495da5d28506ab20a248c93ee82b61bf9))
* **codex:** drop backward compatibility for session ([43c8485](https://github.com/electric-dragon-80000v/pi-cowboy/commit/43c848547725513406e3b23e277fdd65bf77ba01))
* **codex:** more lenience to avoid one bad line failing the export ([00ba5fb](https://github.com/electric-dragon-80000v/pi-cowboy/commit/00ba5fbb842d19f2029e1fe35ec79772f50efb95))
* **harness:** export codex session for handover ([54176f7](https://github.com/electric-dragon-80000v/pi-cowboy/commit/54176f79f0fe9952148fcd3f378fe7ef859fe936))
* **harness:** pi-family handover support ([f3576c6](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f3576c605dd65899d0f8f5d2da5a5dbd7e85d809))
* **harness:** share session export types ([f850599](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f8505993d9ea872e2980d4dc8946494ba84b8bd1))
* inherit a harness's own store variables into its launch ([08015ac](https://github.com/electric-dragon-80000v/pi-cowboy/commit/08015aca13687a10d070ab4aad447d4f28bfcbb9))
* opencode session export ([25ed9fe](https://github.com/electric-dragon-80000v/pi-cowboy/commit/25ed9fed1560837578f864538d1bf6e582bb87a9))

## [0.22.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.22.1...v0.22.2) (2026-10-25)


### Bug Fixes

* **agent:** [#33](https://github.com/electric-dragon-80000v/pi-cowboy/issues/33) enable write tool and update explore agent prompt so that it ([fabc922](https://github.com/electric-dragon-80000v/pi-cowboy/commit/fabc92279341cf03f2ecbc11564765b88138e209))
* **agent:** enable write tool and update explore agent prompt so that it ([437ffd9](https://github.com/electric-dragon-80000v/pi-cowboy/commit/437ffd9fd1d9698af5d6c70f9ba68498978576d5))

## [0.22.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.22.0...v0.22.1) (2026-10-22)


### Bug Fixes

* **docs:** update relative links to absolute github urls in readme ([94aaa5b](https://github.com/electric-dragon-80000v/pi-cowboy/commit/94aaa5b149ab4dc9845b375107cf2da17d48e5a1))

# [0.22.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.21.0...v0.22.0) (2026-10-22)


### Features

* **harness:** support environment variable overrides and staging for subagent spawns ([b474a13](https://github.com/electric-dragon-80000v/pi-cowboy/commit/b474a13455af11702edf0f13a95f1cb103d64b93))

# [0.21.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.20.0...v0.21.0) (2026-10-22)


### Features

* add shorthands for worktree, status and spawn commands ([298d74f](https://github.com/electric-dragon-80000v/pi-cowboy/commit/298d74fe6e47c4e06a7c48e7ecb30c010d546eb2))

# [0.20.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.19.0...v0.20.0) (2026-10-22)


### Features

* **ui:** skip worktree checkout prompt when parent is clean ([34dfb5c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/34dfb5c0a6fe3860f220598d4d9de63dad389adb))

# [0.19.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.18.0...v0.19.0) (2026-10-22)


### Features

* **agent:** inherit parent session thinking level for pi-family spawns ([114dfc5](https://github.com/electric-dragon-80000v/pi-cowboy/commit/114dfc5b07703c8fee4d7d1f2836ecd47e54b57f))

# [0.18.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.17.2...v0.18.0) (2026-10-22)


### Bug Fixes

* **ui:** prevent stale command flows from hijacking screen slot ([5856b4c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/5856b4c476e625873a4fd50fcd60c44262bc73f2))


### Features

* **build:** add esbuild bundling step to build process ([87715d0](https://github.com/electric-dragon-80000v/pi-cowboy/commit/87715d02a7d81c72867190f2b3c3deea856b3523))
* **config:** add thinking level support to model settings and overrides ([c2b9a4a](https://github.com/electric-dragon-80000v/pi-cowboy/commit/c2b9a4a9a5bb0329f4570c7e08407fecc8e43872))
* **harness:** generalize thinking levels across harness families ([87cce50](https://github.com/electric-dragon-80000v/pi-cowboy/commit/87cce502a79dbc6e07090b8d020a9da0621f07eb))
* **harness:** support thinking levels in model sources ([a02bfe7](https://github.com/electric-dragon-80000v/pi-cowboy/commit/a02bfe7605d8867805afbd61a66e43aedea8c604))
* **ui:** add harness selection row to spawn wizard ([35104d3](https://github.com/electric-dragon-80000v/pi-cowboy/commit/35104d330b724f312460eeacd595ef4e115fe0bb))

## [0.17.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.17.1...v0.17.2) (2026-10-20)


### Bug Fixes

* copy minimal opencode.jsonc subset for subagent ([d38ffeb](https://github.com/electric-dragon-80000v/pi-cowboy/commit/d38ffeb43264b244d70b2c3cca7e159042ea86f3))
* **harness/opencode:** link parent user config into staged config dir ([b2bfab9](https://github.com/electric-dragon-80000v/pi-cowboy/commit/b2bfab97939a6da85e148d012dbdbe03d5d160ce)), closes [#24](https://github.com/electric-dragon-80000v/pi-cowboy/issues/24)

## [0.17.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.17.0...v0.17.1) (2026-10-19)


### Bug Fixes

* [#23](https://github.com/electric-dragon-80000v/pi-cowboy/issues/23) fix claude code auth ([3617cc2](https://github.com/electric-dragon-80000v/pi-cowboy/commit/3617cc2b91ce29348db65446b9386a5fba7553ad))

# [0.17.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.16.0...v0.17.0) (2026-10-19)


### Features

* **orchestrators:** support dynamic multiplexer id in settled cue ([06fcc92](https://github.com/electric-dragon-80000v/pi-cowboy/commit/06fcc9224c36960d8247518ba0b2d15556052080))

# [0.16.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.15.2...v0.16.0) (2026-10-18)


### Bug Fixes

* **ci:** include type definitions in release artifact checks ([08b6a77](https://github.com/electric-dragon-80000v/pi-cowboy/commit/08b6a77bfa352fdb21fe33b6f8c94f7d19e6e1da))


### Features

* **plugin:** add plugin contract for custom harnesses and multiplexers ([2302c5c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/2302c5cd26dabfea95193eceed8de37b8dfca86e))

## [0.15.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.15.1...v0.15.2) (2026-10-17)


### Bug Fixes

* **spawn:** nudge orchestrator on agent stops initiated by tool calls ([70dde6a](https://github.com/electric-dragon-80000v/pi-cowboy/commit/70dde6ad5536db0dca69d3957ca9a0a03f5f2766))
* **spawn:** suppress agent completion nudge on stop ([f3ce242](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f3ce242cb11dda81bc8cc6f2fa60dac2f9f2a6db))

## [0.15.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.15.0...v0.15.1) (2026-10-17)


### Bug Fixes

* **git:** treat killed git processes as undefined instead of clean ([ea46a5b](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ea46a5bec6297b4b61ae14a77f1413fe61289bed))

# [0.15.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.14.1...v0.15.0) (2026-10-17)


### Features

* force cleanup using the menu ([f7ec0dc](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f7ec0dc8a9dc1216f1b8add1d7a59b4b8ee2f7ab))

## [0.14.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.14.0...v0.14.1) (2026-10-15)


### Bug Fixes

* update readme ([18f59ff](https://github.com/electric-dragon-80000v/pi-cowboy/commit/18f59ffd9544363a0b6542b769641be2ca3d1f88))

# [0.14.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.13.0...v0.14.0) (2026-10-15)


### Features

* update readme demo asset and video reference ([44285fc](https://github.com/electric-dragon-80000v/pi-cowboy/commit/44285fc68824647d6e7620698d4c5e6f0c67cccc))

# [0.13.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.12.2...v0.13.0) (2026-10-15)


### Features

* better video cut ([b1196c9](https://github.com/electric-dragon-80000v/pi-cowboy/commit/b1196c9eb9325cbc72af888acdb139c2f9ca76a3))

## [0.12.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.12.1...v0.12.2) (2026-10-15)


### Bug Fixes

* center image on the readme ([3bce6bf](https://github.com/electric-dragon-80000v/pi-cowboy/commit/3bce6bf0f1433ad1cf13e3f6ef6b2b412e43153b))
* release [skip ci] ([2928fc5](https://github.com/electric-dragon-80000v/pi-cowboy/commit/2928fc5383fd3d0bb2a1bb1d28ecc5a41c3fe80c))

## [0.12.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.12.0...v0.12.1) (2026-10-15)


### Bug Fixes

* video link ([c03f419](https://github.com/electric-dragon-80000v/pi-cowboy/commit/c03f41903889a85cd6030476d4406c872634777b))

# [0.12.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.11.0...v0.12.0) (2026-10-15)


### Bug Fixes

* release ([ef7c232](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ef7c2321e973005d504c0f18a8952c0d3cbe43b4))


### Features

* add new video ([0d5bc67](https://github.com/electric-dragon-80000v/pi-cowboy/commit/0d5bc67da8dcd7e655b1f63745cf2ac011119595))

# [0.12.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.11.0...v0.12.0) (2026-10-15)


### Features

* add new video ([0d5bc67](https://github.com/electric-dragon-80000v/pi-cowboy/commit/0d5bc67da8dcd7e655b1f63745cf2ac011119595))

# [0.11.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.10.1...v0.11.0) (2026-10-15)


### Features

* release ([5d1d709](https://github.com/electric-dragon-80000v/pi-cowboy/commit/5d1d7094cff02d76ae20e59effdc5c1e6fe5520b))

## [0.10.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.10.0...v0.10.1) (2026-10-14)


### Bug Fixes

* grazing cells surviving reload ([fc5f1dc](https://github.com/electric-dragon-80000v/pi-cowboy/commit/fc5f1dc282f4a4dc7a68631e2668053f4f47c816))

# [0.10.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.9.2...v0.10.0) (2026-10-14)


### Bug Fixes

* **opencode:** prove the staged definition through a private server ([#1](https://github.com/electric-dragon-80000v/pi-cowboy/issues/1)) ([9466935](https://github.com/electric-dragon-80000v/pi-cowboy/commit/946693584597229131ae88f14e6affa14d24f477))
* **opencode:** refuse a variant with no model, and document opencode 2's keys ([#1](https://github.com/electric-dragon-80000v/pi-cowboy/issues/1)) ([4a685a4](https://github.com/electric-dragon-80000v/pi-cowboy/commit/4a685a494f5663e0e3bad67ecc66ed7ca6c03f77))
* **opencode:** say the version could not be parsed, not that none was reported ([#1](https://github.com/electric-dragon-80000v/pi-cowboy/issues/1)) ([35efacd](https://github.com/electric-dragon-80000v/pi-cowboy/commit/35efacdd90dbad9c881070fd392a06527ddbef0b))


### Features

* **opencode:** gate the harness on the installed binary's major version ([#1](https://github.com/electric-dragon-80000v/pi-cowboy/issues/1)) ([53beb2a](https://github.com/electric-dragon-80000v/pi-cowboy/commit/53beb2a91a055f8f27a30a9a513e9a41a8594e34))
* **opencode:** target the opencode 2 CLI ([#1](https://github.com/electric-dragon-80000v/pi-cowboy/issues/1)) ([a486b09](https://github.com/electric-dragon-80000v/pi-cowboy/commit/a486b0933823c66ea4e430acf349d0f23bb4aec6))
* **opencode:** write the definition in opencode 2's own shape ([#1](https://github.com/electric-dragon-80000v/pi-cowboy/issues/1)) ([f6282e1](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f6282e18dcb068694860697c2650c23aa0cca119))

## [0.9.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.9.1...v0.9.2) (2026-10-14)


### Bug Fixes

* **cow:** await launch support probe to prevent orphaned temp dirs ([f6d1fba](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f6d1fbafa78758df8ca89cea8203f7ef0bdcd1bd))

## [0.9.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.9.0...v0.9.1) (2026-10-14)


### Reverts

* Revert "chore: stable identity for dev install" ([136143e](https://github.com/electric-dragon-80000v/pi-cowboy/commit/136143e7b656a8712ceba8e5ff3cc8377781a4d2))

# [0.9.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.8.6...v0.9.0) (2026-10-13)


### Features

* remove the Clear affordance in favor of cleanup ([ead540a](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ead540a52866d0b11279c7ff92a704dea701344d))

## [0.8.6](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.8.5...v0.8.6) (2026-10-13)


### Bug Fixes

* remove with-code-review agent template from the distribution ([04ca951](https://github.com/electric-dragon-80000v/pi-cowboy/commit/04ca951d21820ebefdfd173d00910f125baeb7a9))

## [0.8.5](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.8.4...v0.8.5) (2026-10-13)


### Bug Fixes

* trigger release ([0108b55](https://github.com/electric-dragon-80000v/pi-cowboy/commit/0108b555bfa8bad84ee33339578aad18263e99be))

## [0.8.4](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.8.3...v0.8.4) (2026-10-13)

### Bug Fixes

- add --dangerously-bypass-approvals-and-sandbox to codex cli ([90fc78f](https://github.com/electric-dragon-80000v/pi-cowboy/commit/90fc78ff8e7dfe8ac9ea44180b11bae912b776f4))
- formatting ([61b2656](https://github.com/electric-dragon-80000v/pi-cowboy/commit/61b26566faa78119511404265521939e201a24ca))

## [0.8.3](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.8.2...v0.8.3) (2026-10-13)

### Bug Fixes

- **config,ui:** validate concurrency limits as positive integers, singularize 1 slot ([1a97889](https://github.com/electric-dragon-80000v/pi-cowboy/commit/1a97889653cb1c813c83177c43902d617d9a75cc))
- **ui:** open unset concurrency rows with an empty value input ([374ec6c](https://github.com/electric-dragon-80000v/pi-cowboy/commit/374ec6c1d79be0fd381886a993b59805c6455367))

## [0.8.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.8.1...v0.8.2) (2026-10-12)

### Bug Fixes

- **ui:** notify user when no agent types are available ([c9ad83a](https://github.com/electric-dragon-80000v/pi-cowboy/commit/c9ad83a62257832c3e2a2eecfd325aa9606bbfed))

## [0.8.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.8.0...v0.8.1) (2026-10-12)

### Bug Fixes

- **schema:** make agent optional fields nullable for strict sampling ([21eb597](https://github.com/electric-dragon-80000v/pi-cowboy/commit/21eb597628c52d447267dc1ee92ad4aab6aed148))

# [0.8.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.7.0...v0.8.0) (2026-10-12)

### Bug Fixes

- **ci:** add global npm bin path to workflow execution path ([f63fe64](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f63fe64b914a8bc63358624d5166a6b502a1134e))
- **harness:** end claude option parsing before the appended task ([bcd8ea6](https://github.com/electric-dragon-80000v/pi-cowboy/commit/bcd8ea67ddb3de95c2419170b1da3995d42cda5b))
- **harness:** prove the pane's claude binary past the launcher function ([75529ae](https://github.com/electric-dragon-80000v/pi-cowboy/commit/75529ae87f275ef80e6e414e29aaa7c3c00b1199))

### Features

- **harness:** authenticate claude through a staged apiKeyHelper ([b4e4083](https://github.com/electric-dragon-80000v/pi-cowboy/commit/b4e4083d4d64537df9d8c9275b790fb382772f97))
- **harness:** launch claude from its staged prompt ([0410760](https://github.com/electric-dragon-80000v/pi-cowboy/commit/04107601d03634344e55072bfd7485ceea62ea6c))
- **harness:** launch codex from the staged system prompt ([8511b13](https://github.com/electric-dragon-80000v/pi-cowboy/commit/8511b138423cf796d75d1f5f25bc08048fad1473))

# [0.7.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.6.0...v0.7.0) (2026-10-12)

### Bug Fixes

- **test:** enable fsModuleCache in vitest config ([393c99f](https://github.com/electric-dragon-80000v/pi-cowboy/commit/393c99f458e463890145e23a03ce574d48e32a77))

### Features

- **templates:** give each harness its own tool filter ([40809e4](https://github.com/electric-dragon-80000v/pi-cowboy/commit/40809e47d670e274a1f14b0d8dc296a60f1f10a9))

# [0.6.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.5.0...v0.6.0) (2026-10-12)

### Bug Fixes

- **agents:** scope an agent template's model key to its harness family ([f5fed47](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f5fed477fdfcc8f3654c01b158823f174ae2e551))
- **models:** offer each picker only its own harness's models ([6999092](https://github.com/electric-dragon-80000v/pi-cowboy/commit/6999092a6f344f343a1194568a61180f87b29828))
- **models:** resolve a spawn's model against the launching harness ([bc91d66](https://github.com/electric-dragon-80000v/pi-cowboy/commit/bc91d66de4d28607e19edf4ea0a074ac2f5379da))
- **ui:** stop claiming an unset model inherits the parent ([356dcca](https://github.com/electric-dragon-80000v/pi-cowboy/commit/356dcca395d6c506af5e184b04fdc60b4686b66d))

### Features

- **agents:** accept a per-item harness_type on cowboy_agent ([d6203ea](https://github.com/electric-dragon-80000v/pi-cowboy/commit/d6203ead11b4c45020e5c16c7625b8f36b1d521e))
- **concurrency:** scope pools by harness and add the harness level ([6d08211](https://github.com/electric-dragon-80000v/pi-cowboy/commit/6d08211008fecfcd75a90e7f7a573f0bdb1fae7d))
- **harness:** detect opencode without launching it ([434feec](https://github.com/electric-dragon-80000v/pi-cowboy/commit/434feecd83bd8f1feb0e78ee059a3e6b9630ac5a))
- **harness:** key the launch request by family and stage opencode's variant ([7ca7fb4](https://github.com/electric-dragon-80000v/pi-cowboy/commit/7ca7fb471ff71b34bce6c8e45ce0923cb7b6f04a))
- **harness:** launch opencode from its staged definition ([ddaa8e2](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ddaa8e21d49ce9691fd17952e5a203fa9e214204))
- **harness:** own each harness's model list and default model ([3304732](https://github.com/electric-dragon-80000v/pi-cowboy/commit/330473218803b8842ee9ac8391f78ee7f33e4463))
- **harness:** prefetch opencode models at boot ([8673583](https://github.com/electric-dragon-80000v/pi-cowboy/commit/867358395d7e39d0869677e86eccf9fee5eaf68e))
- **harness:** stage the opencode config directory ([f8d5755](https://github.com/electric-dragon-80000v/pi-cowboy/commit/f8d5755e45279d78dd306c9edec6a256de816d22))

# [0.5.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.4.1...v0.5.0) (2026-10-10)

### Features

- **git:** require a git repository for extension activation ([b78875d](https://github.com/electric-dragon-80000v/pi-cowboy/commit/b78875dd0f29bb4855c235a88c5e9e85d56fab82))

## [0.4.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.4.0...v0.4.1) (2026-10-10)

### Bug Fixes

- **ci:** remove invalid asset checks from test workflow ([11e16e7](https://github.com/electric-dragon-80000v/pi-cowboy/commit/11e16e7dea65de99167c84d45cfdf1e216827a43))

# [0.4.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.3.7...v0.4.0) (2026-10-10)

### Features

- **protocol:** include settled headline in blocking agent results ([bafd1b0](https://github.com/electric-dragon-80000v/pi-cowboy/commit/bafd1b0601e5ca153995583229de8b98759d2014))
- **subagent:** replace IPC with file deliverable and clean paths ([329a3d3](https://github.com/electric-dragon-80000v/pi-cowboy/commit/329a3d3909efb3eeda0de90650a9d36ca7e26591))

## [0.3.7](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.3.6...v0.3.7) (2026-10-08)

### Bug Fixes

- trigger release ([42b3202](https://github.com/electric-dragon-80000v/pi-cowboy/commit/42b32021294763cd39bf8641788e483d8c175273))

## [0.3.6](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.3.5...v0.3.6) (2026-10-08)

### Bug Fixes

- **logger:** remove unused logger method parameter from write function ([73e69f4](https://github.com/electric-dragon-80000v/pi-cowboy/commit/73e69f45fba0cb0962de1d42fec322230130bf1a))

## [0.3.5](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.3.4...v0.3.5) (2026-10-07)

### Bug Fixes

- **ci:** use release token for checkout so git push bypasses ruleset ([af82828](https://github.com/electric-dragon-80000v/pi-cowboy/commit/af82828f595b8925ab39ca93e4cef95b812c3894))

## [0.3.4](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.3.3...v0.3.4) (2026-10-07)

### Bug Fixes

- **ci:** update test workflow asset path ([2d39932](https://github.com/electric-dragon-80000v/pi-cowboy/commit/2d39932fa63f19fd967b00311a476cf12b0e2b7a))
- **ci:** use release token for publishing ([72c0254](https://github.com/electric-dragon-80000v/pi-cowboy/commit/72c025406dbae14adbcaa77960044fbe2fd250ae))

## [0.3.3](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.3.2...v0.3.3) (2026-10-07)

### Bug Fixes

- **deps:** update brace-expansion to 5.0.12 ([c4314b6](https://github.com/electric-dragon-80000v/pi-cowboy/commit/c4314b6ccf4bd5b6172283b8016bc89826e70e74))

## [0.3.2](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.3.1...v0.3.2) (2026-10-07)

### Bug Fixes

- switch host packages to static imports and add linter rule ([72bdbd5](https://github.com/electric-dragon-80000v/pi-cowboy/commit/72bdbd53046d8fd254a0dedeb5e39a0f8527d2a1))

## [0.3.1](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.3.0...v0.3.1) (2026-10-07)

### Bug Fixes

- **deps:** move typebox from dependencies to peer dependencies ([9926259](https://github.com/electric-dragon-80000v/pi-cowboy/commit/9926259602a352902b6f1e96764e26f1e0c3136b))

# [0.3.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.2.0...v0.3.0) (2026-10-07)

### Features

- **command:** add /cowboy worktree subcommand for standalone worktrees ([11561b0](https://github.com/electric-dragon-80000v/pi-cowboy/commit/11561b07d1ce4e2cf87b44911d0ae1a3dd07bda1))

# [0.2.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.1.0...v0.2.0) (2026-10-06)

### Features

- **git:** apply parent tracked changes to checkout worktrees when dirty ([ce2755d](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ce2755d8d69235d2856f225486611dbdf3cf7941))

# [0.2.0](https://github.com/electric-dragon-80000v/pi-cowboy/compare/v0.1.0...v0.2.0) (2026-10-06)

### Features

- **git:** apply parent tracked changes to checkout worktrees when dirty ([ce2755d](https://github.com/electric-dragon-80000v/pi-cowboy/commit/ce2755d8d69235d2856f225486611dbdf3cf7941))
